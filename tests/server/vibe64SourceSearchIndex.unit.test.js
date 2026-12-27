import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, mkdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sourceEditorFilePolicy } from "../../packages/vibe64-source-editor/src/server/filePolicy.js";
import { createSourceEditorSearchIndex, sourceEditorIndexDirectory } from "../../packages/vibe64-source-editor/src/server/searchIndex.js";

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-search-index-"));
  const context = {
    policy: sourceEditorFilePolicy(),
    sourceRoot: path.join(root, "source"),
    sessionId: "session-1",
    runtime: { stateRoot: path.join(root, "state") }
  };
  await mkdir(context.sourceRoot);
  const indexes = [];
  t.after(async () => {
    await Promise.all(indexes.map((index) => index.close()));
    await rm(root, { recursive: true, force: true });
  });
  return {
    context,
    async put(name, text) {
      const target = path.join(context.sourceRoot, name);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, text);
    },
    index() { const index = createSourceEditorSearchIndex(); indexes.push(index); return index; }
  };
}

// Searches once the index is ready: a search that starts a refresh is followed by one after that refresh ends.
async function ready(index, context, query, limit = 120) {
  let result = await index.search(context, { query, limit });
  if (result.index.state !== "ready") {
    assert.notEqual(result.index.state, "error", result.index.error);
    await index.idle();
    result = await index.search(context, { query, limit });
  }
  assert.equal(result.index.state, "ready", result.index.error);
  return result;
}

test("content index persists across services and incrementally refreshes ignored creates, edits and deletes", async (t) => {
  const f = await fixture(t);
  await f.put(".gitignore", "dist/\n");
  await f.put("dist/a.txt", "a needle in text\n");
  await f.put("removed.txt", "old needle\n");
  const first = f.index();
  assert.equal((await first.search(f.context, { query: "needle", limit: 120 })).index.state, "building");
  assert.deepEqual((await ready(first, f.context, "needle")).results.map((r) => r.path), ["dist/a.txt", "removed.txt"]);
  await first.close();
  const statusPath = path.join(sourceEditorIndexDirectory(f.context), "status.json");
  const before = await readFile(statusPath, "utf8");
  const second = f.index();
  assert.equal((await second.search(f.context, { query: "needle", limit: 120 })).index.state, "ready");
  assert.equal(await readFile(statusPath, "utf8"), before, "reopening reuses the persistent index without rebuilding");

  await f.put("dist/a.txt", "a replacement phrase\n");
  await f.put("node_modules/new.txt", "new needle\n");
  await rm(path.join(f.context.sourceRoot, "removed.txt"));
  second.invalidate(f.context.sourceRoot);
  assert.deepEqual((await ready(second, f.context, "needle")).results.map((r) => r.path), ["node_modules/new.txt"]);
  assert.equal((await ready(second, f.context, "replacement")).results[0].path, "dist/a.txt");
  second.invalidate(f.context.sourceRoot);
  await ready(second, f.context, "needle");
  assert.equal(JSON.parse(await readFile(statusPath, "utf8")).changed, 0, "unchanged files are not reindexed");
});

// Data pass answers, 27 Dec 2026 (c125-F5): the index read every file whole, however large (a generated dump or bundle).
// A file over 8 MiB is not searched, and the index's status says how many were left out, on every refresh.
test("content index leaves out files over 8 MiB and its status counts them, on later refreshes too", async (t) => {
  const f = await fixture(t);
  await f.put("small.txt", "a needle here\n");
  await f.put("dump.sql", `${"x".repeat(80)}\n`.repeat(110_000) + "a needle in the dump\n");
  await f.put("near.txt", `${"y".repeat(80)}\n`.repeat(90_000) + "a needle just under the cap\n");
  const index = f.index();
  const first = await ready(index, f.context, "needle");
  assert.deepEqual(first.results.map((r) => r.path), ["near.txt", "small.txt"], "the file over 8 MiB is not searched");
  assert.equal(first.index.skipped, 1, "the status says one file was left out");
  index.invalidate(f.context.sourceRoot);
  const again = await ready(index, f.context, "needle");
  assert.deepEqual([again.results.length, again.index.skipped], [2, 1], "an unchanged large file stays left out, and counted");
});

