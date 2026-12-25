import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readlinkSync } from "node:fs";
import fsPromises, { mkdtemp, readdir, realpath, rm, stat, utimes } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";

// Every route reads its session, and each session read read every metadata value from its own file: a session with
// many values cost that many file reads on each of the many reads a page's polls make. An unchanged session's values
// are now read once.

/** The file an open handle reads, by its descriptor (Linux's /proc), or "" where that is not to be had. */
function handlePath(handle) {
  try {
    return readlinkSync(`/proc/self/fd/${handle.fd}`);
  } catch {
    return "";
  }
}

/**
 * The names of the files read below `root` while `operation` runs, in the order they were read: by path
 * (fs/promises' readFile) or through a handle opened on them, as a session's own folder is read (filesBeneath's
 * readFileBeneath, since the 25 Dec 2026 Security pass, 800d6daca).
 */
async function filesReadBelow(root, operation) {
  const roots = [...new Set([root, await realpath(root)])];
  const below = (file) => roots.some((place) => String(file).startsWith(`${place}${path.sep}`));
  const readFile = fsPromises.readFile;
  const probe = await fsPromises.open(new URL(import.meta.url));
  const handlePrototype = Object.getPrototypeOf(probe);
  await probe.close();
  const handleReadFile = handlePrototype.readFile;
  const read = [];
  fsPromises.readFile = function countedReadFile(file, ...rest) {
    if (below(file)) read.push(path.basename(String(file)));
    return readFile.call(this, file, ...rest);
  };
  handlePrototype.readFile = function countedHandleReadFile(...rest) {
    const file = handlePath(this);
    if (below(file)) read.push(path.basename(file));
    return handleReadFile.apply(this, rest);
  };
  syncBuiltinESMExports();
  try {
    await operation();
  } finally {
    fsPromises.readFile = readFile;
    handlePrototype.readFile = handleReadFile;
    syncBuiltinESMExports();
  }
  return read;
}

/** Counts the files read below `root` while `operation` runs. */
async function fileReadsBelow(root, operation) {
  return (await filesReadBelow(root, operation)).length;
}

/** Runs `source`, an ES module, in a Node process of its own, with `args` as its arguments. */
async function inAnotherProcess(source, ...args) {
  await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", source, ...args]);
}

/** Gives every value's file and the folder a time a minute ago, as an open session's are between its changes. */
async function settleValues(metadataRoot) {
  const minuteAgo = new Date(Date.now() - 60_000);
  for (const name of await readdir(metadataRoot)) await utimes(path.join(metadataRoot, name), minuteAgo, minuteAgo);
  await utimes(metadataRoot, minuteAgo, minuteAgo);
}

async function sessionWithValues(t, count) {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-metadata-reads-"));
  t.after(() => rm(systemRoot, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: systemRoot, projectRuntimeRoot: path.join(systemRoot, "projects/one") });
  await store.createSession({ sessionId: "work", runtimeKind: "genesis" });
  for (let index = 0; index < count; index += 1) await store.writeMetadataValue("work", `value_${index}`, `value ${index}`);
  const session = await store.readSession("work");
  const metadataRoot = path.join(session.sessionRoot || "", "metadata");
  return { metadataRoot, store };
}

test("reading an unchanged session again reads none of its metadata files, however many values it has", async (t) => {
  const repeated = {};
  for (const count of [5, 50]) {
    const { metadataRoot, store } = await sessionWithValues(t, count);
    // Values written a while ago, as an open session's are between its changes.
    const minuteAgo = new Date(Date.now() - 60_000);
    await utimes(metadataRoot, minuteAgo, minuteAgo);
    const first = await store.readSession("work");
    assert.equal(first.metadata[`value_${count - 1}`], `value ${count - 1}`);
    repeated[count] = await fileReadsBelow(metadataRoot, async () => {
      for (let read = 0; read < 4; read += 1) {
        const session = await store.readSession("work");
        assert.equal(session.metadata.value_0, "value 0");
        session.metadata.value_0 = "changed by a caller";
      }
    });
    // A value written meanwhile is read at once.
    await store.writeMetadataValue("work", "value_0", "rewritten");
    assert.equal((await store.readSession("work")).metadata.value_0, "rewritten");
    await store.writeMetadataValue("work", "late", "added");
    assert.equal((await store.readSession("work")).metadata.late, "added");
  }
  assert.equal(repeated[50], repeated[5], `metadata files read by 4 more reads: ${JSON.stringify(repeated)}`);
});

