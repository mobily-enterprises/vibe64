import assert from "node:assert/strict";
import crypto, { randomUUID } from "node:crypto";
import {
  appendFile,
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  truncate,
  utimes,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  __testables,
  listOutputResults,
  readOutputResult,
  removeOutputResults,
  snapshotDeclaredOutputResults
} from "../../packages/vibe64-terminals/src/server/outputResults.js";
import {
  SESSION_SOURCE_PATH_AUTHORITY_MANAGED
} from "../../packages/vibe64-core/src/server/sessionSourcePath.js";
import { assertDurablyReplaced, traceDurableWrites } from "./durableWriteTrace.js";

const {
  OUTPUT_RESULT_MAX_BYTES,
  OUTPUT_RESULTS_RETAINED_MAX_BYTES,
  OUTPUT_RESULTS_RETAINED_RUNS,
  OUTPUT_RUN_MAX_BYTES,
  downloadSizeRefusal,
  outputResultsRoot,
  retainedOutputRuns
} = __testables;
const OUTPUT_RESULTS_INDEX_NAME = "index.json";

async function outputResultFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-output-results-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sessionId = "session-output-results";
  const sourceRoot = path.join(root, "sessions", "active", sessionId, "source");
  const sessionRoot = path.join(root, "state", sessionId);
  await mkdir(path.join(sourceRoot, "dist"), { recursive: true });
  await mkdir(sessionRoot, { recursive: true });
  return {
    root,
    session: {
      metadata: {
        source_kind: "session_clone",
        source_path: sourceRoot,
        source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
      },
      sessionId,
      sessionRoot
    },
    sourceRoot
  };
}

/** The prototype every opened file's handle shares, whose read and write each snapshot's copy goes through. */
async function fileHandlePrototype(file) {
  const handle = await open(file, "r");
  try {
    return Object.getPrototypeOf(handle);
  } finally {
    await handle.close();
  }
}

function download(overrides = {}) {
  return {
    id: "binary",
    mediaType: "application/octet-stream",
    name: "hello",
    path: "dist/hello",
    ...overrides
  };
}

test("output results are immutable snapshots addressed only by generated ids", async (t) => {
  const fixture = await outputResultFixture(t);
  const sourcePath = path.join(fixture.sourceRoot, "dist", "hello");
  await writeFile(sourcePath, "first build\n");

  const captured = await snapshotDeclaredOutputResults({
    downloads: [download()],
    outputTargetId: "build",
    session: fixture.session,
    terminalSessionId: "terminal-1"
  });
  await writeFile(sourcePath, "changed after capture\n");

  assert.equal(captured.captured, true);
  assert.equal(captured.run.outputTargetId, "build");
  assert.equal(captured.results.length, 1);
  assert.doesNotMatch(JSON.stringify(captured), /dist\/hello/u);
  assert.match(captured.results[0].id, /^[0-9a-f-]{36}$/u);

  const opened = await readOutputResult(fixture.session, captured.results[0].id);
  try {
    assert.equal(await opened.fileHandle.readFile("utf8"), "first build\n");
    assert.equal(opened.result.sha256, captured.results[0].sha256);
  } finally {
    await opened.fileHandle.close();
  }

  const storeRoot = outputResultsRoot(fixture.session);
  assert.equal((await stat(storeRoot)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(storeRoot, "index.json"))).mode & 0o777, 0o600);
  const storedRun = JSON.parse(await readFile(path.join(storeRoot, "index.json"), "utf8")).runs[0];
  assert.equal(
    (await stat(path.join(storeRoot, `run-${storedRun.id}`, storedRun.results[0].storageName))).mode & 0o777,
    0o400
  );
});

test("the output-result index reaches the disk before it is renamed into place, and its folder after", async (t) => {
  const fixture = await outputResultFixture(t);
  await writeFile(path.join(fixture.sourceRoot, "dist", "hello"), "build\n");
  const events = await traceDurableWrites(t);
  await snapshotDeclaredOutputResults({
    downloads: [download()],
    outputTargetId: "build",
    session: fixture.session,
    terminalSessionId: "terminal-1"
  });
  assertDurablyReplaced(events, path.join(outputResultsRoot(fixture.session), "index.json"));
});

