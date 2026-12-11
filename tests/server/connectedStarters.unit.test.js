import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const script = fileURLToPath(new URL("../../tooling/development/connected-starters.mjs", import.meta.url));

async function layout(t, starters) {
  const root = await mkdtemp(path.join(os.tmpdir(), "connected-starters-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const own = path.join(root, "vibe64");
  const copy = path.join(root, "seed-jskit");
  await mkdir(own, { recursive: true });
  await writeFile(path.join(own, "package.json"), JSON.stringify({ devDependencies: { "@jskit-ai/jskit-catalog": "0.2.196" } }));
  await mkdir(path.join(copy, ".github"), { recursive: true });
  for (const [folder, pin] of Object.entries(starters)) {
    await mkdir(path.join(copy, folder), { recursive: true });
    await writeFile(path.join(copy, folder, "package.json"), JSON.stringify({ devDependencies: { "@jskit-ai/jskit-catalog": pin } }));
  }
  return (phase) => promisify(execFile)(process.execPath, [script, "--phase", phase, "--source-root", copy, "--project-root", own,
    "--sources-file", path.join(own, ".development/connected.json"), "--repository", "https://github.com/vibe64-dev/seed-jskit"]);
}

test("the connected starters' check passes when every starter pins this repository's JSKIT catalog, and prepare makes nothing", async (t) => {
  const run = await layout(t, { public: "0.2.196", accounts: "0.2.196" });
  assert.match((await run("verify")).stdout, /The JSKIT starters \(accounts, public\) pin JSKIT catalog 0\.2\.196, as Vibe64 does\./u);
  assert.match((await run("prepare")).stdout, /need nothing prepared/u);
});

test("the connected starters' check fails naming each starter on another JSKIT catalog", async (t) => {
  const run = await layout(t, { public: "0.2.196", database: "0.2.195", "accounts-hub": "0.2.194" });
  await assert.rejects(run("verify"), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Vibe64 pins JSKIT catalog 0\.2\.196, but accounts-hub pins 0\.2\.194, database pins 0\.2\.195\. Run `npm run jskit:update`/u);
    return true;
  });
});