// An index built before the cap holds the whole text of a file over 8 MiB, under the file's current stamp. The next
// refresh drops that text, so the file is not searched, as its status says, and its text no longer fills the index.
test("an index built before the 8 MiB cap drops the text it kept of an unchanged file over the cap", async (t) => {
  const f = await fixture(t);
  await f.put("small.txt", "a needle here\n");
  await f.put("dump.sql", `${"x".repeat(80)}\n`.repeat(110_000) + "a needle in the dump\n");
  const index = f.index();
  await ready(index, f.context, "needle");
  const database = new DatabaseSync(path.join(sourceEditorIndexDirectory(f.context), "content.sqlite"));
  try {
    // What the worker wrote before the cap: the file's text, under the stamp it has now.
    const { id } = database.prepare("SELECT id FROM files WHERE path = 'dump.sql'").get();
    database.prepare("INSERT INTO chunks(file_id, line, column, text) VALUES (?, 110001, 1, 'a needle in the dump')").run(id);
    index.invalidate(f.context.sourceRoot);
    const result = await ready(index, f.context, "needle");
    assert.deepEqual(result.results.map((r) => r.path), ["small.txt"], "the file over 8 MiB is not searched");
    assert.equal(result.index.skipped, 1);
    assert.equal(database.prepare("SELECT count(*) AS chunks FROM chunks WHERE file_id = ?").get(id).chunks, 0);
  } finally {
    database.close();
  }
});

test("content matching preserves literals, smart case, short queries, Unicode positions, long lines and limits", async (t) => {
  const f = await fixture(t);
  const index = f.index();
  await f.put("cases.txt", 'é foo.bar HELLO\nfooXbar hello\nquote " AND %_[]\\\n');
  await f.put("long.txt", `${"x".repeat(65534)}boundary-needle${"x".repeat(1100000)}\nlast needle\n`);
  let result = await ready(index, f.context, "foo.bar");
  assert.deepEqual(result.results, [{ path: "cases.txt", line: 1, column: 4, preview: "é foo.bar HELLO" }]);
  assert.equal((await ready(index, f.context, "hello")).results.length, 2);
  assert.equal((await ready(index, f.context, "HELLO")).results.length, 1);
  assert.equal((await ready(index, f.context, "é")).results[0].column, 1);
  assert.equal((await ready(index, f.context, '" AND %_[]\\')).results[0].line, 3);
  result = await ready(index, f.context, "boundary-needle");
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].column, 65535);
  assert.equal((await ready(index, f.context, "last needle")).results[0].line, 2);
  assert.equal((await ready(index, f.context, "hello", 1)).truncated, true);
});

test("content index excludes VCS internals, binaries and symlinks and isolates source roots", async (t) => {
  const f = await fixture(t);
  await f.put(".git/private.txt", "needle");
  await f.put("nested/.git/private.txt", "needle");
  await f.put("binary.bin", "needle\0hidden");
  await f.put("visible.txt", "needle");
  await symlink(path.join(f.context.sourceRoot, ".git"), path.join(f.context.sourceRoot, "linked"));
  await symlink(path.join(f.context.sourceRoot, ".git/private.txt"), path.join(f.context.sourceRoot, "linked.txt"));
  const index = f.index();
  assert.deepEqual((await ready(index, f.context, "needle")).results.map((r) => r.path), ["visible.txt"]);
  const other = { ...f.context, sourceRoot: path.join(f.context.sourceRoot, "other") };
  await mkdir(other.sourceRoot);
  assert.deepEqual((await ready(index, other, "needle")).results, []);
  assert.notEqual(sourceEditorIndexDirectory(other), sourceEditorIndexDirectory(f.context));
});

