import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  const ended = await new Promise((resolve, reject) => {
    launcher.once("error", reject);
    launcher.once("exit", (code, signal) => resolve({ code, signal }));
  });

  assert.deepEqual(ended, { code: null, signal: "SIGINT" });
});
