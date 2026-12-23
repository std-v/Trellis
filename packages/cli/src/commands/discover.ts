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
  maxDepth?: number;
}

const DEFAULT_MAX_DEPTH = 4;

const DEFAULT_EXCLUDES = new Set([
  "node_modules",
  ".git",
  "archive",
  ".backup",
  "dist",
  "build",
  "target",
  "out",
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

export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (const ch of glob) {
    if (ch === "*") out += ".*";
    else if (ch === "?") out += ".";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

export function matchesExclude(
  dir: string,
  excludes: RegExp[],
  name = path.basename(dir),
): boolean {
  return excludes.some((re) => re.test(name) || re.test(dir));
}

function isTraversalExcluded(name: string, excludes: RegExp[]): boolean {
  if (name.startsWith(".")) return true;
  if (DEFAULT_EXCLUDES.has(name)) return true;
  if (name.startsWith("dist-")) return true;
  return excludes.some((re) => re.test(name));
}

function countEntries(dir: string, filter?: (name: string) => boolean): number {
  try {
    return fs.readdirSync(dir).filter((name) => !filter || filter(name)).length;
  } catch {
    return 0;
  }
}

function detectParent(absPath: string, candidates: string[]): string | null {
  let parent: string | null = null;
  for (const candidate of candidates) {
    if (candidate === absPath) continue;
    if (
      absPath.startsWith(candidate + path.sep) &&
      (!parent || candidate.length > parent.length)
    ) {
      parent = candidate;
    }
  }
  return parent;
}

function isSubmodulePath(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const out = git(parent, ["ls-files", "--stage", "--", rel]);
  if (!out) return false;
  return out.startsWith("160000 ");
}

export function buildWorkspaceRecord(
  absPath: string,
  meta: { parentWorkspace?: string | null; isSubmodule?: boolean; depth?: number } = {},
): WorkspaceRecord {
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
    parentWorkspace: meta.parentWorkspace ?? null,
    isSubmodule: meta.isSubmodule ?? false,
    depth: meta.depth ?? 0,
  };
}

function findWorkspaceDirs(
  root: string,
  excludes: RegExp[],
  maxDepth: number,
): Map<string, number> {
  const results = new Map<string, number>();
  const visited = new Set<string>();

  const walk = (dir: string, depth: number): void => {
    let real: string;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visited.has(real)) return;
    visited.add(real);

    const abs = path.resolve(dir);
    if (fs.existsSync(path.join(abs, ".trellis"))) {
      const previous = results.get(abs);
      if (previous === undefined || depth < previous) {
        results.set(abs, depth);
      }
    }

    if (depth >= maxDepth) return;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (isTraversalExcluded(entry.name, excludes)) continue;
      const child = path.join(abs, entry.name);
      if (entry.isDirectory()) {
        walk(child, depth + 1);
      } else if (entry.isSymbolicLink()) {
        try {
          if (fs.statSync(child).isDirectory()) walk(child, depth + 1);
        } catch {
          // Broken symlink.
        }
      }
    }
  };

  walk(path.resolve(root), 0);
  return results;
}

export function discoverWorkspaces(options: DiscoverOptions = {}): {
  state: GlobalState;
  added: string[];
  updated: string[];
  removed: string[];
  total: number;
} {
  const excludes = (options.exclude ?? []).map(globToRegExp);
  const maxDepth =
    typeof options.maxDepth === "number" && options.maxDepth >= 0
      ? Math.floor(options.maxDepth)
      : DEFAULT_MAX_DEPTH;
  const existing = loadGlobalState();
  const roots =
    options.roots && options.roots.length > 0
      ? options.roots.map((r) => path.resolve(r))
      : [...new Set([currentScanRoot(), ...existing.roots])].map((r) => path.resolve(r));

  const foundDepths = new Map<string, number>();
  for (const root of roots) {
    for (const [dir, depth] of findWorkspaceDirs(root, excludes, maxDepth)) {
      const previous = foundDepths.get(dir);
      if (previous === undefined || depth < previous) {
        foundDepths.set(dir, depth);
      }
    }
  }
  const found = [...foundDepths.keys()].sort();
  const foundSet = new Set(found);

  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  const workspaces: Record<string, WorkspaceRecord> = { ...existing.workspaces };
  const prune = options.prune !== false;

  const existingValid = Object.keys(workspaces).filter((dir) =>
    fs.existsSync(path.join(dir, ".trellis")),
  );
  const candidates = [...new Set([...found, ...existingValid])];

  for (const dir of found) {
    const previous = workspaces[dir];
    const parentWorkspace = detectParent(dir, candidates);
    const record = buildWorkspaceRecord(dir, {
      parentWorkspace,
      isSubmodule: parentWorkspace ? isSubmodulePath(parentWorkspace, dir) : false,
      depth: foundDepths.get(dir) ?? 0,
    });
    if (previous) {
      record.discoveredAt = previous.discoveredAt;
      record.lastUpdatedAt = previous.lastUpdatedAt;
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
      if (!valid || (!foundSet.has(dir) && !roots.some((r) => dir.startsWith(r + path.sep)))) {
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
      const indent = "  ".repeat(Math.max(0, (w.depth ?? 1) - 1));
      const tags = [
        w.parentWorkspace ? `parent=${path.basename(w.parentWorkspace)}` : "",
        w.isSubmodule ? "submodule" : "",
      ]
        .filter(Boolean)
        .join(",");
      console.log(
        `  ${indent}${w.name}  ${w.trellisVersion ?? "?"}  ${w.opencodeAdapter ?? "-"}  ${w.status}${tags ? `  [${tags}]` : ""}  ${dir}`,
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
    console.log(`Global state: ${state.updatedAt}`);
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
  const candidates = Object.keys(state.workspaces).filter((dir) =>
    fs.existsSync(path.join(dir, ".trellis")),
  );
  const parentWorkspace = detectParent(abs, candidates);
  const record = buildWorkspaceRecord(abs, {
    parentWorkspace,
    isSubmodule: parentWorkspace ? isSubmodulePath(parentWorkspace, abs) : false,
    depth: previous?.depth ?? (parentWorkspace ? 1 : 0),
  });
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
