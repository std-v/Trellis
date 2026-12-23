#!/usr/bin/env node
// Check upstream mindfold-ai/Trellis tags and compute our year-versioned tag.
// Usage: node scripts/upstream-sync.mjs check   -> prints JSON
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const UPSTREAM_URL = "https://github.com/mindfold-ai/Trellis.git";
const PIN_PATH = "docs/upstream-sync/pin.json";

function cmpSemver(a, b) {
  const pa = a.replace(/^v/, "").split("-");
  const pb = b.replace(/^v/, "").split("-");
  const ca = pa[0].split(".").map(Number);
  const cb = pb[0].split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((ca[i] ?? 0) !== (cb[i] ?? 0)) return (ca[i] ?? 0) - (cb[i] ?? 0);
  }
  const ra = pa[1] ?? "";
  const rb = pb[1] ?? "";
  if (ra === rb) return 0;
  if (!ra) return 1;
  if (!rb) return -1;
  return ra < rb ? -1 : 1;
}

function latestUpstreamTag() {
  const out = execFileSync("git", ["ls-remote", "--tags", UPSTREAM_URL], {
    encoding: "utf-8",
    timeout: 30_000,
  });
  const tags = new Set();
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/refs\/tags\/(v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\^\{\})?$/);
    if (m) tags.add(m[1]);
  }
  return [...tags].sort(cmpSemver).at(-1) ?? null;
}

function ourVersionFor(upstreamTag, date = new Date()) {
  const raw = upstreamTag.replace(/^v/, "");
  const [core, pre] = raw.split(/-(.+)/);
  const [major, minor, patch] = core.split(".").map(Number);
  const mmmpp = major * 10000 + minor * 100 + patch;
  const yy = String(date.getFullYear() % 100).padStart(2, "0");
  const qmm = (Math.floor(date.getMonth() / 3) + 1) * 100 + (date.getMonth() + 1);
  const version = `${yy}.${qmm}.${mmmpp}${pre ? `-${pre}` : ""}`;
  return { version, tag: `v${version}` };
}

function readPin() {
  try {
    return JSON.parse(fs.readFileSync(PIN_PATH, "utf-8"));
  } catch {
    return { upstreamTag: null, ourVersion: null };
  }
}

const cmd = process.argv[2] ?? "check";
const latest = latestUpstreamTag();
const pin = readPin();
if (cmd === "check") {
  const update = Boolean(latest && latest !== pin.upstreamTag);
  const computed = latest ? ourVersionFor(latest) : null;
  console.log(JSON.stringify({ update, latestTag: latest, pin, computed }, null, 2));
} else if (cmd === "write-pin") {
  const tag = process.argv[3] ?? latest;
  if (!tag) process.exit(1);
  const computed = ourVersionFor(tag);
  fs.writeFileSync(
    PIN_PATH,
    JSON.stringify({ upstreamTag: tag, ourVersion: computed.version, updatedAt: new Date().toISOString() }, null, 2) + "\n",
  );
  console.log(JSON.stringify({ upstreamTag: tag, ...computed }));
} else {
  console.error("usage: upstream-sync.mjs check|write-pin [tag]");
  process.exit(2);
}
