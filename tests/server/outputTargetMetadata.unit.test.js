import assert from "node:assert/strict";
import test from "node:test";
import {
  clearLaunchMetadataForTerminal,
  OUTPUT_METADATA,
  writeLaunchMetadata
} from "../../packages/vibe64-terminals/src/server/outputTargetMetadata.js";

// A session store whose metadata lives in memory, its mutateSession one lock per session as the real store's is, and
// `onRead` called at each metadata read, so a test can start another writer at that moment.
function memoryStore(values = {}) {
  const metadata = new Map(Object.entries(values));
  let lock = Promise.resolve();
  const store = {
    onRead: () => {},
    async readMetadataValue(_sessionId, name) {
      store.onRead(name);
      return metadata.get(name) ?? null;
    },
    async writeMetadataValue(_sessionId, name, value) {
      metadata.set(name, String(value));
    },
    async deleteMetadataValue(_sessionId, name) {
      metadata.delete(name);
    },
    mutateSession(_sessionId, operation) {
      const run = lock.then(() => operation());
      lock = run.catch(() => {});
      return run;
    }
  };
  return { store, metadata };
}

const launched = (id) => ({
  id,
  metadata: { outputTargetId: "web", outputTargetLabel: "Web", openTarget: { href: `https://preview.example/${id}` } }
});

// An old run's late close lands while its replacement records itself: the replacement's saved target survives it.
test("an old run's close clears nothing a replacement run recorded meanwhile", async () => {
  const { store, metadata } = memoryStore({
    [OUTPUT_METADATA.terminalId]: "terminal-old",
    [OUTPUT_METADATA.id]: "web",
    [OUTPUT_METADATA.href]: "https://preview.example/terminal-old"
  });
  let replacement = null;
  store.onRead = () => {
    // The replacement becomes ready the moment the old run's cleanup first looks at the record.
    replacement ||= writeLaunchMetadata(store, "session-1", launched("terminal-new"));
  };
  await clearLaunchMetadataForTerminal(store, "session-1", "terminal-old");
  await replacement;
  assert.equal(metadata.get(OUTPUT_METADATA.terminalId), "terminal-new", "the replacement's record is kept");
  assert.equal(metadata.get(OUTPUT_METADATA.href), "https://preview.example/terminal-new");
});

test("a run's close clears its own record, and leaves another run's alone", async () => {
  const own = memoryStore({ [OUTPUT_METADATA.terminalId]: "terminal-1", [OUTPUT_METADATA.id]: "web" });
  assert.equal(await clearLaunchMetadataForTerminal(own.store, "session-1", "terminal-1"), true);
  assert.equal(own.metadata.size, 0);

  const other = memoryStore({ [OUTPUT_METADATA.terminalId]: "terminal-2", [OUTPUT_METADATA.id]: "web" });
  assert.equal(await clearLaunchMetadataForTerminal(other.store, "session-1", "terminal-1"), false);
  assert.equal(other.metadata.get(OUTPUT_METADATA.terminalId), "terminal-2");

  // A stopped Preview keeps its saved target for the next Start.
  const stopped = memoryStore({
    [OUTPUT_METADATA.terminalId]: "terminal-1",
    [OUTPUT_METADATA.id]: "web",
    output_target_preview_stopped: "true"
  });
  assert.equal(await clearLaunchMetadataForTerminal(stopped.store, "session-1", "terminal-1"), true);
  assert.equal(stopped.metadata.get(OUTPUT_METADATA.id), "web");
  assert.equal(stopped.metadata.has(OUTPUT_METADATA.terminalId), false);
});
