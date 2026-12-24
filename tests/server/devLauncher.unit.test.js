import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// npm run dev ends as its Vite server ended. A Vite server killed by a signal sent to it alone (a process manager
// stopping that one pid) ends the launcher with the same signal: re-raised while the launcher still listened for it,
// the signal ran its own forwarding handler instead, and the launcher exited 0 as if the server had ended well.
test("the development launcher ends with the signal that killed its Vite server", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-dev-launcher-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Vite loads its configuration in its own process: this one interrupts that process, and only it.
  const config = path.join(root, "vite.config.mjs");
  await writeFile(config, "process.kill(process.pid, \"SIGINT\");\nawait new Promise(() => {});\nexport default {};\n");

  const launcher = spawn(process.execPath, ["bin/dev.js", "--config", config, root], {
    cwd: APP_ROOT,
    env: { PATH: process.env.PATH, HOME: root, APP_ENV: "test" },
    stdio: "ignore"
  });
  // A launcher that regressed to not ending is stopped with the test, never left running.
  t.after(() => launcher.kill("SIGKILL"));
  const ended = await new Promise((resolve, reject) => {
    launcher.once("error", reject);
    launcher.once("exit", (code, signal) => resolve({ code, signal }));
  });

  assert.deepEqual(ended, { code: null, signal: "SIGINT" });
});

// What the launcher hands Vite: the config runs in Vite's own process, writes what that process was given, and ends.
async function launchAndRecord(t, { env, args }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-dev-launcher-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const seen = path.join(root, "seen.json");
  const config = path.join(root, "vite.config.mjs");
  await writeFile(config, [
    "import { writeFileSync } from \"node:fs\";",
    `writeFileSync(${JSON.stringify(seen)}, JSON.stringify({`,
    "  appEnv: process.env.APP_ENV ?? null,",
    "  bypass: process.env.VIBE64_BYPASS_LOCALHOST_CHECK ?? null,",
    "  argv: process.argv.slice(2)",
    "}));",
    "process.exit(0);",
    "export default {};",
    ""
  ].join("\n"));
  const launcher = spawn(process.execPath, ["bin/dev.js", "--config", config, ...args, root], {
    cwd: APP_ROOT,
    env: { PATH: process.env.PATH, HOME: root, ...env },
    stdio: "ignore"
  });
  t.after(() => launcher.kill("SIGKILL"));
  const ended = await new Promise((resolve, reject) => {
    launcher.once("error", reject);
    launcher.once("exit", (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual(ended, { code: 0, signal: null });
  return { ...JSON.parse(await readFile(seen, "utf8")), config, root };
}

test("the development launcher starts a development server unless its environment already names another", async (t) => {
  const unnamed = await launchAndRecord(t, { env: {}, args: [] });
  assert.equal(unnamed.appEnv, "development");
  assert.equal(unnamed.bypass, null);

  const named = await launchAndRecord(t, { env: { APP_ENV: "test" }, args: [] });
  assert.equal(named.appEnv, "test");
});

test("the development launcher takes the localhost-bypass flag out of Vite's arguments and hands it over as an environment setting", async (t) => {
  const bypassed = await launchAndRecord(t, { env: {}, args: ["--bypass-localhost-check", "--port", "0"] });
  assert.equal(bypassed.bypass, "1");
  assert.ok(!bypassed.argv.includes("--bypass-localhost-check"), `Vite was given ${bypassed.argv.join(" ")}.`);
  assert.deepEqual(bypassed.argv, ["--config", bypassed.config, "--port", "0", bypassed.root]);

  const plain = await launchAndRecord(t, { env: {}, args: ["--port", "0"] });
  assert.equal(plain.bypass, null);
});
