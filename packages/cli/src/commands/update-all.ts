import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import {
  discoverWorkspaces,
  buildWorkspaceRecord,
  globToRegExp,
  matchesExclude,
} from "./discover.js";
import {
  loadGlobalState,
  saveGlobalState,
  type WorkspaceRecord,
} from "../utils/global-state.js";
import {
  classifyRecoveryDirty,
  getTrackedDirtyPaths,
} from "../utils/update-recovery.js";

export interface UpdateAllOptions {
  root?: string[];
  exclude?: string[];
  dryRun?: boolean;
  force?: boolean;
  commit?: boolean;
  push?: boolean;
  allowDirty?: boolean;
  recoverDirty?: boolean;
  noDiscover?: boolean;
  json?: boolean;
  maxDepth?: number;
}

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const res = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
    timeout: 15_000,
  });
  return { ok: res.status === 0, out: (res.stdout || "").trim() };
}

function hasInProgressMerge(cwd: string): boolean {
  const dir = git(cwd, ["rev-parse", "--git-dir"]);
  if (!dir.ok) return false;
  const gitDir = path.isAbsolute(dir.out) ? dir.out : path.join(cwd, dir.out);
  return ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD"].some(
    (name) => fs.existsSync(path.join(gitDir, name)),
  );
}

function backupWorkspace(cwd: string, oldVersion: string): string | null {
  const backupRoot = path.join(cwd, ".trellis", ".backup");
  try {
    fs.mkdirSync(backupRoot, { recursive: true });
    const ignorePath = path.join(backupRoot, ".gitignore");
    if (!fs.existsSync(ignorePath)) {
      fs.writeFileSync(ignorePath, "*\n!.gitignore\n", "utf-8");
    }
    for (const entry of fs.readdirSync(backupRoot)) {
      if (entry.startsWith("update-")) {
        fs.rmSync(path.join(backupRoot, entry), { recursive: true, force: true });
      }
    }
    const backupDir = path.join(
      backupRoot,
      `update-${oldVersion || "unknown"}`,
    );
    fs.mkdirSync(backupDir, { recursive: true });
    const items = [
      ".opencode/plugins",
      ".opencode/lib",
      ".opencode/package.json",
      ".opencode/.trellis-adapter.json",
      ".opencode/V2-PORT.md",
      ".opencode/v2-port.patch",
      ".trellis/.version",
      ".trellis/.template-hashes.json",
      ".trellis/config.yaml",
    ];
    for (const rel of items) {
      const src = path.join(cwd, rel);
      if (!fs.existsSync(src)) continue;
      const dest = path.join(backupDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.cpSync(src, dest, { recursive: true });
    }
    return backupDir;
  } catch {
    return null;
  }
}

function pathDepth(dir: string): number {
  return dir.split(path.sep).filter(Boolean).length;
}

function summarizePaths(paths: string[], limit = 5): string {
  if (paths.length <= limit) return paths.join(", ");
  return `${paths.slice(0, limit).join(", ")} (+${paths.length - limit} more)`;
}

function outputTag(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("[commit]") || line.startsWith("[push]"));
  return lines.length > 0 ? ` | ${lines.join(" | ")}` : "";
}

