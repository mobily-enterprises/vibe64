import { readFile, rm } from "node:fs/promises";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";

/**
 * Keep filename discovery out of the typing loop. Root-tree refreshes and editor
 * creates invalidate immediately; the age limit also picks up external writers.
 * An index without a snapshot file keeps its names only in memory.
 */
function keepNamesInMemory() {
  return "";
}

/**
 * @param {object} dependencies
 * @param {typeof import("./sourceFiles.js").sourceEditorFilePaths} dependencies.load
 * @param {(context: object) => string} [dependencies.snapshotPath]
 * @param {() => number} [dependencies.now]
 */
function createSourceEditorFileIndex({
  load,
  snapshotPath = keepNamesInMemory,
  now = Date.now
}) {
  const entries = new Map();
  const maxAgeMs = 30_000;
  const maxEntries = 8;

  async function read(context) {
    const key = context.sourceRoot;
    let entry = entries.get(key);
    if (entry && (entry.pending || (!entry.invalid && now() - entry.loadedAt < maxAgeMs))) {
      entries.delete(key);
      entries.set(key, entry);
      return entry.pending || entry.value;
    }
    const useSnapshot = !entry;
    entry = { loadedAt: 0, pending: null, value: null };
    entries.delete(key);
    entries.set(key, entry);
    trimEntries(key);
    entry.pending = Promise.resolve().then(async () => {
      const target = snapshotPath(context);
      if (target && useSnapshot) {
        try {
          const saved = JSON.parse(await readFile(target, "utf8"));
          if (now() - saved.loadedAt < maxAgeMs) return saved.value;
        } catch (error) {
          if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
        }
      }
      const value = await load(context);
      if (target && entries.get(key) === entry) {
        if (value.truncated) {
          await rm(target, { force: true });
        } else {
          await writeFileAtomic(target, JSON.stringify({ loadedAt: now(), value }), {
            beforePublish: () => entries.get(key) === entry,
            directoryMode: 0o700,
            durable: false,
            createMode: 0o600
          });
        }
      }
      return value;
    }).then((value) => {
      entry.value = value;
      entry.loadedAt = now();
      // A timeout/partial scan must never become a complete cached index.
      if (value.truncated && entries.get(key) === entry) entries.delete(key);
      return value;
    }).catch((error) => {
      if (entries.get(key) === entry) entries.delete(key);
      throw error;
    }).finally(() => {
      entry.pending = null;
    });
    return entry.pending;
  }

  function invalidate(sourceRoot) {
    entries.delete(sourceRoot);
    entries.set(sourceRoot, { invalid: true, invalidatedAt: now() });
    trimEntries(sourceRoot);
  }

  /**
   * Evicts the least recently used names beyond maxEntries. An invalidation
   * stays until the next read of its source uses it, or until maxAgeMs after
   * it: evicted sooner, it would let that read take a snapshot written before
   * the change, and every such snapshot is older than maxAgeMs by then.
   */
  function trimEntries(currentKey) {
    for (const [key, entry] of entries) {
      if (entries.size <= maxEntries) break;
      if (key !== currentKey && (!entry.invalid || now() - entry.invalidatedAt >= maxAgeMs)) entries.delete(key);
    }
  }

  function clear() {
    entries.clear();
  }

  return Object.freeze({
    read,
    invalidate,
    clear,
    /** How many sources the index keeps names or an invalidation for. */
    get size() {
      return entries.size;
    }
  });
}

export { createSourceEditorFileIndex };