test("output-result capture is idempotent per terminal and serializes concurrent runs", async (t) => {
  const fixture = await outputResultFixture(t);
  await Promise.all([
    writeFile(path.join(fixture.sourceRoot, "dist", "one"), "one\n"),
    writeFile(path.join(fixture.sourceRoot, "dist", "two"), "two\n")
  ]);

  const [one, two] = await Promise.all([
    snapshotDeclaredOutputResults({
      downloads: [download({ id: "one", name: "one", path: "dist/one" })],
      outputTargetId: "build-one",
      session: fixture.session,
      terminalSessionId: "terminal-one"
    }),
    snapshotDeclaredOutputResults({
      downloads: [download({ id: "two", name: "two", path: "dist/two" })],
      outputTargetId: "build-two",
      session: fixture.session,
      terminalSessionId: "terminal-two"
    })
  ]);
  const duplicate = await snapshotDeclaredOutputResults({
    downloads: [download({ id: "one", name: "one", path: "dist/one" })],
    outputTargetId: "build-one",
    session: fixture.session,
    terminalSessionId: "terminal-one"
  });

  assert.equal(one.captured, true);
  assert.equal(two.captured, true);
  assert.equal(duplicate.captured, false);
  assert.equal(duplicate.run.id, one.run.id);
  assert.deepEqual(
    (await listOutputResults(fixture.session)).map(({ terminalSessionId }) => terminalSessionId).sort(),
    ["terminal-one", "terminal-two"]
  );
});

test("output-result capture rejects traversal, symlinks, and hard links", async (t) => {
  const fixture = await outputResultFixture(t);
  const ordinaryPath = path.join(fixture.sourceRoot, "dist", "ordinary");
  await writeFile(ordinaryPath, "ordinary\n");
  await symlink(ordinaryPath, path.join(fixture.sourceRoot, "dist", "symbolic"));
  await link(ordinaryPath, path.join(fixture.sourceRoot, "dist", "hard-linked"));

  await assert.rejects(
    snapshotDeclaredOutputResults({
      downloads: [download({ path: "../outside" })],
      outputTargetId: "build",
      session: fixture.session,
      terminalSessionId: "terminal-traversal"
    }),
    (error) => error?.code === "vibe64_output_result_path_invalid"
  );
  await assert.rejects(
    snapshotDeclaredOutputResults({
      downloads: [download({ path: "dist/symbolic" })],
      outputTargetId: "build",
      session: fixture.session,
      terminalSessionId: "terminal-symlink"
    }),
    (error) => error?.code === "vibe64_output_result_missing"
  );
  await assert.rejects(
    snapshotDeclaredOutputResults({
      downloads: [download({ path: "dist/hard-linked" })],
      outputTargetId: "build",
      session: fixture.session,
      terminalSessionId: "terminal-hard-link"
    }),
    (error) => error?.code === "vibe64_output_result_not_regular_file"
  );
  assert.deepEqual(await listOutputResults(fixture.session), []);
});

test("a declared download reached through a folder linked outside the source is refused, and nothing is kept", async (t) => {
  const fixture = await outputResultFixture(t);
  const outside = path.join(fixture.root, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "secret"), "outside the source\n");
  // Only the last part of a path refuses a link as it is opened; a linked folder before it is followed.
  await symlink(outside, path.join(fixture.sourceRoot, "linked"));
  await assert.rejects(
    snapshotDeclaredOutputResults({
      downloads: [download({ path: "linked/secret" })],
      outputTargetId: "build",
      session: fixture.session,
      terminalSessionId: "terminal-linked-folder"
    }),
    (error) => error?.code === "vibe64_output_result_outside_source"
  );
  assert.deepEqual(await listOutputResults(fixture.session), []);
  assert.deepEqual((await readdir(outputResultsRoot(fixture.session))).filter((name) => name !== "index.json"), []);
});

