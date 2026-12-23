import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { VERSION } from "../constants/version.js";
import { getConfiguredPlatforms } from "../configurators/index.js";
import { resolveOpenCodeAdapter } from "../configurators/opencode.js";
import {
  loadGlobalState,
  saveGlobalState,
  type GlobalState,
  type WorkspaceRecord,
} from "../utils/global-state.js";

export interface DiscoverOptions {
  roots?: string[];
  exclude?: string[];
  prune?: boolean;
  json?: boolean;
  quiet?: boolean;
}

const DEFAULT_EXCLUDES = new Set([
  "node_modules",
  ".git",
  "archive",
  ".backup",
  "dist",
]);

function git(cwd: string, args: string[]): string | null {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", timeout: 10_000 });
  if (res.status !== 0) return null;
  return res.stdout.trim();
}

function currentScanRoot(): string {
  const top = git(process.cwd(), ["rev-parse", "--show-toplevel"]);
  if (top) return path.dirname(top);
  return process.cwd();
}

function globToRegExp(glob: string): RegExp {
  let out = "";
  for (const ch of glob) {
    if (ch === "*") out += ".*";
    else if (ch === "?") out += ".";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

function isExcluded(name: string, excludes: RegExp[]): boolean {
  if (name.startsWith(".")) return true;
  if (DEFAULT_EXCLUDES.has(name)) return true;
  return excludes.some((re) => re.test(name));
}

function countEntries(dir: string, filter?: (name: string) => boolean): number {
  try {
    return fs.readdirSync(dir).filter((name) => !filter || filter(name)).length;
  } catch {
    return 0;
  }
}

export function buildWorkspaceRecord(absPath: string): WorkspaceRecord {
  const name = path.basename(absPath);
  const versionPath = path.join(absPath, ".trellis", ".version");
  let trellisVersion: string | null = null;
  try {
    trellisVersion = fs.readFileSync(versionPath, "utf-8").trim() || null;
  } catch {
    trellisVersion = null;
  }

  const opencodeDir = path.join(absPath, ".opencode");
  let opencodeAdapter: string | null = null;
  if (fs.existsSync(opencodeDir)) {
    try {
      opencodeAdapter = resolveOpenCodeAdapter(absPath);
    } catch {
      opencodeAdapter = null;
    }
  }

  const platforms = [...getConfiguredPlatforms(absPath)];

  const isWorktree = fs.existsSync(path.join(absPath, ".git")) &&
    fs.statSync(path.join(absPath, ".git")).isFile();
  const branch = git(absPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const head = git(absPath, ["rev-parse", "--short", "HEAD"]);
  const status = git(absPath, ["status", "--porcelain", "--untracked-files=no"]);

  return {
    name,
    path: absPath,
    trellisVersion,
    opencodeAdapter,
    platforms,
    git: {
      branch: branch && branch !== "HEAD" ? branch : null,
      head,
      isWorktree,
      dirtyTracked: Boolean(status),
    },
    sessionCount: countEntries(path.join(absPath, ".trellis", ".runtime", "sessions"), (n) => n.endsWith(".json")),
    taskCount: countEntries(path.join(absPath, ".trellis", "tasks"), (n) => n !== "archive" && !n.startsWith(".")),
    discoveredAt: new Date().toISOString(),
    lastUpdatedAt: null,
    status: trellisVersion === VERSION ? "ready" : "needs-update",
  };
}

function findWorkspaceDirs(root: string, excludes: RegExp[]): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (isExcluded(entry.name, excludes)) continue;
    const abs = path.join(root, entry.name);
    if (fs.existsSync(path.join(abs, ".trellis"))) found.push(path.resolve(abs));
  }
  return found.sort();
}

export function discoverWorkspaces(options: DiscoverOptions = {}): {
  state: GlobalState;
  added: string[];
  updated: string[];
  removed: string[];
  total: number;
} {
  const excludes = (options.exclude ?? []).map(globToRegExp);
  const existing = loadGlobalState();
  const roots =
    options.roots && options.roots.length > 0
      ? options.roots.map((r) => path.resolve(r))
      : [...new Set([currentScanRoot(), ...existing.roots])].map((r) => path.resolve(r));

  const found = new Set<string>();
  for (const root of roots) {
    for (const dir of findWorkspaceDirs(root, excludes)) {
      found.add(dir);
    }
  }

  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  const workspaces: Record<string, WorkspaceRecord> = { ...existing.workspaces };
  const prune = options.prune !== false;

  for (const dir of found) {
    const previous = workspaces[dir];
    const record = buildWorkspaceRecord(dir);
    if (previous) {
      record.discoveredAt = previous.discoveredAt;
      record.lastUpdatedAt = previous.lastUpdatedAt;
      record.git.dirtyTracked = record.git.dirtyTracked;
      workspaces[dir] = record;
      updated.push(dir);
    } else {
      workspaces[dir] = record;
      added.push(dir);
    }
  }

  if (prune) {
    for (const dir of Object.keys(workspaces)) {
      const valid = fs.existsSync(path.join(dir, ".trellis"));
      if (!valid || (!found.has(dir) && !roots.some((r) => dir.startsWith(r + path.sep)))) {
        if (!valid) {
          delete workspaces[dir];
          removed.push(dir);
        }
      }
    }
  }

  const state: GlobalState = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    roots: [...new Set([...roots, ...existing.roots])],
    workspaces,
  };
  saveGlobalState(state);

  if (options.quiet) {
    // Library callers (e.g. update --all) print their own summary.
  } else if (options.json) {
    console.log(JSON.stringify({ added, updated, removed, total: Object.keys(workspaces).length, state }, null, 2));
  } else {
    console.log(`Discovered ${Object.keys(workspaces).length} workspace(s) under ${roots.join(", ")}`);
    console.log(`  added: ${added.length}, updated: ${updated.length}, removed: ${removed.length}`);
    for (const dir of Object.keys(workspaces).sort()) {
      const w = workspaces[dir];
      console.log(
        `  ${w.name}  ${w.trellisVersion ?? "?"}  ${w.opencodeAdapter ?? "-"}  ${w.status}  ${dir}`,
      );
    }
  }

  return { state, added, updated, removed, total: Object.keys(workspaces).length };
}

