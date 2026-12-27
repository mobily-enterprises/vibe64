// `vibe64 training prune <system-root> [--remove]`: the installed topic snapshots nothing pins any more, and the scratch
// a crashed install left. A course update or `remove-course` drops only a catalogue entry, so every old topic revision
// stays installed (up to 64 lessons of 32 MiB each), and an install killed midway leaves its stage. Removing a snapshot
// deletes teaching content, so it is the operator's explicit command, never automatic: it lists first, and removes only
// when run again with --remove (data pass, 27 Dec 2026).
import { lstat, mkdir, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { tryAcquireExclusiveFileLock } from "@jskit-ai/kernel/server/support";
import { privateStatePath } from "@local/vibe64-core/server/privateStores";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

const DAY_MS = 86_400_000;
/**
 * A snapshot installed within this long is kept whatever pins it: an install enables its course, and a host's trial
 * reserves its attempt, only after the snapshot is in place. Scratch this young may be an install still running.
 */
const GRACE_MS = DAY_MS;
const COMMIT = /^[a-f0-9]{40}$/u;
const TOPIC_ID = /^[a-z][a-z0-9-]{0,63}$/u;
const STAGE = /^\.install-[a-f0-9-]{36}$/u;
const SOURCE_SCRATCH = /^(catalogue|topic)-[a-f0-9-]{36}$/u;
/** The learner records that pin lessons, wherever a learner store keeps them below the editor's private state. */
const LEARNER_RECORDS = new Set(["progress.json", "active-lesson.json"]);
const RECORD_MAX_BYTES = 1024 * 1024;
const SEARCH_DEPTH = 8;

function pinKey(topicId, commit) {
  return `${topicId}/${commit}`;
}

/** Every `{topicId, commit}` a record names, at any depth: a catalogue entry's lock topics, an attempt's pin. */
function collectPins(value, pins) {
  if (Array.isArray(value)) {
    for (const item of value) collectPins(item, pins);
  } else if (value && typeof value === "object") {
    if (typeof value.topicId === "string" && typeof value.commit === "string" && COMMIT.test(value.commit)) {
      pins.add(pinKey(value.topicId, value.commit));
    }
    for (const item of Object.values(value)) collectPins(item, pins);
  }
}

/**
 * The pins of every record below `root` that `wanted` names, never following a link. A record that can't be read
 * is returned in `unreadable`: what it pins is unknown, so nothing is removed.
 * @param {string} root
 * @param {(name: string, relative: string) => boolean} wanted
 * @param {(relative: string) => boolean} [skipped] folders not searched
 */
async function pinsBelow(root, wanted, pins, unreadable, skipped = () => false) {
  async function visit(relative, depth) {
    const entries = await readdir(path.join(root, relative), { withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      const child = relative ? path.join(relative, entry.name) : entry.name;
      if (entry.isDirectory()) {
        if (depth < SEARCH_DEPTH && !skipped(child)) await visit(child, depth + 1);
      } else if (entry.isFile() && wanted(entry.name, child)) {
        const file = path.join(root, child);
        try {
          if ((await lstat(file)).size > RECORD_MAX_BYTES) throw new Error("it is larger than 1 MiB");
          collectPins(JSON.parse(await readFile(file, "utf8")), pins);
        } catch (error) {
          unreadable.push({ path: file, error: error.message });
        }
      }
    }
  }
  await visit("", 0);
}

/** Whether a folder was made or last changed within GRACE_MS of `now`: a snapshot's is when its pin was written. */
function recent(stats, now) {
  return now - stats.mtimeMs < GRACE_MS;
}

/**
 * What the prune finds, and, with `remove`, removes: each installed snapshot that no catalogue entry and no learner
 * record pins and that was installed more than a day ago, its install lock, and the install stages and source scratch
 * older than a day. The pins are read from the catalogue (training/catalogue.json), from learner records of the layout
 * before they moved (below training/), and from every learner store's progress.json and active-lesson.json below the
 * editor's private state. A record that can't be read removes nothing.
 * @param {{ systemRoot: string, remove?: boolean, now?: number }} options
 */
async function pruneTrainingStorage({ systemRoot, remove = false, now = Date.now() }) {
  if (typeof systemRoot !== "string" || !path.isAbsolute(systemRoot) || path.resolve(systemRoot) !== systemRoot) {
    throw new Error("Training prune needs the normalized absolute system root.");
  }
  const trainingRoot = path.join(systemRoot, "training");
  const contentRoot = path.join(trainingRoot, "content");
  const locksRoot = path.join(trainingRoot, ".install-locks");
  const pins = new Set();
  const unreadable = [];
  const trainingRecord = (name, relative) => relative === "catalogue.json" || LEARNER_RECORDS.has(name);
  const notSearched = relative => relative === "content" || relative === ".install-locks" || STAGE.test(relative);
  await pinsBelow(trainingRoot, trainingRecord, pins, unreadable, notSearched);
  await pinsBelow(privateStatePath(systemRoot), name => LEARNER_RECORDS.has(name), pins, unreadable);

  const snapshots = [];
  let kept = 0;
  for (const topic of await readdir(contentRoot, { withFileTypes: true }).catch(() => [])) {
    if (!topic.isDirectory() || !TOPIC_ID.test(topic.name)) continue;
    for (const revision of await readdir(path.join(contentRoot, topic.name), { withFileTypes: true })) {
      if (!revision.isDirectory() || !COMMIT.test(revision.name)) continue;
      const folder = path.join(contentRoot, topic.name, revision.name);
      if (pins.has(pinKey(topic.name, revision.name)) || recent(await lstat(folder), now)) {
        kept += 1;
        continue;
      }
      const lock = path.join(locksRoot, `${topic.name}-${revision.name}.lock`);
      snapshots.push({ topicId: topic.name, commit: revision.name, path: folder, lock });
    }
  }
  const scratch = [];
  const oldScratch = async (root, pattern) => {
    for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && pattern.test(entry.name) && !recent(await lstat(path.join(root, entry.name)), now)) {
        scratch.push(path.join(root, entry.name));
      }
    }
  };
  await oldScratch(trainingRoot, STAGE);
  await oldScratch(path.join(systemRoot, "training-sources"), SOURCE_SCRATCH);

  const listed = {
    snapshots: snapshots.map(({ topicId, commit, path: folder }) => ({ topicId, commit, path: folder })),
    scratch,
    kept,
    unreadable
  };
  if (!remove) return { removed: false, ...listed };
  if (unreadable.length) {
    throw new Error(`Nothing was removed: ${unreadable.length} learner or catalogue record(s) could not be read, so what they pin ` +
      `is unknown (${unreadable.map(entry => entry.path).join(", ")}). Fix or move them, then run the prune again.`);
  }
  const busy = [];
  if (snapshots.length) await mkdir(locksRoot, { recursive: true, mode: 0o700 });
  for (const snapshot of snapshots) {
    // An installer holds this lock while it installs or verifies the revision: a busy one is left for another prune.
    const release = await tryAcquireExclusiveFileLock(snapshot.lock);
    if (!release) {
      busy.push(snapshot.path);
      continue;
    }
    try {
      await removeTree(snapshot.path);
      await rm(snapshot.lock, { force: true });
    } finally {
      await release();
    }
  }
  for (const folder of scratch) await removeTree(folder);
  return { removed: true, ...listed, busy };
}

export { pruneTrainingStorage };
