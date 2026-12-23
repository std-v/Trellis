import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { AI_TOOLS } from "../types/ai-tools.js";
import { getOpenCodeTemplatePath } from "../templates/extract.js";
import { getSharedHookScriptsForPlatform } from "../templates/shared-hooks/index.js";
import { toPosix } from "../utils/posix.js";
import { computeHash, loadHashes, saveHashes } from "../utils/template-hash.js";
import {
  collectSkillTemplates,
  replacePythonCommandLiterals,
  resolveBundledSkills,
  resolveCommands,
  resolveSkills,
  writeTemplateMap,
} from "./shared.js";

export const OPENCODE_V1 = "opencode@v1";
export const OPENCODE_V2 = "opencode@v2";
export type OpenCodeAdapterId = typeof OPENCODE_V1 | typeof OPENCODE_V2;

export const OPENCODE_ADAPTERS: readonly OpenCodeAdapterId[] = [
  OPENCODE_V1,
  OPENCODE_V2,
];

const ADAPTER_RECORD_REL = path.join(".opencode", ".trellis-adapter.json");

/** Shard-owned files inside the user's project (shared base excluded). */
const V1_OWNED_PATHS = [
  ".opencode/plugins/session-start.js",
  ".opencode/plugins/inject-workflow-state.js",
  ".opencode/plugins/inject-subagent-context.js",
  ".opencode/plugins/inject-spec-context.js",
  ".opencode/package.json",
] as const;

const V2_OWNED_PATHS = [".opencode/plugins/trellis.js"] as const;

/**
 * Files under packages/cli/src/templates/opencode/ that are NOT user-facing
 * assets (build artifacts, runtime caches, etc.).
 */
const EXCLUDE_PATTERNS = [
  ".d.ts",
  ".d.ts.map",
  ".js.map",
  "__pycache__",
  "node_modules",
  "bun.lock",
  ".gitignore",
];

function shouldExclude(filename: string): boolean {
  for (const pattern of EXCLUDE_PATTERNS) {
    if (filename.endsWith(pattern) || filename === pattern) {
      return true;
    }
  }
  return false;
}

function addTree(
  files: Map<string, string>,
  sourceRoot: string,
  relDir: string,
  destPrefix: string,
): void {
  const absDir = path.join(sourceRoot, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir)) {
    if (shouldExclude(entry)) continue;
    const absEntry = path.join(absDir, entry);
    const relEntry = relDir ? path.join(relDir, entry) : entry;
    const stat = statSync(absEntry);
    if (stat.isDirectory()) {
      addTree(files, sourceRoot, relEntry, destPrefix);
    } else {
      const dest = path.posix.join(
        destPrefix,
        toPosix(relEntry.slice(relDir.length).replace(/^[/\\]/, "")),
      );
      files.set(
        dest,
        replacePythonCommandLiterals(readFileSync(absEntry, "utf-8")),
      );
    }
  }
}

function normalizeAdapterId(
  adapterId: string | null | undefined,
): OpenCodeAdapterId {
  return adapterId === OPENCODE_V2 ? OPENCODE_V2 : OPENCODE_V1;
}

export function openCodeShardOwnedPaths(
  adapterId: OpenCodeAdapterId,
): readonly string[] {
  return adapterId === OPENCODE_V2 ? V2_OWNED_PATHS : V1_OWNED_PATHS;
}

/**
 * Collect the file set for one OpenCode adapter shard. Shared base files
 * (agents + lib helpers) are identical across shards.
 */
export function collectOpenCodeShard(
  adapterId: OpenCodeAdapterId,
): Map<string, string> {
  const files = new Map<string, string>();
  const sourceRoot = getOpenCodeTemplatePath();
  addTree(files, sourceRoot, "base/agents", ".opencode/agents");
  addTree(files, sourceRoot, "lib", ".opencode/lib");
  if (adapterId === OPENCODE_V2) {
    addTree(files, sourceRoot, "v2-plugins", ".opencode/plugins");
  } else {
    addTree(files, sourceRoot, "v1-plugins", ".opencode/plugins");
    files.set(
      ".opencode/package.json",
      readFileSync(path.join(sourceRoot, "v1-package.json"), "utf-8"),
    );
  }
  return files;
}

