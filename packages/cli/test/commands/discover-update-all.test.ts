import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { discoverWorkspaces } from "../../src/commands/discover.js";
import {
  commitAndPushUpdate,
  createFullBackup,
  pruneOldBackups,
} from "../../src/commands/update.js";
import { retireOpenCodeShardFiles } from "../../src/configurators/opencode.js";
import {
  classifyRecoveryDirty,
  getRecoveryResiduePaths,
  getTrackedDirtyPaths,
} from "../../src/utils/update-recovery.js";

let tmpRoot: string;
let originalHome: string | undefined;
let originalCwd: string;

function git(cwd: string, args: string[]): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
}

function initRepo(dir: string): void {
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
}

function commitAll(dir: string, message: string): void {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", message]);
}

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf-8");
}

function workspaceFixture(dir: string, version = "0.6.17"): void {
  writeFile(path.join(dir, ".trellis", ".version"), `${version}\n`);
  writeFile(
    path.join(dir, ".trellis", "config.yaml"),
    "platforms:\n  opencode:\n    adapter: opencode@v2\n",
  );
  writeFile(
    path.join(dir, ".trellis", ".template-hashes.json"),
    `${JSON.stringify({ hashes: {} }, null, 2)}\n`,
  );
  fs.mkdirSync(path.join(dir, ".opencode", "plugins"), { recursive: true });
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-705-test-"));
  originalHome = process.env.HOME;
  originalCwd = process.cwd();
  process.env.HOME = path.join(tmpRoot, "home");
  fs.mkdirSync(process.env.HOME, { recursive: true });
});

afterEach(() => {
  process.chdir(originalCwd);
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("discoverWorkspaces (recursive + nested)", () => {
  it("finds nested workspaces with depth/parent/submodule metadata", () => {
    const proj = path.join(tmpRoot, "proj");
    const top = path.join(proj, "parent");
    const nested = path.join(top, "mcp");
    const deep = path.join(nested, "too-deep");
    workspaceFixture(top);
    initRepo(top);
    commitAll(top, "init top");

    const nestedRepo = path.join(tmpRoot, "nested-repo");
    workspaceFixture(nestedRepo);
    workspaceFixture(deep);
    initRepo(nestedRepo);
    commitAll(nestedRepo, "init nested");
    const nestedHead = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: nestedRepo,
      encoding: "utf-8",
    }).stdout.trim();

    // Track mcp as a gitlink (submodule pointer) in the parent repo.
    git(top, [
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${nestedHead},mcp`,
    ]);
    git(top, ["commit", "-qm", "add mcp gitlink"]);
    fs.cpSync(nestedRepo, nested, { recursive: true });

    const defaultResult = discoverWorkspaces({
      roots: [proj],
      quiet: true,
    });
    const topRecord = defaultResult.state.workspaces[top];
    const nestedRecord = defaultResult.state.workspaces[nested];
    const deepRecord = defaultResult.state.workspaces[deep];
    expect(topRecord).toBeDefined();
    expect(nestedRecord).toBeDefined();
    expect(nestedRecord.depth).toBe(2);
    expect(nestedRecord.parentWorkspace).toBe(top);
    expect(nestedRecord.isSubmodule).toBe(true);
    expect(deepRecord).toBeDefined();
    expect(deepRecord.depth).toBe(3);
    expect(deepRecord.parentWorkspace).toBe(nested);

    fs.rmSync(path.join(process.env.HOME!, ".trellis", "state.json"), {
      force: true,
    });
    const shallow = discoverWorkspaces({
      roots: [proj],
      quiet: true,
      maxDepth: 1,
    });
    expect(shallow.state.workspaces[top]).toBeDefined();
    expect(shallow.state.workspaces[nested]).toBeUndefined();
    expect(shallow.state.workspaces[deep]).toBeUndefined();
  });

  it("skips node_modules/.git/dist/build/target and excluded names", () => {
    const proj = path.join(tmpRoot, "proj");
    for (const name of [
      "node_modules",
      ".hidden",
      "dist",
      "dist-copy",
      "build",
      "target",
      "out",
      "archive",
    ]) {
      workspaceFixture(path.join(proj, name, "ws"));
    }
    workspaceFixture(path.join(proj, "keep"));
    workspaceFixture(path.join(proj, "skip-me"));

    const result = discoverWorkspaces({
      roots: [proj],
      exclude: ["skip-*"],
      quiet: true,
    });
    expect(result.state.workspaces[path.join(proj, "keep")]).toBeDefined();
    expect(Object.keys(result.state.workspaces)).toHaveLength(1);
  });
});

describe("update-recovery dirty classification", () => {
  it("classifies managed residue, user data, gitlink and blocking paths", () => {
    const dir = path.join(tmpRoot, "ws");
    workspaceFixture(dir);
    writeFile(
      path.join(dir, ".opencode", "plugins", "session-start.js"),
      "legacy plugin\n",
    );
    writeFile(path.join(dir, ".trellis", "tasks", "t", "task.json"), "{}\n");
    initRepo(dir);
    commitAll(dir, "init");

    // Simulate interrupted update: delete legacy plugin and update hashes.
    fs.rmSync(path.join(dir, ".opencode", "plugins", "session-start.js"));
    writeFile(
      path.join(dir, ".trellis", ".template-hashes.json"),
      JSON.stringify({ hashes: { ".trellis/scripts/task.py": "abc" } }),
    );
    fs.appendFileSync(
      path.join(dir, ".trellis", "tasks", "t", "task.json"),
      "edited\n",
    );
    writeFile(path.join(dir, "docs.md"), "doc\n");
    writeFile(path.join(dir, "other.md"), "other\n");
    git(dir, ["add", "-A"]);
    // Stage the user-data change; leave docs.md dirty in the worktree too.
    fs.appendFileSync(path.join(dir, "docs.md"), "edited\n");

    const residue = getRecoveryResiduePaths(dir);
    expect(residue.has(".opencode/plugins/session-start.js")).toBe(true);
    expect(residue.has(".trellis/.version")).toBe(true);

    const dirty = getTrackedDirtyPaths(dir);
    expect(dirty).toContain(".opencode/plugins/session-start.js");
    expect(dirty).toContain("docs.md");

    const cls = classifyRecoveryDirty(dir);
    expect(cls.residue).toContain(".opencode/plugins/session-start.js");
    expect(cls.userData).toEqual([".trellis/tasks/t/task.json"]);
    expect(cls.blocking).toEqual(["docs.md", "other.md"]);
  });

  it("treats gitlinks as allowed only for registered nested workspaces", () => {
    const dir = path.join(tmpRoot, "ws-gitlink");
    workspaceFixture(dir);
    initRepo(dir);
    commitAll(dir, "init");
    const head = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf-8",
    }).stdout.trim();
    fs.mkdirSync(path.join(dir, "deploy"), { recursive: true });
    git(dir, [
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${head},deploy`,
    ]);

    const unregistered = classifyRecoveryDirty(dir, []);
    expect(unregistered.blocking).toContain("deploy");
    expect(unregistered.gitlinks).toEqual([]);

    const registered = classifyRecoveryDirty(dir, [path.join(dir, "deploy")]);
    expect(registered.gitlinks).toEqual(["deploy"]);
    expect(registered.blocking).toEqual([]);
  });
});

