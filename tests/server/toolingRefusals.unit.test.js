import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const publicRoot = fileURLToPath(new URL("../..", import.meta.url));

// A command of this checkout, outside any test runner, session or check, with `env` added.
function outside(args, env = {}) {
  const dropped = new Set(["NODE_TEST_CONTEXT", "VIBE64_SESSION_RENAME_CONTROL", "VIBE64_CHECK_ID", "APP_ENV",
    "VITE_DEV_PORT", "VIBE64_DEVELOPMENT_LOCAL_PACKAGES"]);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !dropped.has(name)));
  return spawnSync(process.execPath, args, { cwd: publicRoot, encoding: "utf8", env: { ...clean, ...env }, timeout: 60_000 });
}

test("npm test with a file that does not exist names the path and where it looked, not a raw ENOENT", () => {
  const result = outside(["tooling/run-targeted-tests.mjs", "tests/server/typoMissing.unit.test.js"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Targeted test path is not a file: tests\/server\/typoMissing\.unit\.test\.js \(looked from /u);
  assert.match(result.stderr, /Name one test file, for example tests\/server\/example\.unit\.test\.js/u);
  assert.doesNotMatch(result.stderr, /ENOENT/u);
  assert.doesNotMatch(result.stderr, /^\s+at /mu, "no stack");
});

test("the new-project proof stops at once, saying how it ended, when the created application exits", async t => {
  const proof = await import("../../tooling/verify-new-project-foundation.mjs");
  assert.equal(typeof proof.waitForHealth, "function");
  const child = spawn(process.execPath, ["-e", "process.exit(3)"], { stdio: "ignore" });
  t.after(() => child.kill());
  await once(child, "exit");
  const started = Date.now();
  await assert.rejects(proof.waitForHealth("http://127.0.0.1:1/api/health", child, 20_000),
    /The created application exited \(code=3, signal=none\) before it became healthy/u);
  assert.ok(Date.now() - started < 5_000, "no waiting for the whole start timeout");
});

test("the new-project proof still reports an application that runs but never answers", async t => {
  const proof = await import("../../tooling/verify-new-project-foundation.mjs");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => child.kill());
  await assert.rejects(proof.waitForHealth("http://127.0.0.1:1/api/health", child, 300),
    /The created application did not become healthy: /u);
});

function viteConfigPort(env) {
  const url = pathToFileURL(`${publicRoot}vite.config.mjs`).href;
  return outside(["--input-type=module", "-e", `const config = (await import(${JSON.stringify(url)})).default; console.log("PORT=" + config.server.port);`], env);
}

test("vite.config refuses a VITE_DEV_PORT that is not a port, naming the variable and the value", () => {
  for (const value of ["abc", "0", "70000", "51x3"]) {
    const result = viteConfigPort({ VITE_DEV_PORT: value });
    assert.notEqual(result.status, 0, value);
    assert.match(result.stderr, new RegExp(`VITE_DEV_PORT must be a port number from 1 to 65535, but it is "${value}"`, "u"), value);
  }
});

test("vite.config uses a valid VITE_DEV_PORT and 5173 when it is unset or blank", () => {
  assert.match(viteConfigPort({ VITE_DEV_PORT: "5199" }).stdout, /PORT=5199/u);
  assert.match(viteConfigPort({ VITE_DEV_PORT: "  " }).stdout, /PORT=5173/u);
  assert.match(viteConfigPort({}).stdout, /PORT=5173/u);
});

test("vite.config names VIBE64_DEVELOPMENT_LOCAL_PACKAGES when it is not a JSON list of names", () => {
  for (const value of ["{oops", "{\"a\":1}", "[1,2]"]) {
    const result = viteConfigPort({ VIBE64_DEVELOPMENT_LOCAL_PACKAGES: value });
    assert.notEqual(result.status, 0, value);
    assert.match(result.stderr, /VIBE64_DEVELOPMENT_LOCAL_PACKAGES must be a JSON list of package names/u, value);
    assert.doesNotMatch(result.stderr, /is not valid JSON/u, value);
  }
  assert.match(viteConfigPort({ VIBE64_DEVELOPMENT_LOCAL_PACKAGES: "[\"@local/vibe64-core\"]" }).stdout, /PORT=5173/u);
});
