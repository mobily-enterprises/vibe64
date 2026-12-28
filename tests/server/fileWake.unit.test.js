import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createFileWake } from "../../packages/vibe64-execution/src/server/fileWake.js";

// A pause lasts until the awaited file changes, or its whole time when nothing it waits for happens.
const WHOLE_PAUSE_MS = 300;
// Long enough that only a wake explains a pause that ends sooner.
const FALLBACK_MS = 5_000;

async function watchedFolder(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "v64-file-wake-"));
  t.after(() => rm(folder, { force: true, recursive: true }));
  return folder;
}

// Writes `name` into `folder` in one step (written beside the folder, then renamed in), so the watch sees one event and
// none arrives late: a plain writeFile is a create and a write, whose second event may come after a later reset.
async function writeAtOnce(t, folder, name, text) {
  const aside = await watchedFolder(t);
  await writeFile(path.join(aside, name), text);
  await rename(path.join(aside, name), path.join(folder, name));
}

// How long a pause of `ms` lasts while `during` runs.
async function pauseLength(wake, ms, during = async () => undefined) {
  const started = performance.now();
  await Promise.all([wake.pause(ms), during()]);
  return performance.now() - started;
}

test("a change to the awaited file wakes the pause; another file's change does not", async (t) => {
  const folder = await watchedFolder(t);
  const wake = createFileWake(folder, "result.txt");
  t.after(() => wake.close());

  wake.reset();
  const otherFile = await pauseLength(wake, WHOLE_PAUSE_MS, () => writeFile(path.join(folder, "output.log"), "line\n"));
  assert.ok(otherFile >= WHOLE_PAUSE_MS - 20, `another file's change woke the pause after ${otherFile} ms`);

  wake.reset();
  const awaited = await pauseLength(wake, FALLBACK_MS, () => writeFile(path.join(folder, "result.txt"), "0\n"));
  assert.ok(awaited < FALLBACK_MS / 2, `the awaited file's change did not wake the pause (${awaited} ms)`);
});

test("a change before the pause makes it return at once, until the next reset", async (t) => {
  const folder = await watchedFolder(t);
  const wake = createFileWake(folder, "result.txt");
  t.after(() => wake.close());

  wake.reset();
  await writeAtOnce(t, folder, "result.txt", "0\n");
  await pauseLength(wake, FALLBACK_MS);
  assert.ok(await pauseLength(wake, FALLBACK_MS) < FALLBACK_MS / 2, "the change still counts until the next reset");
  wake.reset();
  assert.ok(await pauseLength(wake, WHOLE_PAUSE_MS) >= WHOLE_PAUSE_MS - 20, "a reset forgets the change");
});

test("a signal's abort wakes the pause", async (t) => {
  const folder = await watchedFolder(t);
  const controller = new AbortController();
  const wake = createFileWake(folder, "result.txt", { signal: controller.signal });
  t.after(() => wake.close());

  wake.reset();
  assert.ok(await pauseLength(wake, FALLBACK_MS, async () => controller.abort()) < FALLBACK_MS / 2);
});

test("a folder removed mid-wait, or never made, leaves the fallback to end each pause", async (t) => {
  const folder = await watchedFolder(t);
  const wake = createFileWake(folder, "result.txt");
  t.after(() => wake.close());

  wake.reset();
  const removed = await pauseLength(wake, WHOLE_PAUSE_MS, () => rm(folder, { recursive: true }));
  assert.ok(removed >= WHOLE_PAUSE_MS - 20, `the folder's removal woke the pause after ${removed} ms`);
  wake.reset();
  assert.ok(await pauseLength(wake, WHOLE_PAUSE_MS) >= WHOLE_PAUSE_MS - 20);

  const unmade = createFileWake(path.join(folder, "not-yet"), "result.txt");
  t.after(() => unmade.close());
  unmade.reset();
  assert.ok(await pauseLength(unmade, WHOLE_PAUSE_MS) >= WHOLE_PAUSE_MS - 20);
});

test("close ends the watch and removes the abort listener", async (t) => {
  const folder = await watchedFolder(t);
  const controller = new AbortController();
  const wake = createFileWake(folder, "result.txt", { signal: controller.signal });
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);

  wake.close();
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  wake.reset();
  const afterClose = await pauseLength(wake, WHOLE_PAUSE_MS, async () => {
    await writeFile(path.join(folder, "result.txt"), "0\n");
    controller.abort();
  });
  assert.ok(afterClose >= WHOLE_PAUSE_MS - 20, `a closed wake woke after ${afterClose} ms`);
});
