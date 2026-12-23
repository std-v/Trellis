import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  OPENCODE_V1,
  OPENCODE_V2,
  collectOpenCodeTemplates,
  configureOpenCode,
  resolveOpenCodeAdapter,
} from "../../src/configurators/opencode.js";

function writeConfigPin(cwd: string, adapter: string): void {
  fs.mkdirSync(path.join(cwd, ".trellis"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, ".trellis", "config.yaml"),
    `platforms:\n  opencode:\n    adapter: ${adapter}\n`,
  );
}

describe("opencode adapter shards", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-opencode-shard-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("resolves an explicit config.yaml adapter pin", () => {
    writeConfigPin(tmpDir, OPENCODE_V2);
    expect(resolveOpenCodeAdapter(tmpDir)).toBe(OPENCODE_V2);
    writeConfigPin(tmpDir, OPENCODE_V1);
    expect(resolveOpenCodeAdapter(tmpDir)).toBe(OPENCODE_V1);
  });

  it("v1 shard ships the factory plugins + package.json", () => {
    const files = collectOpenCodeTemplates(OPENCODE_V1);
    expect(files.has(".opencode/plugins/session-start.js")).toBe(true);
    expect(files.has(".opencode/plugins/inject-spec-context.js")).toBe(true);
    expect(files.has(".opencode/package.json")).toBe(true);
    expect(files.has(".opencode/plugins/trellis.js")).toBe(false);
    expect(files.has(".opencode/lib/trellis-context.js")).toBe(true);
  });

  it("v2 shard ships a single plugin with setup() and no v1 plugin files", () => {
    const files = collectOpenCodeTemplates(OPENCODE_V2);
    expect(files.has(".opencode/plugins/trellis.js")).toBe(true);
    expect(files.has(".opencode/plugins/session-start.js")).toBe(false);
    expect(files.has(".opencode/package.json")).toBe(false);
    expect(files.has(".opencode/lib/trellis-context.js")).toBe(true);
    const plugin = files.get(".opencode/plugins/trellis.js") ?? "";
    expect(plugin).toContain("async setup(pluginCtx)");
  });

  it("switching v1 -> v2 retires unmodified v1 owned files", async () => {
    writeConfigPin(tmpDir, OPENCODE_V1);
    await configureOpenCode(tmpDir);
    expect(fs.existsSync(path.join(tmpDir, ".opencode/plugins/session-start.js"))).toBe(true);

    writeConfigPin(tmpDir, OPENCODE_V2);
    await configureOpenCode(tmpDir);
    expect(fs.existsSync(path.join(tmpDir, ".opencode/plugins/session-start.js"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".opencode/plugins/trellis.js"))).toBe(true);

    writeConfigPin(tmpDir, OPENCODE_V1);
    await configureOpenCode(tmpDir);
    expect(fs.existsSync(path.join(tmpDir, ".opencode/plugins/trellis.js"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".opencode/plugins/session-start.js"))).toBe(true);
  });
});

describe("opencode legacy V2-PORT patch takeover", () => {
  it("removes legacy dual-entry patch plugins + patch docs on v2 and preserves runtime sessions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-opencode-legacy-"));
    try {
      writeConfigPin(tmpDir, OPENCODE_V2);
      fs.mkdirSync(path.join(tmpDir, ".opencode/plugins"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, ".trellis/.runtime/sessions"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, ".opencode/plugins/session-start.js"),
        "export default { id: 'x', async setup(pluginCtx) { await pluginCtx.session.hook('context', () => {}) } }\n",
      );
      fs.writeFileSync(path.join(tmpDir, ".opencode/V2-PORT.md"), "legacy patch\n");
      fs.writeFileSync(path.join(tmpDir, ".opencode/v2-port.patch"), "diff\n");
      const sessionFile = path.join(
        tmpDir,
        ".trellis/.runtime/sessions/opencode_ses_legacy.json",
      );
      fs.writeFileSync(sessionFile, JSON.stringify({ current_task: ".trellis/tasks/x" }));

      await configureOpenCode(tmpDir);

      expect(fs.existsSync(path.join(tmpDir, ".opencode/plugins/session-start.js"))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, ".opencode/plugins/trellis.js"))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, ".opencode/V2-PORT.md"))).toBe(false);
      expect(fs.readFileSync(sessionFile, "utf-8")).toContain("current_task");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