export function listWorkspaces(json = false): GlobalState {
  const state = loadGlobalState();
  if (json) {
    console.log(JSON.stringify(state, null, 2));
  } else {
    console.log(`Global state: ${loadGlobalState().updatedAt}`);
    for (const dir of Object.keys(state.workspaces).sort()) {
      const w = state.workspaces[dir];
      console.log(
        `  ${w.name}  ${w.trellisVersion ?? "?"}  ${w.opencodeAdapter ?? "-"}  ${w.status}  ${dir}`,
      );
    }
  }
  return state;
}

export function forgetWorkspace(target: string): boolean {
  const state = loadGlobalState();
  const abs = path.resolve(target);
  const key = Object.keys(state.workspaces).find(
    (p) => p === abs || state.workspaces[p].name === target,
  );
  if (!key) {
    console.error(`Not registered: ${target}`);
    return false;
  }
  delete state.workspaces[key];
  state.updatedAt = new Date().toISOString();
  saveGlobalState(state);
  console.log(`Forgot: ${key}`);
  return true;
}


/** Upsert one workspace into the global registry (used by init / single update). */
export function registerWorkspace(
  targetDir: string,
  options: { updated?: boolean; root?: string } = {},
): WorkspaceRecord | null {
  const abs = path.resolve(targetDir);
  if (!fs.existsSync(path.join(abs, ".trellis"))) return null;
  const state = loadGlobalState();
  const previous = state.workspaces[abs];
  const record = buildWorkspaceRecord(abs);
  if (previous) {
    record.discoveredAt = previous.discoveredAt;
    record.lastUpdatedAt = options.updated
      ? new Date().toISOString()
      : previous.lastUpdatedAt;
  } else if (options.updated) {
    record.lastUpdatedAt = new Date().toISOString();
  }
  const root = path.resolve(options.root ?? path.dirname(abs));
  state.roots = [...new Set([...state.roots, root])];
  state.workspaces[abs] = record;
  state.updatedAt = new Date().toISOString();
  saveGlobalState(state);
  return record;
}

export async function discover(options: DiscoverOptions = {}): Promise<void> {
  discoverWorkspaces(options);
}
