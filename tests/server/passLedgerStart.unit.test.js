import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { passLedgerFolder, readPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import { startPassLedger } from "../../packages/vibe64-terminals/src/server/passLedgerStart.js";

// 24 Dec 2026: a pass's first run lists every file of the session's source in its ledger and leaves out, each with its
// reason, what no agent reads line by line, then tells the person at once what it left out (the owner's design).
const REVIEW = "Review the whole app.";
// Genesis's listings, as deepRunLeavesOut reads them: the Review pass's whole-app run, and the declared test files.
const listPasses = async () => ({ passes: [{ id: "review", runs: [{ request: REVIEW }] }] });
const listTests = async () => ({ files: ["tests/app.test.js"] });

/** A session whose managed source is a fresh Git repository, and the plan context that names it. */
async function session(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-start-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const sessionId = "pass-start";
  const source = path.join(root, "sessions", "active", sessionId, "source");
  await mkdir(source, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  const context = {
    session: { sessionId, metadata: { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" } },
    runtime: { store: { paths: () => ({ sessionRoot: path.join(root, "state"), conversationsRoot: path.join(root, "state", "conversations") }) } }
  };
  const write = async (name, content) => {
    await mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await writeFile(path.join(source, name), content);
  };
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "files");
    return git("rev-parse", "HEAD");
  };
  return { source, context, write, commit, planFolder: path.join(root, "state", "plans") };
}

test("a first run lists every source file and leaves out each kind of non-source file with its reason", async (t) => {
  const repo = await session(t);
  await repo.write("src/app.js", "export const app = 1;\n");
  await repo.write(".gitignore", "*.log\n");
  await repo.write(".gitattributes", "dist/** linguist-generated\nvendor/** linguist-vendored\n");
  await repo.write("dist/bundle.js", "bundled();\n");
  await repo.write("vendor/lib.js", "vendored();\n");
  await repo.write("gone.js", "deleted later\n");
  await repo.write("package-lock.json", "{}\n");
  await repo.write("yarn.lock", "# yarn\n");
  await repo.write("deps/tool.lock", "locked\n");
  await repo.write("genesis/stack.md", "# Stack\n");
  await repo.write("tests/app.test.js", "test();\n");
  await repo.write("empty.txt", "");
  await repo.write("image.bin", Buffer.concat([Buffer.from("PNG"), Buffer.alloc(1), Buffer.from("rest")]));
  // A NUL past the first 8 KiB: Git's own test, and the ledger's, read no further, so the file is text.
  await repo.write("big.txt", Buffer.concat([Buffer.alloc(9000, "a"), Buffer.alloc(1)]));
  await symlink("src/app.js", path.join(repo.source, "link.js"));
  const base = repo.commit();
  await unlink(path.join(repo.source, "gone.js"));
  await repo.write("untracked.js", "new();\n");
  await repo.write("debug.log", "ignored\n");

  const before = Date.now();
  const started = await startPassLedger(repo.context, { pass: "review", request: REVIEW, listPasses, listTests });

  const leftOut = {
    deleted: ["gone.js"], link: ["link.js"], lockfile: ["deps/tool.lock", "package-lock.json", "yarn.lock"],
    genesis: ["genesis/stack.md"], pass: ["tests/app.test.js"], generated: ["dist/bundle.js", "vendor/lib.js"],
    empty: ["empty.txt"], binary: ["image.bin"]
  };
  assert.deepEqual(started, {
    pass: "review",
    run: "first",
    since: null,
    dropped: 0,
    fallback: false,
    total: 16,
    unread: 5,
    leftOut: Object.fromEntries(Object.entries(leftOut).map(([reason, files]) => [reason, files.length])),
    leftOutFiles: leftOut,
    text: "Listed 5 files to read for the review pass; left out 11: 1 file deleted in the session (gone.js); 1 link (link.js); " +
      "3 lockfiles (deps/tool.lock, package-lock.json, yarn.lock); 1 Genesis file (genesis/stack.md); " +
      "1 file the pass leaves out (tests/app.test.js); 2 generated or vendored files (dist/bundle.js, vendor/lib.js); " +
      "1 empty file (empty.txt); 1 binary file (image.bin). Reading starts now; name any file to add."
  });

  const ledger = await readPassLedger(repo.planFolder, "review");
  assert.deepEqual(ledger.unreadPaths, [".gitattributes", ".gitignore", "big.txt", "src/app.js", "untracked.js"]);
  assert.equal(ledger.files.has("debug.log"), false, "an ignored file is never listed");
  for (const [reason, files] of Object.entries(leftOut)) {
    for (const file of files) assert.deepEqual(ledger.files.get(file), { state: "left-out", info: reason, tick: null }, file);
  }
  const record = JSON.parse(await readFile(path.join(passLedgerFolder(repo.planFolder, "review"), "pass.json"), "utf8"));
  assert.deepEqual({ ...record, start: undefined }, { schemaVersion: 1, pass: "review", request: REVIEW, run: "first", base, since: null, start: undefined });
  assert.ok(Date.parse(record.start) >= before - 1000 && Date.parse(record.start) <= Date.now(), record.start);
  assert.equal(new Date(record.start).toISOString(), record.start);

  await assert.rejects(startPassLedger(repo.context, { pass: "review", request: REVIEW, listPasses, listTests }),
    { code: "vibe64_pass_ledger_exists" });
  assert.equal((await readPassLedger(repo.planFolder, "review")).record.start, record.start, "the running pass keeps its ledger");
});

test("another pass keeps the declared tests, and a long list names its first files and how many more", async (t) => {
  const repo = await session(t);
  await repo.write("tests/app.test.js", "test();\n");
  for (let index = 10; index < 35; index += 1) await repo.write(`empty/f${index}.txt`, "");
  repo.commit();

  const started = await startPassLedger(repo.context, { pass: "data", request: "Data pass over the whole app.", listPasses, listTests });

  assert.equal(started.unread, 1);
  assert.deepEqual(started.leftOut, { empty: 25 });
  assert.deepEqual(started.leftOutFiles.empty, Array.from({ length: 20 }, (_, index) => `empty/f${index + 10}.txt`));
  assert.equal(started.text, "Listed 1 file to read for the data pass; left out 25: 25 empty files " +
    "(empty/f10.txt, empty/f11.txt, empty/f12.txt and 22 more). Reading starts now; name any file to add.");
});