test("content index applies the source-editor file policy and drops rows it no longer allows", async (t) => {
  const f = await fixture(t);
  await f.put(".vibe64/preview-identity", "needle");
  await f.put("generated/out.txt", "needle");
  await f.put("visible.txt", "needle");
  const index = f.index();
  const permissive = { ...f.context, policy: { ...f.context.policy, exclude: [], protectSourceContract: false } };
  assert.deepEqual((await ready(index, permissive, "needle")).results.map((r) => r.path),
    [".vibe64/preview-identity", "generated/out.txt", "visible.txt"]);
  const restricted = { ...f.context, policy: { ...f.context.policy, exclude: [...f.context.policy.exclude, "generated"] } };
  index.invalidate(f.context.sourceRoot);
  assert.deepEqual((await ready(index, restricted, "needle")).results.map((r) => r.path), ["visible.txt"]);
});

test("a refresh leaves nothing for its closing connection to write while searches wait", async (t) => {
  const f = await fixture(t);
  const index = f.index();
  await f.put("visible.txt", "needle");
  await ready(index, f.context, "needle");
  // The connection that closes last checkpoints the WAL while holding the
  // database exclusively, and a search opening meanwhile waits for those writes
  // and syncs. A reader kept open here stops the refresh's close from doing it,
  // so the WAL shows what that close would have had to write.
  const database = path.join(sourceEditorIndexDirectory(f.context), "content.sqlite");
  const reader = new DatabaseSync(database, { readOnly: true });
  try {
    const countFiles = () => reader.prepare("SELECT count(*) AS files FROM files").get().files;
    assert.equal(countFiles(), 1);
    await f.put("added.txt", "another needle");
    index.invalidate(f.context.sourceRoot);
    await index.search(f.context, { query: "needle", limit: 120 });
    // Closing the service waits for the refresh that search started, with no
    // other search running beside it.
    await index.close();
    assert.equal((await stat(`${database}-wal`)).size, 0, "the refresh checkpointed its writes before closing");
    assert.equal(countFiles(), 2);
  } finally {
    reader.close();
  }
});

test("failed refreshes stop reporting progress and explicit refresh retries them", async (t) => {
  const f = await fixture(t);
  const index = f.index();
  await f.put("visible.txt", "needle");
  await ready(index, f.context, "needle");
  await rename(f.context.sourceRoot, `${f.context.sourceRoot}.away`);
  index.invalidate(f.context.sourceRoot);
  // The gateway refuses the missing working directory; background failures are
  // retained even when an accompanying query also cannot start.
  await index.search(f.context, { query: "needle", limit: 120 }).catch(() => {});
  // The refresh that search started fails while the directory is away.
  await index.idle();
  await rename(`${f.context.sourceRoot}.away`, f.context.sourceRoot);
  const failed = await index.search(f.context, { query: "needle", limit: 120 });
  assert.equal(failed.index.state, "error");
  assert.ok(failed.index.error);
  index.invalidate(f.context.sourceRoot);
  assert.equal((await ready(index, f.context, "needle")).results.length, 1);
});

test("an unreadable folder or file in the source is skipped, and the rest is still searchable", async (t) => {
  if (process.getuid?.() === 0) return t.skip("this run is root, which reads a locked folder; a test machine's non-root public server run covers this test");
  const f = await fixture(t);
  await f.put("visible.txt", "needle");
  await f.put("volume/data.txt", "needle");
  await f.put("private.txt", "needle");
  const locked = [path.join(f.context.sourceRoot, "volume"), path.join(f.context.sourceRoot, "private.txt")];
  for (const item of locked) await chmod(item, 0o000);
  try {
    assert.deepEqual((await ready(f.index(), f.context, "needle")).results.map((r) => r.path), ["visible.txt"]);
  } finally {
    await Promise.all(locked.map((item) => chmod(item, 0o755)));
  }
});

test("a change's invalidation outlasts other sources' bookkeeping until the next search uses it", async (t) => {
  const f = await fixture(t);
  const index = f.index();
  await f.put("notes.txt", "old words\n");
  await ready(index, f.context, "words");
  await f.put("notes.txt", "new phrase\n");
  index.invalidate(f.context.sourceRoot);
  // Other sessions' saves fill the service's bookkeeping past its bound.
  for (let other = 0; other < 9; other += 1) index.invalidate(path.join(f.context.sourceRoot, `other-${other}`));
  assert.deepEqual((await ready(index, f.context, "phrase")).results.map((r) => r.path), ["notes.txt"]);
});

