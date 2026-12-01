import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("managed process owns adapter lifetime and drains it with native shutdown", { timeout: 10000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-adapter-lifetime-"));
  const fixture = path.join(root, "native.mjs");
  // A busy host, as a whole run's other files make it: the native's start outlasts the test's first seconds. It writes
  // its pid only once the test lets it begin (the file its second argument names). It leaves once its parent has gone,
  // as when a failed test kills that parent before the native ever wrote its pid.
  await writeFile(fixture, `#!${process.execPath}\nimport {existsSync, writeFileSync} from "node:fs";
    if (process.argv[2] === "debug") { console.log(JSON.stringify({models:[{slug:"fixture-native"}]})); process.exit(0); }
    const begin = setInterval(() => { if (!existsSync(process.argv[3])) return; clearInterval(begin);
      writeFileSync(process.argv[2],String(process.pid)); }, 10);
    const parent = process.ppid; setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 100);`);
  await chmod(fixture, 0o700);
  const processPath = fileURLToPath(import.meta.resolve("@local/vibe64-runtime/server/codexAppServerProcess"));
  const beginPath = path.join(root, "native.begin");
  const child = spawn(process.execPath, [processPath, root, fixture, path.join(root, "native.pid"), beginPath], {
    env: { ...process.env, VIBE64_CODEX_APP_SERVER_RUNTIME_TOKEN: randomUUID() }, stdio: "ignore"
  });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await rm(root, { recursive: true, force: true }); });
  /** A file's text once something has written it, read until then; the wait ends if the managed process ends first. */
  async function written(file) {
    for (;;) {
      const text = await readFile(file, "utf8").catch(() => "");
      if (text) return text;
      assert.ok(child.exitCode === null && child.signalCode === null,
        `the managed process ended (${child.exitCode ?? child.signalCode}) before it wrote ${path.basename(file)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  // The managed process writes its adapter's descriptor (by a rename, whole) before it starts the native.
  const { baseUrl } = JSON.parse(await written(path.join(root, "history-adapter.json")));
  await writeFile(beginPath, "");
  const nativePid = await written(path.join(root, "native.pid"));
  assert.equal((await fetch(`${baseUrl}/not-an-upstream`)).status, 404);
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await exited;
  assert.throws(() => process.kill(Number(nativePid), 0), { code: "ESRCH" });
  await assert.rejects(fetch(`${baseUrl}/not-an-upstream`));
  await assert.rejects(readFile(path.join(root, "history-adapter.json")), { code: "ENOENT" });
});