/**
 * Resolve the OpenCode adapter for a project:
 *   1. explicit `.trellis/config.yaml` platforms.opencode.adapter pin
 *   2. `opencode --version` probe (major >= 2 → v2)
 *   3. recorded `.opencode/.trellis-adapter.json` (machine without binary)
 *   4. v1 fallback
 */
export function resolveOpenCodeAdapter(cwd: string): OpenCodeAdapterId {
  const configPath = path.join(cwd, ".trellis", "config.yaml");
  if (existsSync(configPath)) {
    try {
      const lines = readFileSync(configPath, "utf-8").split(/\r?\n/);
      let inPlatforms = false;
      let inOpenCode = false;
      let platformsIndent = -1;
      let opencodeIndent = -1;
      for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const indent = raw.length - raw.trimStart().length;
        if (/^platforms\s*:\s*$/.test(trimmed)) {
          inPlatforms = true;
          platformsIndent = indent;
          inOpenCode = false;
          continue;
        }
        if (!inPlatforms) continue;
        if (indent <= platformsIndent) {
          inPlatforms = false;
          inOpenCode = false;
          continue;
        }
        if (/^opencode\s*:\s*$/.test(trimmed)) {
          inOpenCode = true;
          opencodeIndent = indent;
          continue;
        }
        if (!inOpenCode) continue;
        if (indent <= opencodeIndent) {
          inOpenCode = false;
          continue;
        }
        const m = trimmed.match(/^adapter\s*:\s*["']?(opencode@v[12])["']?/);
        if (m) return normalizeAdapterId(m[1]);
      }
    } catch {
      // Fall through to probe.
    }
  }

  const probe = probeOpenCodeMajor();
  if (probe !== null) {
    return probe >= 2 ? OPENCODE_V2 : OPENCODE_V1;
  }

  const recordPath = path.join(cwd, ADAPTER_RECORD_REL);
  if (existsSync(recordPath)) {
    try {
      const data = JSON.parse(readFileSync(recordPath, "utf-8")) as {
        adapter?: string;
      };
      if (data.adapter === OPENCODE_V1 || data.adapter === OPENCODE_V2) {
        return data.adapter;
      }
    } catch {
      // Corrupt record — fall through.
    }
  }

  return OPENCODE_V1;
}

function probeOpenCodeMajor(): number | null {
  for (const bin of ["opencode", "opencode2"]) {
    try {
      const res = spawnSync(bin, ["--version"], {
        encoding: "utf-8",
        timeout: 5_000,
      });
      if (res.status !== 0 || !res.stdout) continue;
      const m = res.stdout.match(/(\d+)\.\d+/);
      if (m) return Number(m[1]);
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

export function recordOpenCodeAdapter(
  cwd: string,
  adapterId: OpenCodeAdapterId,
): void {
  try {
    const recordPath = path.join(cwd, ADAPTER_RECORD_REL);
    mkdirSync(path.dirname(recordPath), { recursive: true });
    writeFileSync(
      recordPath,
      JSON.stringify(
        { adapter: adapterId, recorded_at: new Date().toISOString() },
        null,
        2,
      ) + "\n",
    );
  } catch {
    // Recording is best-effort; selection still works from config/probe.
  }
}

/**
 * Remove files owned by the retired OpenCode shard when switching adapters.
 * Only files whose content still matches the tracked template hash are
 * deleted — user-modified files are kept and reported.
 */
function isLegacyV2PatchedPlugin(content: string): boolean {
  return (
    /\.session\.hook\(\s*["']context["']/.test(content) ||
    /\.tool\.hook\(\s*["']execute\.before["']/.test(content)
  );
}

export function retireOpenCodeShardFiles(
  cwd: string,
  activeAdapter: OpenCodeAdapterId,
  options: { apply?: boolean } = {},
): { kept: string[]; removed: string[] } {
  const apply = options.apply !== false;
  const retired =
    activeAdapter === OPENCODE_V2 ? V1_OWNED_PATHS : V2_OWNED_PATHS;
  const otherAdapter =
    activeAdapter === OPENCODE_V2 ? OPENCODE_V1 : OPENCODE_V2;
  const otherTemplates = collectOpenCodeShard(otherAdapter);
  const hashes = loadHashes(cwd);
  const kept: string[] = [];
  const removed = new Set<string>();

  for (const rel of retired) {
    const abs = path.join(cwd, rel);
    if (!existsSync(abs)) continue;
    const stored = hashes[rel];
    let content = "";
    try {
      content = readFileSync(abs, "utf-8");
    } catch {
      kept.push(rel);
      continue;
    }
    const current = computeHash(content);
    const otherTemplate = otherTemplates.get(rel);
    const matchesTracked = Boolean(stored) && stored === current;
    const matchesPristine =
      otherTemplate !== undefined &&
      computeHash(otherTemplate ?? "") === current;
    const legacyPatched =
      activeAdapter === OPENCODE_V2 && isLegacyV2PatchedPlugin(content);
    if (matchesTracked || matchesPristine || legacyPatched) {
      if (!apply) {
        removed.add(rel);
        continue;
      }
      try {
        rmSync(abs, { force: true });
        removed.add(rel);
      } catch {
        kept.push(rel);
      }
    } else {
      kept.push(rel);
    }
  }

  if (activeAdapter === OPENCODE_V2) {
    for (const legacyDoc of [".opencode/V2-PORT.md", ".opencode/v2-port.patch"]) {
      const abs = path.join(cwd, legacyDoc);
      if (existsSync(abs)) {
        if (!apply) {
          removed.add(legacyDoc);
          continue;
        }
        try {
          rmSync(abs, { force: true });
          removed.add(legacyDoc);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }

  if (apply && removed.size > 0) {
    const nextHashes = Object.fromEntries(
      Object.entries(hashes).filter(([key]) => !removed.has(key)),
    );
    saveHashes(cwd, nextHashes);
  }
  return { kept, removed: [...removed] };
}

export async function configureOpenCode(cwd: string): Promise<void> {
  const adapterId = resolveOpenCodeAdapter(cwd);
  const { kept } = retireOpenCodeShardFiles(cwd, adapterId);
  if (kept.length > 0) {
    console.warn(
      `Warning: kept modified files from the retired OpenCode shard: ${kept.join(", ")}`,
    );
  }
  await writeTemplateMap(cwd, collectOpenCodeTemplates(adapterId));
}

/**
 * Walk the opencode template directory and produce a `Map<relPath, content>`
 * rooted at `.opencode/`. Shared by both `configureOpenCode` (init-time write)
 * and `collectOpenCodeTemplates` (update-time hash tracking) so the two paths
 * always agree on the exact file set. `commands/` is handled separately (sourced
 * from common template context, not from this directory tree).
 */
export function collectOpenCodeTemplates(
  options: string | { adapterId?: string } | null | undefined = OPENCODE_V1,
): Map<string, string> {
  const adapterId =
    typeof options === "string" ? options : (options?.adapterId ?? OPENCODE_V1);
  const normalizedAdapter = normalizeAdapterId(adapterId);
  const files = collectOpenCodeShard(normalizedAdapter);
  files.set(
    ".opencode/.trellis-adapter.json",
    JSON.stringify({ adapter: normalizedAdapter }, null, 2) + "\n",
  );
  for (const hook of getSharedHookScriptsForPlatform("opencode")) {
    files.set(
      `.opencode/hooks/${hook.name}`,
      replacePythonCommandLiterals(hook.content),
    );
  }
  const ctx = AI_TOOLS.opencode.templateContext;
  for (const cmd of resolveCommands(ctx)) {
    files.set(`.opencode/commands/trellis/${cmd.name}.md`, cmd.content);
  }
  for (const [filePath, content] of collectSkillTemplates(
    ".opencode/skills",
    resolveSkills(ctx),
    resolveBundledSkills(ctx),
  )) {
    files.set(filePath, content);
  }
  return files;
}

/** Adapter-aware template collection used by init/update for a real project. */
export function collectOpenCodeTemplatesForProject(
  cwd: string,
): Map<string, string> {
  return collectOpenCodeTemplates(resolveOpenCodeAdapter(cwd));
}