// Every save invalidates its session's index, and a session that is then archived is never searched again. Once an
// invalidation and its source's last refresh are older than the index's age limit, the index's status is stale and
// the next search refreshes anyway, so the bookkeeping does not grow with the sessions the editor has served.
test("invalidations of sources never searched again stop counting once the index's age limit has passed", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  async function trackedAfterIdleInvalidations(count) {
    const index = createSourceEditorSearchIndex();
    for (let archived = 0; archived < count; archived += 1) index.invalidate(`/archived-${count}-${archived}`);
    t.mock.timers.tick(30_000);
    index.invalidate("/open");
    const tracked = index.size;
    await index.close();
    return tracked;
  }
  const small = await trackedAfterIdleInvalidations(10);
  const large = await trackedAfterIdleInvalidations(1_000);
  assert.equal(typeof small, "number");
  assert.equal(large, small, `tracked sources after 10 idle invalidations: ${small}; after 1000: ${large}`);
  assert.ok(small <= 8, `tracked sources: ${small}`);
});

// A refresh runs on any search once the index is 30 s old and after each root tree load, changed or not, and a session
// source with its packages holds tens of thousands of files. Counted in the worker itself: the source paths it opens
// and lstat()s on a refresh that finds nothing changed.
test("a refresh of unchanged files opens none of them and checks each with one lstat", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-search-refresh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const counter = path.join(root, "count-source-calls.mjs");
  await writeFile(counter, `
    import fsPromises from "node:fs/promises";
    import { writeFileSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const counts = { open: 0, lstat: 0 };
    for (const name of Object.keys(counts)) {
      const original = fsPromises[name];
      fsPromises[name] = function (target, ...rest) {
        if (String(target).startsWith(process.env.COUNT_UNDER + "/")) counts[name] += 1;
        return original.call(this, target, ...rest);
      };
    }
    syncBuiltinESMExports();
    process.on("exit", () => writeFileSync(process.env.COUNT_FILE, JSON.stringify(counts)));
  `);
  const worker = fileURLToPath(new URL("../../packages/vibe64-source-editor/src/server/searchIndexWorker.js", import.meta.url));
  async function unchangedRefreshCalls(files) {
    const sourceRoot = path.join(root, `source-${files}`);
    for (let file = 0; file < files; file += 1) {
      await mkdir(path.join(sourceRoot, "a/b/c/d"), { recursive: true });
      await writeFile(path.join(sourceRoot, "a/b/c/d", `file-${file}.txt`), `needle ${file}\n`);
    }
    const countFile = path.join(root, `counts-${files}.json`);
    const refresh = () => new Promise((resolve, reject) => {
      const child = execFile(process.execPath, ["--import", pathToFileURL(counter).href, worker], {
        env: { ...process.env, COUNT_UNDER: sourceRoot, COUNT_FILE: countFile }
      }, (error, stdout, stderr) => (error ? reject(new Error(stderr || error.message)) : resolve(JSON.parse(stdout))));
      child.stdin.end(JSON.stringify({
        operation: "refresh",
        directory: path.join(root, `index-${files}`),
        policy: sourceEditorFilePolicy(),
        sourceRoot
      }));
    });
    assert.equal((await refresh()).changed, files);
    assert.equal((await refresh()).changed, 0);
    return JSON.parse(await readFile(countFile, "utf8"));
  }
  const few = await unchangedRefreshCalls(5);
  const many = await unchangedRefreshCalls(80);
  const counts = `5 files: ${JSON.stringify(few)}; 80 files: ${JSON.stringify(many)}`;
  assert.equal(many.open, few.open, `opens of unchanged files: ${counts}`);
  assert.equal(many.lstat - few.lstat, 80 - 5, `lstat calls per unchanged file four folders deep: ${counts}`);
});
