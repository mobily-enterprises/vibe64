import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import path from "node:path";
import { test } from "node:test";

import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

import {
  createSourceEditorFileObserver
} from "../../packages/vibe64-source-editor/src/server/sourceChangeObserver.js";

// The observer's debounce timer is the only timer these tests use, and they run it on mock time: a flush is a tick of
// the debounce, so a change is delivered exactly when the test says the debounce has passed, never by timer ordering.
const DEBOUNCE_MS = 25;

function enableMockDebounce(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return () => t.mock.timers.tick(DEBOUNCE_MS);
}

function fakeWatcherFactory(records) {
  return (directoryPath, options, listener) => {
    const watcher = new EventEmitter();
    watcher.closed = false;
    watcher.close = () => {
      watcher.closed = true;
    };
    records.push({
      directoryPath,
      listener,
      options,
      watcher
    });
    return watcher;
  };
}

test("source file observer watches only selected files' immediate directories", async (t) => {
  const flush = enableMockDebounce(t);
  const watchers = [];
  const observer = createSourceEditorFileObserver({
    logger: silentLogger,
    createWatcher: fakeWatcherFactory(watchers),
    debounceMs: DEBOUNCE_MS
  });
  const sourceRoot = path.resolve("/workspace/session/source");
  const appEvents = [];
  const testEvents = [];

  const unsubscribeApp = observer.subscribe({
    relativePath: "src/app.js",
    sourceRoot
  }, (event) => appEvents.push(event));
  const unsubscribeTest = observer.subscribe({
    relativePath: "src/app.test.js",
    sourceRoot
  }, (event) => testEvents.push(event));
  await Promise.resolve();

  assert.equal(watchers.length, 1);
  assert.equal(watchers[0].directoryPath, path.join(sourceRoot, "src"));
  assert.deepEqual(watchers[0].options, {
    persistent: false
  });
  assert.equal("recursive" in watchers[0].options, false);
  assert.equal(appEvents[0].kind, "ready");
  assert.equal(testEvents[0].kind, "ready");

  watchers[0].listener("change", "unrelated.js");
  flush();
  assert.equal(appEvents.length, 1);
  assert.equal(testEvents.length, 1);

  // A change is delivered only once the debounce has passed, and then only to the file that changed.
  watchers[0].listener("rename", "app.js");
  t.mock.timers.tick(DEBOUNCE_MS - 1);
  assert.equal(appEvents.length, 1);
  t.mock.timers.tick(1);
  assert.equal(appEvents.length, 2);
  assert.equal(appEvents[1].kind, "change");
  assert.equal(testEvents.length, 1);

  unsubscribeApp();
  assert.equal(watchers[0].watcher.closed, false);
  unsubscribeTest();
  assert.equal(watchers[0].watcher.closed, true);
});

test("source file observer treats a change without a filename as a change to every observed file", async (t) => {
  const flush = enableMockDebounce(t);
  const watchers = [];
  const observer = createSourceEditorFileObserver({
    logger: silentLogger,
    createWatcher: fakeWatcherFactory(watchers),
    debounceMs: DEBOUNCE_MS
  });
  const sourceRoot = path.resolve("/workspace/session/source");
  const appEvents = [];
  const testEvents = [];
  observer.subscribe({
    relativePath: "src/app.js",
    sourceRoot
  }, (event) => appEvents.push(event));
  observer.subscribe({
    relativePath: "src/app.test.js",
    sourceRoot
  }, (event) => testEvents.push(event));
  await Promise.resolve();

  watchers[0].listener("rename", null);
  flush();

  assert.deepEqual(appEvents.map((event) => event.kind), ["ready", "change"]);
  assert.deepEqual(testEvents.map((event) => event.kind), ["ready", "change"]);
  observer.close();
});

test("source file observer reports a failed watch to every file and replaces it once all leave", async (t) => {
  const flush = enableMockDebounce(t);
  const watchers = [];
  const warnings = [];
  const observer = createSourceEditorFileObserver({
    createWatcher: fakeWatcherFactory(watchers),
    debounceMs: DEBOUNCE_MS,
    logger: {
      warn: (details, message) => warnings.push({ details, message })
    }
  });
  const sourceRoot = path.resolve("/workspace/session/source");
  const appEvents = [];
  const testEvents = [];
  const unsubscribeApp = observer.subscribe({
    relativePath: "src/app.js",
    sourceRoot
  }, (event) => appEvents.push(event));
  const unsubscribeTest = observer.subscribe({
    relativePath: "src/app.test.js",
    sourceRoot
  }, (event) => testEvents.push(event));
  await Promise.resolve();

  const failure = new Error(`EACCES: permission denied, watch '${path.join(sourceRoot, "src")}'`);
  watchers[0].watcher.emit("error", failure);

  // The person reads the editor's words; the host's path stays in the log.
  assert.deepEqual(appEvents.at(-1), { error: "Source file watcher failed.", kind: "error" });
  assert.deepEqual(testEvents.at(-1), { error: "Source file watcher failed.", kind: "error" });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].details.error, failure);
  assert.equal(warnings[0].details.directoryPath, path.join(sourceRoot, "src"));

  unsubscribeApp();
  unsubscribeTest();
  assert.equal(watchers[0].watcher.closed, true);

  const laterEvents = [];
  observer.subscribe({
    relativePath: "src/app.js",
    sourceRoot
  }, (event) => laterEvents.push(event));
  await Promise.resolve();
  assert.equal(watchers.length, 2);
  watchers[1].listener("change", "app.js");
  flush();
  assert.deepEqual(laterEvents.map((event) => event.kind), ["ready", "change"]);
  observer.close();
});

test("source file observer rejects paths outside the source root", () => {
  const observer = createSourceEditorFileObserver({
    logger: silentLogger,
    createWatcher: fakeWatcherFactory([])
  });
  const sourceRoot = path.resolve("/workspace/session/source");

  assert.throws(() => observer.subscribe({
    relativePath: "../other/file.js",
    sourceRoot
  }, () => {}), /inside sourceRoot/u);
});

test("source file observer closes active watches during service shutdown", async () => {
  const watchers = [];
  const events = [];
  const observer = createSourceEditorFileObserver({
    logger: silentLogger,
    createWatcher: fakeWatcherFactory(watchers)
  });
  observer.subscribe({
    relativePath: "docs/missing.md",
    sourceRoot: path.resolve("/workspace/session/source")
  }, (event) => events.push(event));
  await Promise.resolve();

  observer.close();

  assert.equal(watchers[0].watcher.closed, true);
  assert.equal(events.at(-1).kind, "closed");
});