test("a result is served only by an id its index holds, from its own unchanged ordinary file", async (t) => {
  const fixture = await outputResultFixture(t);
  for (const name of ["shortened", "linked", "hard-linked", "renamed", "intact"]) {
    await writeFile(path.join(fixture.sourceRoot, "dist", name), `${name} build\n`);
  }
  const captured = await snapshotDeclaredOutputResults({
    downloads: ["shortened", "linked", "hard-linked", "renamed", "intact"]
      .map((name) => download({ id: name, name, path: `dist/${name}` })),
    outputTargetId: "build",
    session: fixture.session,
    terminalSessionId: "terminal-served"
  });
  const notFound = (error) => error?.code === "vibe64_output_result_not_found" && error.statusCode === 404;
  const storeRoot = outputResultsRoot(fixture.session);
  const runDirectory = path.join(storeRoot, `run-${captured.run.id}`);
  const indexPath = path.join(storeRoot, "index.json");
  const index = JSON.parse(await readFile(indexPath, "utf8"));
  const stored = Object.fromEntries(index.runs[0].results.map((result) => [result.downloadId, result]));
  const blob = (name) => path.join(runDirectory, stored[name].storageName);

  for (const unknown of [randomUUID(), "../index.json", `../run-${captured.run.id}`, ""]) {
    await assert.rejects(readOutputResult(fixture.session, unknown), notFound, `id ${JSON.stringify(unknown)}`);
  }

  await chmod(blob("shortened"), 0o600);
  await writeFile(blob("shortened"), "short\n");
  await rm(blob("linked"));
  await symlink(path.join(fixture.sourceRoot, "dist", "linked"), blob("linked"));
  await link(blob("hard-linked"), path.join(fixture.root, "second-name"));
  index.runs[0].results.find((result) => result.downloadId === "renamed").storageName = "../index.json";
  await writeFile(indexPath, JSON.stringify(index));
  for (const name of ["shortened", "linked", "hard-linked", "renamed"]) {
    await assert.rejects(readOutputResult(fixture.session, stored[name].id), notFound, name);
  }

  const opened = await readOutputResult(fixture.session, stored.intact.id.toUpperCase());
  try {
    assert.equal(await opened.fileHandle.readFile("utf8"), "intact build\n");
  } finally {
    await opened.fileHandle.close();
  }
});

test("an unreadable output-result index is refused, never replaced by a fresh one", async (t) => {
  const fixture = await outputResultFixture(t);
  await writeFile(path.join(fixture.sourceRoot, "dist", "hello"), "build\n");
  const storeRoot = outputResultsRoot(fixture.session);
  await mkdir(storeRoot, { recursive: true });
  const invalid = (error) => error?.code === "vibe64_output_results_index_invalid";
  for (const content of ["{", "[]", JSON.stringify({ schemaVersion: 2, runs: [] }), JSON.stringify({ schemaVersion: 1 })]) {
    await writeFile(path.join(storeRoot, "index.json"), content);
    await assert.rejects(listOutputResults(fixture.session), invalid, content);
    await assert.rejects(readOutputResult(fixture.session, randomUUID()), invalid, content);
    await assert.rejects(snapshotDeclaredOutputResults({
      downloads: [download()],
      outputTargetId: "build",
      session: fixture.session,
      terminalSessionId: "terminal-after-invalid-index"
    }), invalid, content);
    assert.equal(await readFile(path.join(storeRoot, "index.json"), "utf8"), content);
  }
});

test("output-result removal deletes only the session-owned result store", async (t) => {
  const fixture = await outputResultFixture(t);
  const sourcePath = path.join(fixture.sourceRoot, "dist", "hello");
  await writeFile(sourcePath, "keep source\n");
  await snapshotDeclaredOutputResults({
    downloads: [download()],
    outputTargetId: "build",
    session: fixture.session,
    terminalSessionId: "terminal-cleanup"
  });

  await removeOutputResults(fixture.session);

  await assert.rejects(stat(outputResultsRoot(fixture.session)), { code: "ENOENT" });
  assert.equal(await readFile(sourcePath, "utf8"), "keep source\n");
});

