import { chmod, mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { publishError } from "../errors.js";
import { DEFAULT_WORK_FACTOR, ageDecrypt, ageEncrypt } from "./age.js";

const KEYS_CONTRACT = "vibe64.publishing-keys.v1";
const INDEX_CONTRACT = "vibe64.publishing-keys-index.v1";
const ENTRY_ID = /^[a-z0-9][a-z0-9:._-]{0,127}$/u;
const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const MAX_WINDOW_MS = 8 * 60 * 60 * 1000;

function publicFacts(meta) {
  const facts = {};
  for (const [name, value] of Object.entries(meta || {})) {
    if (!/^[a-z][A-Za-z0-9]*$/u.test(name)) continue;
    if (typeof value === "string" && value.length <= 512) facts[name] = value;
    else if (typeof value === "boolean" || Number.isFinite(value)) facts[name] = value;
  }
  return facts;
}

/**
 * One writer at a time inside this process.
 */
function serialized() {
  let tail = Promise.resolve();
  return (operation) => {
    const run = tail.then(operation, operation);
    tail = run.catch(() => {}); // The queue goes on; run's failure reaches its caller.
    return run;
  };
}

/**
 * Publishing keys locked with the person's passphrase: tokens, sign-ins and
 * signing keys in one age file (`<folder>/keys.age`, mode 0600, in a 0700
 * folder its caller chooses). A plain index beside it lists what is stored
 * (ids, kinds, labels, public facts), never a secret value.
 *
 * The person unlocks the keys in Vibe64's own interface, for one release or a
 * short window. While unlocked, the decrypted values live only in this process's
 * memory and are never written decrypted to disk; locking (or the window
 * ending) zeroes them. Any program running as the same user can read memory and
 * files of that user, which the Packages page says plainly.
 * @param {object} options
 * @param {string} options.directory the private folder that holds the key file
 * @param {() => number} [options.now]
 * @param {number} [options.workFactor]
 * @param {number} [options.defaultWindowMs]
 */
function createAgeStore({
  directory,
  now = () => Date.now(),
  workFactor = DEFAULT_WORK_FACTOR,
  defaultWindowMs = DEFAULT_WINDOW_MS
}) {
  if (!path.isAbsolute(directory || "")) throw new TypeError("The publishing key store needs an absolute folder.");
  const file = path.join(directory, "keys.age");
  const indexFile = path.join(directory, "keys-index.json");
  const exclusive = serialized();
  let unlocked = null; // { entries: Map<id, Buffer>, passphrase: Buffer, until: number }

  function zero() {
    if (!unlocked) return;
    for (const value of unlocked.entries.values()) value.fill(0);
    unlocked.passphrase.fill(0);
    unlocked = null;
  }

  function current() {
    if (unlocked && now() >= unlocked.until) zero();
    return unlocked;
  }

  function requireUnlocked() {
    const state = current();
    if (!state) throw publishError("vibe64_publishing_keys_locked", "Unlock your publishing keys first.");
    return state;
  }

  async function exists() {
    return Boolean(await stat(file).catch(() => null));
  }

  async function readIndex() {
    let value;
    try {
      value = JSON.parse(await readFile(indexFile, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return { contract: INDEX_CONTRACT, entries: [], recoveryKit: null };
      if (error instanceof SyntaxError) {
        throw publishError("vibe64_publishing_key_index_unreadable", "The publishing key index is not valid JSON.");
      }
      throw error;
    }
    if (value?.contract !== INDEX_CONTRACT) {
      throw publishError("vibe64_publishing_key_index_unsupported", "The publishing key index is not in a format this Vibe64 reads.");
    }
    return value;
  }

  async function writeIndex(index) {
    await writePrivate(indexFile, `${JSON.stringify({ ...index, contract: INDEX_CONTRACT }, null, 2)}\n`);
  }

  async function seal(state) {
    const entries = Object.fromEntries([...state.entries].map(([id, value]) => [id, value.toString("base64")]));
    const plaintext = Buffer.from(JSON.stringify({ contract: KEYS_CONTRACT, entries }), "utf8");
    try {
      const sealed = await ageEncrypt(plaintext, state.passphrase, { workFactor });
      await writePrivate(file, sealed);
    } finally {
      plaintext.fill(0);
    }
  }

  /**
   * Core's atomic file writer, so neither a crash nor a power cut leaves half
   * a file behind.
   */
  async function writePrivate(target, bytes) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    await writeFileAtomic(target, bytes, { fileMode: 0o600 });
  }

  async function open(passphrase) {
    const decrypted = await ageDecrypt(await readFile(file), passphrase);
    try {
      const value = JSON.parse(decrypted.toString("utf8"));
      if (value?.contract !== KEYS_CONTRACT) {
        throw publishError("vibe64_publishing_keys_unsupported", "These publishing keys are not in a format this Vibe64 reads.");
      }
      return new Map(Object.entries(value.entries).map(([id, encoded]) => [id, Buffer.from(encoded, "base64")]));
    } finally {
      decrypted.fill(0);
    }
  }

  function windowOf(windowMs) {
    const value = windowMs === undefined || windowMs === null ? defaultWindowMs : Number(windowMs);
    if (!Number.isInteger(value) || value < 1000 || value > MAX_WINDOW_MS) {
      throw publishError("vibe64_publishing_keys_window_invalid", "Keys unlock for between a second and eight hours.");
    }
    return value;
  }

  async function status() {
    const state = current();
    const index = await readIndex();
    return {
      exists: await exists(),
      unlocked: Boolean(state),
      unlockedUntil: state ? new Date(state.until).toISOString() : null,
      entries: index.entries,
      recoveryKit: index.recoveryKit || null
    };
  }

  function create({ passphrase, windowMs } = {}) {
    return exclusive(async () => {
      if (await exists()) throw publishError("vibe64_publishing_keys_exist", "Your publishing keys already exist. Unlock them instead.");
      zero();
      const state = { entries: new Map(), passphrase: Buffer.from(String(passphrase ?? ""), "utf8"), until: now() + windowOf(windowMs) };
      try {
        await seal(state);
      } catch (error) {
        state.passphrase.fill(0);
        throw error;
      }
      unlocked = state;
      await writeIndex({ entries: [], recoveryKit: null });
      return status();
    });
  }

  function unlock({ passphrase, windowMs } = {}) {
    return exclusive(async () => {
      if (!await exists()) throw publishError("vibe64_publishing_keys_missing", "Create your publishing keys first.");
      const entries = await open(passphrase);
      zero();
      unlocked = { entries, passphrase: Buffer.from(String(passphrase), "utf8"), until: now() + windowOf(windowMs) };
      return status();
    });
  }

  function lock() {
    zero();
    return status();
  }

  function isUnlocked() {
    return Boolean(current());
  }

  /**
   * Internal: the decrypted value of one entry, for one Stage 2 operation.
   * Callers copy it into the stage's private file; never into a response.
   */
  function read(id) {
    const state = requireUnlocked();
    const value = state.entries.get(id);
    if (!value) throw publishError("vibe64_publishing_key_missing", `Your publishing keys hold no ${id}.`);
    return Buffer.from(value);
  }

  function has(id) {
    return Boolean(current()?.entries.has(id));
  }

  /**
   * Stores one entry. `replace: false` keeps an entry already stored under `id` and refuses, decided inside the one
   * writer's turn, so of two requests that both found the name free only the first stores its value.
   */
  function put(id, options = {}) {
    const { value, kind, label, meta = {}, replace = true } = options;
    return exclusive(async () => {
      if (!ENTRY_ID.test(id || "")) throw publishError("vibe64_publishing_key_name_invalid", "That key name is not valid.");
      const state = requireUnlocked();
      if (!replace && state.entries.has(id)) throw publishError("vibe64_publishing_key_exists", `Your publishing keys already hold ${id}.`);
      const bytes = Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(String(value ?? ""), "utf8");
      if (!bytes.length) throw publishError("vibe64_publishing_key_value_empty", "There is nothing to store.");
      const previous = state.entries.get(id);
      state.entries.set(id, bytes);
      try {
        await seal(state);
      } catch (error) {
        if (previous) state.entries.set(id, previous);
        else state.entries.delete(id);
        throw error;
      }
      previous?.fill(0);
      const index = await readIndex();
      const entry = {
        id,
        kind: String(kind || "secret"),
        label: String(label || id).slice(0, 200),
        createdAt: new Date(now()).toISOString(),
        ...publicFacts(meta)
      };
      await writeIndex({
        ...index,
        entries: [...index.entries.filter((existing) => existing.id !== id), entry].sort((left, right) => left.id.localeCompare(right.id))
      });
      return entry;
    });
  }

  function remove(id) {
    return exclusive(async () => {
      const state = requireUnlocked();
      const previous = state.entries.get(id);
      if (!previous) throw publishError("vibe64_publishing_key_missing", `Your publishing keys hold no ${id}.`);
      state.entries.delete(id);
      try {
        await seal(state);
      } catch (error) {
        // The file still holds the key, so memory does too.
        state.entries.set(id, previous);
        throw error;
      }
      previous.fill(0);
      const index = await readIndex();
      await writeIndex({ ...index, entries: index.entries.filter((entry) => entry.id !== id) });
      return { removed: id };
    });
  }

  /**
   * Internal, for the recovery kit: every entry with its index facts.
   */
  function snapshot() {
    const state = requireUnlocked();
    return [...state.entries].map(([id, value]) => ({ id, value: Buffer.from(value) }));
  }

  function recordRecoveryKit(record) {
    return exclusive(async () => {
      const index = await readIndex();
      await writeIndex({ ...index, recoveryKit: record });
      return record;
    });
  }

  return Object.freeze({
    directory,
    file,
    status,
    create,
    unlock,
    lock,
    isUnlocked,
    read,
    has,
    put,
    remove,
    snapshot,
    index: readIndex,
    recordRecoveryKit
  });
}

export { createAgeStore };