describe("commitAndPushUpdate isolated temp index", () => {
  it("commits only explicit paths (including deletions) and keeps pre-staged changes", () => {
    const dir = path.join(tmpRoot, "repo");
    fs.mkdirSync(dir, { recursive: true });
    initRepo(dir);
    writeFile(path.join(dir, "a.txt"), "a1\n");
    writeFile(path.join(dir, "delete-me.txt"), "bye\n");
    writeFile(path.join(dir, "staged-user.txt"), "u1\n");
    writeFile(path.join(dir, "untouched.txt"), "keep\n");
    commitAll(dir, "init");

    // Update scope: modify a.txt, delete delete-me.txt, add new.txt.
    writeFile(path.join(dir, "a.txt"), "a2\n");
    fs.rmSync(path.join(dir, "delete-me.txt"));
    writeFile(path.join(dir, "new.txt"), "new\n");
    // Pre-existing staged user change that must NOT enter the update commit.
    writeFile(path.join(dir, "staged-user.txt"), "u2\n");
    git(dir, ["add", "--", "staged-user.txt"]);

    commitAndPushUpdate(dir, {
      touchedPaths: new Set(["a.txt", "new.txt"]),
      preExistingManaged: [],
      removedLegacy: ["delete-me.txt"],
      newVersion: "1.2.3",
      oldVersion: "1.0.0",
      adapterId: "opencode@v2",
      push: false,
    });

    const show = spawnSync(
      "git",
      ["show", "--name-status", "--format=%s", "HEAD"],
      { cwd: dir, encoding: "utf-8" },
    );
    expect(show.status).toBe(0);
    expect(show.stdout).toContain("chore(trellis): update to 1.2.3 (opencode@v2)");
    expect(show.stdout).toContain("M\ta.txt");
    expect(show.stdout).toContain("A\tnew.txt");
    expect(show.stdout).toContain("D\tdelete-me.txt");
    expect(show.stdout).not.toContain("staged-user.txt");

    // User's staged change stays staged and uncommitted.
    const porcelain = spawnSync(
      "git",
      ["status", "--porcelain", "--untracked-files=no"],
      { cwd: dir, encoding: "utf-8" },
    ).stdout;
    expect(porcelain).toContain("M  staged-user.txt");
    expect(porcelain).not.toContain("staged-user.txt "); // no worktree modification
    expect(porcelain).not.toContain("a.txt");
  });
});