test("a session keeps only its newest output runs and removes the dropped run files", async (t) => {
  const fixture = await outputResultFixture(t);
  await writeFile(path.join(fixture.sourceRoot, "dist", "hello"), "build\n");
  const runIds = [];
  for (let index = 0; index <= OUTPUT_RESULTS_RETAINED_RUNS; index += 1) {
    const captured = await snapshotDeclaredOutputResults({
      downloads: [download()],
      outputTargetId: "build",
      session: fixture.session,
      terminalSessionId: `terminal-${index}`
    });
    runIds.push(captured.run.id);
  }
  const runs = await listOutputResults(fixture.session);
  assert.equal(runs.length, OUTPUT_RESULTS_RETAINED_RUNS);
  assert.deepEqual(runs.map((run) => run.id), runIds.slice(1).reverse());
  const runDirectories = (await readdir(outputResultsRoot(fixture.session)))
    .filter((name) => name.startsWith("run-"));
  assert.equal(runDirectories.length, OUTPUT_RESULTS_RETAINED_RUNS);
  assert.equal(runDirectories.includes(`run-${runIds[0]}`), false);
});

// A run a crash or failed removal left outside the index (its staging folder, a published run the index never named, a
// dropped run whose removal failed) was kept until the session closed, past the retention bounds: the next capture
// removes it, and leaves every run the index names and every other file as it is.
test("a capture removes the run folders its index doesn't name, and nothing else", async (t) => {
  const fixture = await outputResultFixture(t);
  await writeFile(path.join(fixture.sourceRoot, "dist", "hello"), "build\n");
  const first = await snapshotDeclaredOutputResults({
    downloads: [download()],
    outputTargetId: "build",
    session: fixture.session,
    terminalSessionId: "terminal-first"
  });
  const root = outputResultsRoot(fixture.session);
  const orphans = [`.run-${randomUUID()}.tmp`, `run-${randomUUID()}`];
  for (const orphan of orphans) {
    await mkdir(path.join(root, orphan));
    await writeFile(path.join(root, orphan, `${randomUUID()}.blob`), "left behind\n");
  }
  await writeFile(path.join(root, "notes.txt"), "not a run\n");
  await mkdir(path.join(root, "run-not-an-id"));

  const second = await snapshotDeclaredOutputResults({
    downloads: [download()],
    outputTargetId: "build",
    session: fixture.session,
    terminalSessionId: "terminal-second"
  });

  const left = (await readdir(root)).sort();
  assert.deepEqual(left, [
    OUTPUT_RESULTS_INDEX_NAME, "notes.txt", `run-${first.run.id}`, `run-${second.run.id}`, "run-not-an-id"
  ].sort());
  assert.deepEqual((await listOutputResults(fixture.session)).map((run) => run.id), [second.run.id, first.run.id]);
});

test("output run retention stays within its byte budget but always keeps the newest run", () => {
  const run = (id, size) => ({ id, results: [{ size }] });
  const half = OUTPUT_RESULTS_RETAINED_MAX_BYTES / 2;
  const { dropped, kept } = retainedOutputRuns([run("newest", half), run("middle", half), run("oldest", 1)]);
  assert.deepEqual(kept.map(({ id }) => id), ["newest", "middle"]);
  assert.deepEqual(dropped.map(({ id }) => id), ["oldest"]);
  const oversized = retainedOutputRuns([run("huge", OUTPUT_RESULTS_RETAINED_MAX_BYTES * 2), run("older", 1)]);
  assert.deepEqual(oversized.kept.map(({ id }) => id), ["huge"]);
  const gap = retainedOutputRuns([run("newest", 1), run("huge", OUTPUT_RESULTS_RETAINED_MAX_BYTES), run("small", 1)]);
  assert.deepEqual(gap.kept.map(({ id }) => id), ["newest"], "an older small run is not kept past a dropped one");
});

