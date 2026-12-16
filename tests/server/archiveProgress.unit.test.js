import assert from "node:assert/strict";
import { appendFile, chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { archiveBytes, archiveLimitMs, runWhileGrowing } from "@local/vibe64-execution/server/archiveProgress";

// An archive is stopped only when it hangs (15 Dec 2026: a 9.6 GB project's deletion was cut off after a fixed two
// minutes of tar on every try). The clock is the test's: nothing here sleeps.

/** Timers the test drives: `tick(ms)` moves the clock and runs the watcher once. */
function fakeTimers() {
  let now = 0;
  let watcher = null;
  return {
    timers: {
      now: () => now,
      setInterval: (callback) => { watcher = callback; return 1; },
      clearInterval: () => { watcher = null; }
    },
    async tick(ms) {
      now += ms;
      await watcher?.();
    },
    watching: () => watcher !== null
  };
}

async function scratch(t) {
  const root = await mkdtemp(path.join(process.env.TMPDIR || tmpdir(), "archive-progress-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("a pack that keeps growing runs past the old two minutes and answers what its command answered", async (t) => {
  const root = await scratch(t);
  const archive = path.join(root, "out.tar.gz");
  const clock = fakeTimers();
  let finish;
  let signal;
  const running = runWhileGrowing((given) => {
    signal = given;
    return new Promise((resolve) => { finish = resolve; });
  }, { watch: archive, timers: clock.timers });
  for (let minute = 0; minute < 36; minute += 1) {
    await appendFile(archive, "x");
    await clock.tick(5_000);
  }
  finish({ ok: true, code: 0 });
  assert.deepEqual(await running, { ok: true, code: 0 });
  assert.equal(signal.aborted, false);
  assert.equal(clock.watching(), false, "the watcher is cleared");
});

test("a pack whose archive stops growing is stopped after five minutes and reported", async (t) => {
  const root = await scratch(t);
  const archive = path.join(root, "out.tar.gz");
  await writeFile(archive, "started");
  const clock = fakeTimers();
  let signal;
  const running = runWhileGrowing((given) => {
    signal = given;
    return new Promise((resolve) => given.addEventListener("abort", () => resolve({ ok: false, code: null })));
  }, { watch: archive, timers: clock.timers });
  await clock.tick(5_000); // it grew: 5 s
  for (let at = 10_000; at < 305_000; at += 5_000) {
    await clock.tick(5_000);
    assert.equal(signal.aborted, false, `still running at ${at} ms`);
  }
  await clock.tick(5_000); // five minutes without growth
  assert.equal(signal.aborted, true);
  await assert.rejects(running, (error) => error.code === "vibe64_archive_stalled" && /stopped growing for 5 minutes/u.test(error.message) &&
    error.result?.ok === false);
  assert.equal(clock.watching(), false);
});

test("the bytes to pack leave out excluded paths and never follow symbolic links", async (t) => {
  const root = await scratch(t);
  await mkdir(path.join(root, "sessions/a/b/source/node_modules/x"), { recursive: true });
  await writeFile(path.join(root, "sessions/a/b/source/node_modules/x/big"), "y".repeat(1000));
  await writeFile(path.join(root, "sessions/a/b/source/kept"), "z".repeat(10));
  await writeFile(path.join(root, "top"), "t".repeat(5));
  const outside = await scratch(t);
  await writeFile(path.join(outside, "huge"), "h".repeat(5000));
  await symlink(path.join(outside, "huge"), path.join(root, "link"));
  const { size: linkSize } = await lstat(path.join(root, "link"));
  assert.equal(await archiveBytes(root, { exclude: ["sessions/*/*/source/node_modules"] }), 15 + linkSize);
});

test("what is gone or can't be read when measured counts nothing, and tar refuses it in its own words", async (t) => {
  const root = await scratch(t);
  assert.equal(await archiveBytes(path.join(root, "gone")), 0);
  await writeFile(path.join(root, "kept"), "k".repeat(7));
  await mkdir(path.join(root, "locked"));
  await writeFile(path.join(root, "locked", "inside"), "i".repeat(100));
  await chmod(path.join(root, "locked"), 0o000);
  try {
    // root reads every folder; anyone else measures only what it can read.
    assert.equal(await archiveBytes(root), process.getuid?.() === 0 ? 107 : 7);
  } finally {
    await chmod(path.join(root, "locked"), 0o700);
  }
});

test("the overall bound is ten minutes plus a second per MiB: hours for a 9.6 GB project", () => {
  assert.equal(archiveLimitMs(0), 600_000);
  assert.equal(archiveLimitMs(1024 * 1024), 601_000);
  assert.ok(archiveLimitMs(9.6 * 1024 ** 3) > 2 * 60 * 60_000);
});