describe("retireOpenCodeShardFiles dry mode", () => {
  it("apply=false reports retired files without deleting them", () => {
    const dir = path.join(tmpRoot, "ws-dry");
    workspaceFixture(dir);
    const legacyPlugin = path.join(
      dir,
      ".opencode",
      "plugins",
      "session-start.js",
    );
    writeFile(
      legacyPlugin,
      'export default { id: "x", async setup(c) { await c.session.hook("context", () => {}) } }\n',
    );
    const legacyDoc = path.join(dir, ".opencode", "V2-PORT.md");
    writeFile(legacyDoc, "legacy\n");

    const result = retireOpenCodeShardFiles(dir, "opencode@v2", {
      apply: false,
    });
    expect(result.removed).toContain(".opencode/plugins/session-start.js");
    expect(result.removed).toContain(".opencode/V2-PORT.md");
    expect(fs.existsSync(legacyPlugin)).toBe(true);
    expect(fs.existsSync(legacyDoc)).toBe(true);
  });
});

describe("backup retention", () => {
  it("prunes old .backup-* directories and keeps the newest N", () => {
    const dir = path.join(tmpRoot, "backup-repo");
    fs.mkdirSync(path.join(dir, ".trellis"), { recursive: true });
    for (let i = 1; i <= 5; i++) {
      fs.mkdirSync(
        path.join(dir, ".trellis", `.backup-2026-01-0${i}T00-00-00`),
      );
    }
    const removed = pruneOldBackups(dir, 3);
    expect(removed.sort()).toEqual([
      ".backup-2026-01-01T00-00-00",
      ".backup-2026-01-02T00-00-00",
    ]);
    const remaining = fs
      .readdirSync(path.join(dir, ".trellis"))
      .filter((n) => n.startsWith(".backup-"))
      .sort();
    expect(remaining).toEqual([
      ".backup-2026-01-03T00-00-00",
      ".backup-2026-01-04T00-00-00",
      ".backup-2026-01-05T00-00-00",
    ]);
  });

  it("createFullBackup reuses .backup-<timestamp> and prunes to 3", () => {
    const dir = path.join(tmpRoot, "backup-create-repo");
    workspaceFixture(dir);
    writeFile(path.join(dir, ".opencode", "plugins", "a.js"), "a\n");
    for (let i = 1; i <= 3; i++) {
      fs.mkdirSync(
        path.join(dir, ".trellis", `.backup-2026-01-0${i}T00-00-00`),
      );
    }
    const backup = createFullBackup(dir);
    expect(backup).toBeTruthy();
    expect(path.basename(backup!)).toMatch(/^\.backup-/);
    const remaining = fs
      .readdirSync(path.join(dir, ".trellis"))
      .filter((n) => n.startsWith(".backup-") && n !== ".backup");
    expect(remaining).toHaveLength(3);
    expect(remaining).toContain(path.basename(backup!));
  });

  it("commitAndPushUpdate does not include .trellis/.backup/.gitignore", () => {
    const dir = path.join(tmpRoot, "repo-backup-ignore");
    workspaceFixture(dir);
    initRepo(dir);
    commitAll(dir, "init");
    const headBefore = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf-8",
    }).stdout.trim();
    writeFile(path.join(dir, ".trellis", ".backup", ".gitignore"), "*\n!.gitignore\n");
    commitAndPushUpdate(dir, {
      touchedPaths: new Set(),
      preExistingManaged: [],
      removedLegacy: [],
      newVersion: "1.0.0",
      oldVersion: "1.0.0",
      adapterId: "opencode@v2",
      push: false,
    });
    const headAfter = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf-8",
    }).stdout.trim();
    expect(headAfter).toBe(headBefore);
  });
});