export async function updateAll(options: UpdateAllOptions = {}): Promise<void> {
  if (!options.noDiscover) {
    discoverWorkspaces({
      roots: options.root,
      exclude: options.exclude,
      prune: true,
      quiet: true,
      maxDepth: options.maxDepth,
    });
  }

  const state = loadGlobalState();
  const excludeRes = (options.exclude ?? []).map(globToRegExp);
  const rootFilters = (options.root ?? []).map((r) => path.resolve(r));

  const targets = Object.keys(state.workspaces)
    .sort((a, b) => {
      const depthDiff = pathDepth(b) - pathDepth(a);
      return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
    })
    .filter((dir) => {
      if (
        rootFilters.length > 0 &&
        !rootFilters.some((r) => dir === r || dir.startsWith(r + path.sep))
      ) {
        return false;
      }
      if (matchesExclude(dir, excludeRes)) return false;
      return fs.existsSync(path.join(dir, ".trellis"));
    });

  if (targets.length === 0) {
    console.log(
      chalk.yellow(
        "No Trellis workspaces registered. Run `trellis discover` first.",
      ),
    );
    return;
  }

  const bin = fileURLToPath(new URL("../../bin/trellis.js", import.meta.url));
  const results: Array<{
    dir: string;
    name: string;
    status: string;
    detail: string;
  }> = [];
  const updatedRecords: Record<string, WorkspaceRecord> = { ...state.workspaces };
  let failed = 0;

  for (const dir of targets) {
    const record = state.workspaces[dir];
    const name = record?.name ?? path.basename(dir);

    if (git(dir, ["rev-parse", "--is-inside-work-tree"]).out !== "true") {
      results.push({ dir, name, status: "skipped", detail: "not a git worktree" });
      continue;
    }
    if (hasInProgressMerge(dir)) {
      results.push({ dir, name, status: "skipped", detail: "merge in progress" });
      continue;
    }

    const dirty = getTrackedDirtyPaths(dir);
    let dirtyNote = "";
    if (dirty.length > 0) {
      if (options.recoverDirty) {
        const cls = classifyRecoveryDirty(dir, Object.keys(state.workspaces));
        if (cls.blocking.length > 0) {
          results.push({
            dir,
            name,
            status: "skipped",
            detail: `dirty non-managed: ${summarizePaths(cls.blocking)}`,
          });
          continue;
        }
        const notes: string[] = [];
        if (cls.residue.length > 0) notes.push(`recover managed: ${cls.residue.length}`);
        if (cls.userData.length > 0) notes.push(`left user-data dirty: ${cls.userData.length}`);
        if (cls.gitlinks.length > 0) notes.push(`gitlink changed: ${cls.gitlinks.join(", ")}`);
        dirtyNote = notes.length > 0 ? ` | ${notes.join("; ")}` : "";
      } else if (!options.allowDirty) {
        results.push({ dir, name, status: "skipped", detail: "dirty (tracked files)" });
        continue;
      } else {
        const cls = classifyRecoveryDirty(dir, Object.keys(state.workspaces));
        if (cls.gitlinks.length > 0) {
          dirtyNote = ` | gitlink changed: ${cls.gitlinks.join(", ")}`;
        }
      }
    }

    if (options.dryRun) {
      const args = [bin, "update", "--dry-run", "--skip-all", "--takeover-opencode"];
      if (options.recoverDirty) args.push("--recover-dirty");
      if (options.allowDirty) args.push("--allow-dirty");
      const res = spawnSync(process.execPath, args, {
        cwd: dir,
        encoding: "utf-8",
        timeout: 300_000,
        env: { ...process.env, FORCE_COLOR: "0" },
      });
      results.push({
        dir,
        name,
        status: res.status === 0 ? "dry-run ok" : "failed",
        detail:
          res.status === 0
            ? `would update${dirtyNote}`
            : `${(res.stderr || res.stdout || "").trim().slice(-200)}${dirtyNote}`,
      });
      if (res.status !== 0) failed++;
      continue;
    }

    const backup = backupWorkspace(dir, record?.trellisVersion ?? "unknown");
    if (!backup) {
      results.push({ dir, name, status: "failed", detail: "backup failed" });
      failed++;
      continue;
    }

    const args = [bin, "update"];
    if (options.force) args.push("--force", "--takeover-opencode");
    else args.push("--skip-all", "--takeover-opencode");
    if (options.commit) args.push("--commit");
    if (options.commit && options.push) args.push("--push");
    if (options.recoverDirty) args.push("--recover-dirty");
    if (options.allowDirty) args.push("--allow-dirty");

    const res = spawnSync(process.execPath, args, {
      cwd: dir,
      encoding: "utf-8",
      timeout: 300_000,
      env: { ...process.env, FORCE_COLOR: "0" },
    });

    if (res.status !== 0) {
      failed++;
      results.push({
        dir,
        name,
        status: "failed",
        detail: `${(res.stderr || res.stdout || "").trim().slice(-300)}${dirtyNote} | backup: ${path.relative(dir, backup)}`,
      });
      continue;
    }

    const fresh = buildWorkspaceRecord(dir, {
      parentWorkspace: record?.parentWorkspace ?? null,
      isSubmodule: record?.isSubmodule ?? false,
      depth: record?.depth ?? 0,
    });
    fresh.discoveredAt = record?.discoveredAt ?? fresh.discoveredAt;
    fresh.lastUpdatedAt = new Date().toISOString();
    updatedRecords[dir] = fresh;
    results.push({
      dir,
      name,
      status: "updated",
      detail: `${record?.trellisVersion ?? "?"} -> ${fresh.trellisVersion ?? "?"} (${fresh.opencodeAdapter ?? "-"})${outputTag(res.stdout || "")}${dirtyNote}`,
    });
  }

  if (!options.dryRun) {
    saveGlobalState({
      ...state,
      updatedAt: new Date().toISOString(),
      workspaces: updatedRecords,
    });
  }

  if (options.json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    console.log(chalk.cyan("\nUpdate-all summary:"));
    for (const r of results) {
      const color =
        r.status === "updated" || r.status === "dry-run ok"
          ? chalk.green
          : r.status === "skipped"
            ? chalk.yellow
            : chalk.red;
      console.log(`  [${color(r.status)}] ${r.name}  ${r.detail}`);
    }
    console.log(
      `\nTotal: ${results.length}, failed: ${failed}, skipped: ${results.filter((r) => r.status === "skipped").length}`,
    );
  }

  if (failed > 0) process.exitCode = 1;
}
