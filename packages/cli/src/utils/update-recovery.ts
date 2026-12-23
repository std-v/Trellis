import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export interface DirtyClassification {
  dirty: string[];
  residue: string[];
  userData: string[];
  gitlinks: string[];
  blocking: string[];
}

const LEGACY_RECOVERY_PATHS = [
  ".opencode/plugins/session-start.js",
  ".opencode/plugins/inject-workflow-state.js",
  ".opencode/plugins/inject-subagent-context.js",
  ".opencode/plugins/inject-spec-context.js",
  ".opencode/plugins/trellis.js",
  ".opencode/package.json",
  ".opencode/.trellis-adapter.json",
  ".opencode/V2-PORT.md",
  ".opencode/v2-port.patch",
  ".trellis/.version",
  ".trellis/.template-hashes.json",
];

function git(cwd: string, args: string[], timeout = 15_000): { ok: boolean; out: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    timeout,
  });
  if (res.status !== 0) {
    return { ok: false, out: "" };
  }
  return { ok: true, out: res.stdout ?? "" };
}

/** Tracked files changed relative to HEAD (staged + unstaged), deletions included. */
export function getTrackedDirtyPaths(cwd: string): string[] {
  const res = git(cwd, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    "HEAD",
  ]);
  if (res.ok) {
    return res.out
      .split("\0")
      .map((p) => p.trim())
      .filter(Boolean);
  }
  // Unborn HEAD or diff failure: fall back to porcelain status.
  const status = git(cwd, ["status", "--porcelain", "-z", "--untracked-files=no"]);
  if (!status.ok) return [];
  const out: string[] = [];
  const parts = status.out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    out.push(entry.slice(3));
    if (code.includes("R") || code.includes("C")) i++;
  }
  return out;
}

function parseHashes(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw) as { hashes?: Record<string, unknown> };
    const hashes = parsed?.hashes;
    if (!hashes || typeof hashes !== "object") return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(hashes)) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function readCurrentHashes(cwd: string): Record<string, string> {
  try {
    return parseHashes(
      fs.readFileSync(path.join(cwd, ".trellis", ".template-hashes.json"), "utf-8"),
    );
  } catch {
    return {};
  }
}

function readHeadHashes(cwd: string): Record<string, string> {
  const res = git(cwd, ["show", "HEAD:.trellis/.template-hashes.json"]);
  if (!res.ok) return {};
  return parseHashes(res.out);
}

/**
 * Paths that can belong to an interrupted previous Trellis update: hash keys
 * added/removed/changed between HEAD and the working copy, plus known legacy
 * OpenCode shard files and the version/hash receipt itself.
 */
export function getRecoveryResiduePaths(cwd: string): Set<string> {
  const head = readHeadHashes(cwd);
  const current = readCurrentHashes(cwd);
  const residue = new Set<string>(LEGACY_RECOVERY_PATHS);

  const keys = new Set([...Object.keys(head), ...Object.keys(current)]);
  for (const key of keys) {
    if (head[key] !== current[key]) {
      residue.add(key);
    }
  }
  return residue;
}

function isRegisteredNestedWorkspace(
  cwd: string,
  rel: string,
  registeredWorkspaces: string[],
): boolean {
  if (registeredWorkspaces.length === 0) return false;
  const target = path.resolve(cwd, rel);
  if (!registeredWorkspaces.some((p) => path.resolve(p) === target)) {
    return false;
  }
  const res = git(cwd, ["ls-files", "--stage", "--", rel], 5_000);
  return res.ok && res.out.startsWith("160000 ");
}

export function isUserDataPath(rel: string): boolean {
  const normalized = rel.replace(/\\/g, "/");
  return (
    normalized === ".trellis/tasks" ||
    normalized.startsWith(".trellis/tasks/")
  );
}

export function classifyRecoveryDirty(
  cwd: string,
  registeredWorkspaces: string[] = [],
): DirtyClassification {
  const dirty = getTrackedDirtyPaths(cwd);
  const residueSet = getRecoveryResiduePaths(cwd);
  const result: DirtyClassification = {
    dirty,
    residue: [],
    userData: [],
    gitlinks: [],
    blocking: [],
  };
  for (const rel of dirty) {
    if (residueSet.has(rel)) {
      result.residue.push(rel);
    } else if (isUserDataPath(rel)) {
      result.userData.push(rel);
    } else if (isRegisteredNestedWorkspace(cwd, rel, registeredWorkspaces)) {
      result.gitlinks.push(rel);
    } else {
      result.blocking.push(rel);
    }
  }
  return result;
}

/** True when `rel` is tracked in HEAD or the index (safe to `git add -A`). */
export function isTrackedPath(cwd: string, rel: string): boolean {
  const res = git(cwd, ["ls-files", "--error-unmatch", "--", rel], 5_000);
  if (res.ok) return true;
  const head = git(cwd, ["cat-file", "-e", `HEAD:${rel}`], 5_000);
  return head.ok;
}
