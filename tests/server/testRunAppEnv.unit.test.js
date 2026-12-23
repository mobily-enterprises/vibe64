import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Every test process runs as APP_ENV=test, as `jskit test` runs it, whatever the shell says: JSKIT starts no server
// without APP_ENV. A Vibe64 session's shell carries APP_ENV=development, which hid every place that gave none: CI sets
// none, and on 23 Dec 2026 a Verify run failed every browser shard and a server shard with "APP_ENV is not set".
// The server runners' own are proved in testCommand.unit.test.js; these are the client's, the browser's, and the
// runtimes tests build themselves.

const root = fileURLToPath(new URL("../..", import.meta.url));
let loads = 0;

// Runs `read` with the process's APP_ENV as `appEnv` (undefined: none), then puts the process's own back.
async function withShellAppEnv(appEnv, read) {
  const own = process.env.APP_ENV;
  if (appEnv === undefined) delete process.env.APP_ENV;
  else process.env.APP_ENV = appEnv;
  try {
    return await read();
  } finally {
    if (own === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = own;
  }
}

// Playwright's runner loads its config before it starts the workers, which inherit its environment, and each worker
// loads it again: the config sets the APP_ENV both run with.
test("the browser tests' processes run as APP_ENV=test, and none where APP_ENV is staging or production", async () => {
  const configApplied = async () => {
    await import(`../../playwright.config.mjs?load=${loads += 1}`);
    return process.env.APP_ENV;
  };
  for (const shell of [undefined, "", "development", "test"]) {
    assert.equal(await withShellAppEnv(shell, configApplied), "test", `a shell whose APP_ENV is ${JSON.stringify(shell)}`);
  }
  for (const shell of ["staging", "production"]) {
    await assert.rejects(withShellAppEnv(shell, configApplied),
      new RegExp(`^Error: Vibe64's tests run with APP_ENV=test, and APP_ENV is ${shell} here`, "u"));
  }
});

// Vitest gives its test processes the config's test.env; vite.config.mjs also builds the release, so only the tests'
// own environment names APP_ENV.
test("the client tests run as APP_ENV=test", async () => {
  const { default: config } = await import("../../vite.config.mjs");
  assert.equal(config.test?.env?.APP_ENV, "test");
});

// A test that builds its own JSKIT runtime with the realtime provider gives it the environment it reads: realtime
// 0.2.122 reads its security headers' environment from runtime.env, so a runtime built with an empty one refuses to
// start (appEnvironment), whatever the test process's APP_ENV is.
test("every runtime a test builds with JSKIT's realtime provider gives it APP_ENV=test", async () => {
  const files = (await readdir(path.join(root, "tests"), { recursive: true }))
    .filter((file) => /\.(?:c|m)?[jt]s$/u.test(file) && !file.split(path.sep).includes("node_modules"));
  const missing = [];
  for (const file of files) {
    const source = await readFile(path.join(root, "tests", file), "utf8");
    if (!source.includes("RealtimeProvider")) continue;
    for (const entry of source.matchAll(/"runtime\.env":\s*(\{[^}]*\}|[^,}\n]+)/gu)) {
      if (!/^\{[^}]*\bAPP_ENV: "test"/u.test(entry[1])) missing.push(`tests/${file.split(path.sep).join("/")}: ${entry[0]}`);
    }
  }
  assert.deepEqual(missing, [], "give each such runtime \"runtime.env\": { APP_ENV: \"test\" }");
});