test("a declared download over the result limit is refused before any of it is copied", async (t) => {
  const fixture = await outputResultFixture(t);
  const sourcePath = path.join(fixture.sourceRoot, "dist", "hello");
  await writeFile(sourcePath, "");
  // A sparse file: its size is past the limit, and nothing is read once that is known.
  await truncate(sourcePath, OUTPUT_RESULT_MAX_BYTES + 1);
  // Copying it would be refused too, at 256 MB written, with the same words: only a read seen proves the size was
  // judged first.
  const reads = t.mock.method(await fileHandlePrototype(sourcePath), "read", () => {
    throw new Error("the refused download was read");
  });
  await assert.rejects(
    snapshotDeclaredOutputResults({
      downloads: [download()],
      outputTargetId: "build",
      session: fixture.session,
      terminalSessionId: "terminal-too-large"
    }),
    (error) => error?.code === "vibe64_output_result_too_large" && /256 MB result limit/u.test(error.message)
  );
  assert.equal(reads.mock.callCount(), 0, "nothing of it is read");
  assert.deepEqual(await listOutputResults(fixture.session), []);
  assert.deepEqual((await readdir(outputResultsRoot(fixture.session))).filter((name) => name.startsWith(".run-")), []);
});

test("a run's declared downloads together are held to the run's total limit, and nothing of the run is kept", async (t) => {
  const fixture = await outputResultFixture(t);
  const sourcePath = (name) => path.join(fixture.sourceRoot, "dist", name);
  // Two sparse downloads at the per-file limit fill the run's total, so a third of one byte is one too many.
  for (const name of ["first", "second"]) {
    await writeFile(sourcePath(name), "");
    await truncate(sourcePath(name), OUTPUT_RESULT_MAX_BYTES);
  }
  await writeFile(sourcePath("third"), "x");
  assert.equal(2 * OUTPUT_RESULT_MAX_BYTES, OUTPUT_RUN_MAX_BYTES);
  // The run's 512 MB are answered, not moved: each read says how many bytes of the file it holds (as a read of a sparse
  // file does, in zeros), the hash of them is a fixed one, and each write is answered as done and stores nothing. What
  // the test proves is the sizes the copy counts, which no byte of is needed for.
  const prototype = await fileHandlePrototype(sourcePath("third"));
  const sizes = new WeakMap();
  t.mock.method(prototype, "read", async function (buffer, offset, length, position) {
    if (!sizes.has(this)) sizes.set(this, (await this.stat()).size);
    return { buffer, bytesRead: Math.max(0, Math.min(length, sizes.get(this) - position)) };
  });
  t.mock.method(prototype, "write", (buffer, offset, length) => Promise.resolve({ buffer, bytesWritten: length }));
  t.mock.method(crypto, "createHash", () => ({ update() {}, digest: () => "0".repeat(64) }));
  await assert.rejects(
    snapshotDeclaredOutputResults({
      downloads: ["first", "second", "third"].map((name) => download({ id: name, name, path: `dist/${name}` })),
      outputTargetId: "build",
      session: fixture.session,
      terminalSessionId: "terminal-run-too-large"
    }),
    (error) => error?.code === "vibe64_output_result_too_large" &&
      error.message === "The declared download \"third\" (dist/third) takes this run's declared downloads past their 512 MB total limit."
  );
  assert.deepEqual(await listOutputResults(fixture.session), []);
  assert.deepEqual((await readdir(outputResultsRoot(fixture.session))).filter((name) => name !== "index.json"), []);
});

