import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface WorkspaceGitInfo {
  branch: string | null;
  head: string | null;
  isWorktree: boolean;
  dirtyTracked: boolean;
}

export interface WorkspaceRecord {
  name: string;
  path: string;
  trellisVersion: string | null;
  opencodeAdapter: string | null;
  platforms: string[];
  git: WorkspaceGitInfo;
  sessionCount: number;
  taskCount: number;
  discoveredAt: string;
  lastUpdatedAt: string | null;
  status: "ready" | "needs-update" | "stale";
  /** Nearest ancestor registered workspace path, if this is a nested workspace. */
  parentWorkspace?: string | null;
  /** True when the parent repo tracks this path as a git submodule (gitlink). */
  isSubmodule?: boolean;
  /** Directory depth relative to the scan root that discovered it (root = 0). */
  depth?: number;
}

export interface GlobalState {
  schemaVersion: 1;
  updatedAt: string;
  roots: string[];
  workspaces: Record<string, WorkspaceRecord>;
}

export function getGlobalStatePath(): string {
  return path.join(os.homedir(), ".trellis", "state.json");
}

function emptyState(): GlobalState {
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    roots: [],
    workspaces: {},
  };
}

export function loadGlobalState(): GlobalState {
  const statePath = getGlobalStatePath();
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf-8")) as Partial<GlobalState>;
    if (raw.schemaVersion !== 1 || typeof raw.workspaces !== "object" || raw.workspaces === null) {
      return emptyState();
    }
    return {
      schemaVersion: 1,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
      roots: Array.isArray(raw.roots) ? raw.roots.filter((r): r is string => typeof r === "string") : [],
      workspaces: raw.workspaces as Record<string, WorkspaceRecord>,
    };
  } catch {
    return emptyState();
  }
}

export function saveGlobalState(state: GlobalState): void {
  const statePath = getGlobalStatePath();
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\n", "utf-8");
  fs.renameSync(tmpPath, statePath);
}