test("each writer of a session's metadata replaces or removes its file, so the next read sees what it wrote", async (t) => {
  // A session read reuses its values while the metadata folder is unchanged, which holds only while every writer
  // publishes by rename or removal. A writer that wrote a value in place would leave this read stale.
  const { metadataRoot, store } = await sessionWithValues(t, 3);
  const renewalId = "metadata-reads-renewal";
  const writers = [
    ["writeMetadataValue", () => store.writeMetadataValue("work", "value_0", "by writeMetadataValue"),
      (metadata) => metadata.value_0 === "by writeMetadataValue"],
    ["writeMetadataValueForRenewal", () => store.writeMetadataValueForRenewal("work", "value_1", "for renewal"),
      (metadata) => metadata.value_1 === "for renewal"],
    ["writeSessionLabel", () => store.writeSessionLabel("work", "Renamed work"),
      (metadata) => Object.values(metadata).includes("Renamed work")],
    ["deleteMetadataValue", () => store.deleteMetadataValue("work", "value_2"),
      (metadata) => !("value_2" in metadata)],
    ["deleteMetadataValues", () => store.deleteMetadataValues("work", ["value_1"]),
      (metadata) => !("value_1" in metadata)],
    ["quiesceSessionForRenewal", () => store.quiesceSessionForRenewal({ renewalId, sourceSessionId: "work" }),
      (metadata) => metadata.renewal_quiesced_id === renewalId],
    ["restoreSessionAfterRenewalCancellation",
      () => store.restoreSessionAfterRenewalCancellation({ renewalId, sourceSessionId: "work" }),
      (metadata) => !("renewal_quiesced_id" in metadata) && metadata.renewal_restored_id === renewalId]
  ];
  for (const [name, write, wrote] of writers) {
    const minuteAgo = new Date(Date.now() - 60_000);
    await utimes(metadataRoot, minuteAgo, minuteAgo);
    await store.readMetadata("work");
    assert.equal(await fileReadsBelow(metadataRoot, () => store.readMetadata("work")), 0, `${name}: the read before it was reused`);
    await write();
    const metadata = await store.readMetadata("work");
    assert.ok(wrote(metadata), `${name}: ${JSON.stringify(metadata)}`);
  }
});

test("a write to one metadata value leaves every other value's file unread by the next session read", async (t) => {
  // An AI turn rewrites a few values (its context usage, its routing state) several times a minute, and each such
  // write made every session read for the next two seconds read all of the session's values again.
  const { metadataRoot, store } = await sessionWithValues(t, 4);
  await settleValues(metadataRoot);
  await store.readSession("work");
  await store.writeMetadataValue("work", "value_2", "rewritten");
  let session;
  const read = await filesReadBelow(metadataRoot, async () => {
    session = await store.readSession("work");
  });
  assert.deepEqual(read, ["value_2"]);
  assert.deepEqual(
    Object.fromEntries(Object.entries(session.metadata).filter(([name]) => name.startsWith("value_"))),
    { value_0: "value 0", value_1: "value 1", value_2: "rewritten", value_3: "value 3" }
  );
});

test("a value another process rewrites within one timestamp step, keeping its inode, size and time, is read again", async (t) => {
  // ext4 gives a new file the inode a replaced one has just freed, so two replacements within one timestamp step can
  // leave a value's file with the very identity a read saw. Writing the file in place and putting its time back is
  // that case at its worst: only a value whose file is older than the coarsest timestamp step may be reused.
  const { metadataRoot, store } = await sessionWithValues(t, 2);
  const file = path.join(metadataRoot, "value_0");
  // A whole second, which Node sets exactly, and one no read can take for settled during this test.
  const second = Math.ceil(Date.now() / 1000) + 5;
  await utimes(file, second, second);
  const before = await stat(file, { bigint: true });
  assert.equal((await store.readSession("work")).metadata.value_0, "value 0");
  await inAnotherProcess(`
    import { utimes, writeFile } from "node:fs/promises";
    const [file, second] = process.argv.slice(1);
    await writeFile(file, "value X\\n");
    await utimes(file, Number(second), Number(second));
  `, file, String(second));
  const after = await stat(file, { bigint: true });
  assert.deepEqual([after.dev, after.ino, after.size, after.mtimeNs], [before.dev, before.ino, before.size, before.mtimeNs]);
  assert.equal((await store.readSession("work")).metadata.value_0, "value X");
});

test("values another process adds, replaces or removes are what the next session read returns", async (t) => {
  const { metadataRoot, store } = await sessionWithValues(t, 3);
  await settleValues(metadataRoot);
  await store.readSession("work");
  assert.equal(await fileReadsBelow(metadataRoot, () => store.readSession("work")), 0, "the read before is reused");
  const atomicFile = new URL("../../packages/vibe64-atomic-file/src/atomicFile.js", import.meta.url).href;
  await inAnotherProcess(`
    import { rm } from "node:fs/promises";
    import path from "node:path";
    const [folder, atomicFile] = process.argv.slice(1);
    const { writeFileAtomic } = await import(atomicFile);
    await rm(path.join(folder, "value_2"));
    await writeFileAtomic(path.join(folder, "value_1"), "replaced elsewhere\\n");
    await writeFileAtomic(path.join(folder, "value_9"), "added elsewhere\\n");
  `, metadataRoot, atomicFile);
  const { metadata } = await store.readSession("work");
  assert.deepEqual(
    Object.fromEntries(Object.entries(metadata).filter(([name]) => name.startsWith("value_"))),
    { value_0: "value 0", value_1: "replaced elsewhere", value_9: "added elsewhere" }
  );
});
