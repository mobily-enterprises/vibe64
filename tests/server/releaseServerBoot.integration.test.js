import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { verifyServerBundleStarts } from "../../tooling/release/verify-runtime.mjs";

const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));

// 23 Dec 2026: the release's minified server bundle threw as it began listening ("The HTTP server has 'upgrade'
// listeners of the application's own, but no upgradePaths") and its editor never started, while the source ran.
// Its start wait (25 s), after the build (about 4 s) and with the upgrade's answer (10 s at most), fits inside the
// test's 45 s, so a server that never listens fails with its output; the test's signal stops it if the test ends first.
test("the editor's server bundle, built as a release builds it, starts, answers and refuses an upgrade nobody serves",
  { timeout: 45_000 }, async (t) => {
    await verifyServerBundleStarts(sourceRoot, { startTimeoutMs: 25_000, signal: t.signal });
  });

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
};

/**
 * A server bundle that starts and never listens, built by no build: its process tells the test its pid once it is
 * running, after it printed what it was doing.
 */
async function neverListening(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-bundle-never-listens-"));
  const told = net.createServer();
  const started = new Promise((resolve) => told.once("connection", (socket) => {
    let text = "";
    socket.on("data", (chunk) => { text += chunk; });
    socket.once("end", () => resolve(Number(text)));
  }));
  await new Promise((resolve) => told.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => told.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const outputPath = path.join(root, "never-listens.mjs");
  await writeFile(outputPath, [
    "import net from \"node:net\";",
    "export async function createServer() {",
    "  console.log(\"booting, never listening\");",
    "  net.connect(Number(process.env.NEVER_LISTENS_TELL_PORT), \"127.0.0.1\").end(String(process.pid));",
    "  setInterval(() => {}, 1000);",
    "  return new Promise(() => {});",
    "}",
    ""
  ].join("\n"));
  return {
    appRoot: root,
    started,
    options: { env: { ...process.env, NEVER_LISTENS_TELL_PORT: String(told.address().port) }, build: async () => ({ outputPath }) }
  };
}

/**
 * The check's end (its error, or null) and how long it took, and the server's pid once it runs (0 when the check ended
 * first).
 */
async function check(fake, options) {
  const begun = Date.now();
  const ended = verifyServerBundleStarts(fake.appRoot, { ...fake.options, ...options })
    .then(() => null, (error) => error)
    .then((error) => ({ error, tookMs: Date.now() - begun }));
  const pid = await Promise.race([fake.started, ended.then(() => 0)]);
  return { ended, pid };
}

// Each of these has a limit of its own, well under the check's 60 s default start wait, so a check that waits that
// long instead fails here by name.
// Measured on a test machine: 3.0 s, 0.06 s and 0.01 s, so each runs under JSKIT's 10 s test limit.
test("a server bundle that never listens fails with its output within its start wait, and its process is gone",
  async (t) => {
    const fake = await neverListening(t);
    const { ended, pid } = await check(fake, { startTimeoutMs: 3000 });
    const { error, tookMs } = await ended;
    assert.ok(pid > 0, `the server never ran: ${error?.stack}`);
    assert.match(String(error), /^Error: The server bundle did not start within 3000 ms: booting, never listening/u);
    // Its start wait and the server's stop (5 s at most), with room for a loaded machine's process start.
    assert.ok(tookMs >= 3000 && tookMs < 15_000, `the check ended after ${tookMs} ms`);
    assert.equal(alive(pid), false, "the server's process was stopped before the check returned");
  });

test("a check stopped while its server starts stops the server before it returns", async (t) => {
  const fake = await neverListening(t);
  const stop = new AbortController();
  const { ended, pid } = await check(fake, { startTimeoutMs: 60_000, signal: stop.signal });
  stop.abort(new Error("the test ended"));
  const { error } = await ended;
  assert.ok(pid > 0, `the server never ran: ${error?.stack}`);
  assert.match(String(error), /^Error: The server bundle check was stopped before the server started: booting, never listening/u);
  assert.equal(alive(pid), false, "the server's process was stopped before the check returned");
});

// A spawn that fails emits 'error' on the child: with no listener it ended the whole test process and left the check's
// temporary root behind (the catch-up review, 23 Dec 2026). The build stand-in removes the folder the server would run
// in, so its spawn fails with ENOENT; the check's own temporary folders go to a folder this test owns.
test("a server bundle whose process can't start fails the check by name, and its temporary root is removed",
  async (t) => {
    const fake = await neverListening(t);
    const temporary = await mkdtemp(path.join(os.tmpdir(), "vibe64-bundle-spawn-fails-"));
    const tmpdir = process.env.TMPDIR;
    process.env.TMPDIR = temporary;
    t.after(async () => {
      if (tmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmpdir;
      await rm(temporary, { recursive: true, force: true });
    });
    const { outputPath } = await fake.options.build();
    const build = async ({ appRoot }) => {
      await rm(appRoot, { recursive: true, force: true });
      return { outputPath };
    };
    const error = await verifyServerBundleStarts(fake.appRoot, { ...fake.options, build, startTimeoutMs: 10_000 })
      .then(() => null, (failure) => failure);
    assert.match(String(error), /^Error: The server bundle could not start: spawn .*ENOENT/u);
    assert.deepEqual(await readdir(temporary), [], "the check removed its temporary root");
  });