// A declared download rewritten while Vibe64 copies it would be published as a torn file with a valid hash.
for (const [name, change] of [
  ["grows", (file) => appendFile(file, "more bytes\n")],
  ["is touched without a change of size", (file) => utimes(file, new Date(), new Date(Date.now() + 60_000))]
]) {
  test(`a declared download that ${name} while it is copied is refused, and nothing of the run is kept`, async (t) => {
    const fixture = await outputResultFixture(t);
    const sourcePath = path.join(fixture.sourceRoot, "dist", "hello");
    await writeFile(sourcePath, "first build\n");
    const prototype = await fileHandlePrototype(sourcePath);
    const read = prototype.read;
    let changed = false;
    t.mock.method(prototype, "read", async function (...args) {
      const result = await read.apply(this, args);
      if (!changed && result.bytesRead > 0) {
        changed = true;
        await change(sourcePath);
      }
      return result;
    });
    await assert.rejects(
      snapshotDeclaredOutputResults({
        downloads: [download()],
        outputTargetId: "build",
        session: fixture.session,
        terminalSessionId: "terminal-changed"
      }),
      (error) => error?.code === "vibe64_output_result_changed" &&
        error.message === "The declared download \"hello\" (dist/hello) changed while Vibe64 was snapshotting it. Run the output again."
    );
    assert.equal(changed, true, "the file changed during the copy");
    assert.deepEqual(await listOutputResults(fixture.session), []);
    assert.deepEqual((await readdir(outputResultsRoot(fixture.session))).filter((entry) => entry !== "index.json"), []);
  });
}

// 23 Dec 2026: a download refused because the run's earlier downloads had used up the run's total was said to exceed
// a "result limit" of whatever the run had left ("exceeds the 12 MB result limit", or "0 MB").
test("a download that takes its run past the run's total limit says so, not a per-file limit", () => {
  const megabytes = 1024 * 1024;
  assert.equal(downloadSizeRefusal(OUTPUT_RESULT_MAX_BYTES, 0), null);
  assert.equal(downloadSizeRefusal(OUTPUT_RESULT_MAX_BYTES, OUTPUT_RUN_MAX_BYTES - OUTPUT_RESULT_MAX_BYTES), null);
  const file = downloadSizeRefusal(OUTPUT_RESULT_MAX_BYTES + 1, 0);
  assert.equal(file.code, "vibe64_output_result_too_large");
  assert.equal(file.message, "A declared download exceeds the 256 MB result limit.");
  assert.equal(
    downloadSizeRefusal(OUTPUT_RESULT_MAX_BYTES + 1, 0, 'The declared download "big" (dist/big)').message,
    'The declared download "big" (dist/big) exceeds the 256 MB result limit.'
  );
  for (const runBytes of [500 * megabytes, OUTPUT_RUN_MAX_BYTES]) {
    const run = downloadSizeRefusal(20 * megabytes, runBytes);
    assert.equal(run.code, "vibe64_output_result_too_large");
    assert.equal(run.message, "A declared download takes this run's declared downloads past their 512 MB total limit.");
  }
});

// A target that declares several downloads: the refusal says which one to fix, by its name and its path.
test("each refusal of a declared download names the download it is about", async (t) => {
  const fixture = await outputResultFixture(t);
  const ordinaryPath = path.join(fixture.sourceRoot, "dist", "ordinary");
  await writeFile(ordinaryPath, "ordinary\n");
  await symlink(ordinaryPath, path.join(fixture.sourceRoot, "dist", "symbolic"));
  await link(ordinaryPath, path.join(fixture.sourceRoot, "dist", "hard-linked"));
  await writeFile(path.join(fixture.sourceRoot, "dist", "fine"), "fine\n");
  const refusal = async (declared) => {
    const error = await snapshotDeclaredOutputResults({
      downloads: [download({ id: "fine", name: "fine", path: "dist/fine" }), declared],
      outputTargetId: "build",
      session: fixture.session,
      terminalSessionId: `terminal-${declared.id}`
    }).then(() => null, (failure) => failure);
    return error?.message;
  };
  assert.equal(
    await refusal(download({ id: "gone", name: "Missing report", path: "dist/missing" })),
    'The declared download "Missing report" (dist/missing) is missing or is a symbolic link.'
  );
  assert.equal(
    await refusal(download({ id: "linked", name: "Linked", path: "dist/hard-linked" })),
    'The declared download "Linked" (dist/hard-linked) must be one ordinary, non-linked file.'
  );
  assert.equal(
    await refusal(download({ id: "bad", name: "Escapes", path: "../outside" })),
    'The declared download "Escapes" (../outside) has an invalid path.'
  );
});
