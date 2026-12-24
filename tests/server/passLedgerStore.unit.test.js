import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  addPassLedgerLines, appendPassTicks, createPassLedger, currentPass, passLedgerFolder, readPassLedger
} from "../../packages/vibe64-terminals/src/server/passLedger.js";

// 24 Dec 2026: a pass's file list moves out of its plan into a ledger beside it, where each tick is one appended line,
// so 20 helpers ticking at once never rewrite the plan or lose each other's ticks.
const TICKER = fileURLToPath(new URL("../fixtures/passLedgerTicker.js", import.meta.url));
const WRITERS = 20;
const PER_WRITER = 40;
const RUN = { pass: "review", request: "Review the whole app.", run: "first", base: "a".repeat(40), start: "2026-12-24T09:00:00.000Z" };

async function planFolder(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-ledger-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  return path.join(root, "plans");
}

const tick = (file, agent = "main", at = "2026-12-24T10:00:00.000Z") => ({ path: file, at, agent, transcript: `${agent}.jsonl` });

/** Runs the ticker fixture; its stdout once it exits, failing the test on any other exit. */
function ticker(args, { onReady } = {}) {
  const child = spawn(process.execPath, [TICKER, ...args], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  let ready = false;
  child.stdout.on("data", (chunk) => {
    out += chunk;
    if (!ready && out.includes("ready\n")) {
      ready = true;
      onReady?.(child);
    }
  });
  child.stderr.on("data", (chunk) => { err += chunk; });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(out) : reject(new Error(`ticker exited ${code}: ${err}`)));
  });
}

test("20 writers in their own processes tick at once, and no line is lost or broken", async (t) => {
  const folder = await planFolder(t);
  const slices = Array.from({ length: WRITERS }, (_, writer) =>
    Array.from({ length: PER_WRITER }, (__, index) => `src/w${writer}/file${index}.js`));
  await createPassLedger(folder, RUN, [
    ...slices.flat().map((file) => ({ path: file })),
    { path: "shared.js" },
    { path: "package-lock.json", state: "left-out", info: "lockfile" }
  ]);
  // This process folds the ledger before the writers start, then only what they append.
  assert.equal((await readPassLedger(folder, "review")).unread, WRITERS * PER_WRITER + 1);

  // Every writer has started and loaded the store before any writes: they all wait for one "go".
  const waiting = [];
  let release;
  const allReady = new Promise((resolve) => { release = resolve; });
  const runs = slices.map((paths, writer) => ticker(["tick", folder, "review", `helper-${writer}`, JSON.stringify(paths)], {
    onReady(child) {
      waiting.push(child);
      if (waiting.length === WRITERS) release();
    }
  }));
  await allReady;
  for (const child of waiting) child.stdin.end("go\n");
  await Promise.all(runs);

  const all = (await readFile(path.join(passLedgerFolder(folder, "review"), "ticks.tsv"), "utf8")).split("\n");
  assert.equal(all.pop(), "", "the file ends with a whole line");
  // A writer that looks at the file's last byte while another's longer append is still landing can take it for a line a
  // crash cut short and start its own on a new line: an empty line, which readers skip (24 Dec 2026, review of item 3:
  // this test failed once that way). Every other line is one whole tick.
  const lines = all.filter(Boolean);
  for (const line of lines) assert.match(line, /^(src\/w\d+\/file\d+\.js|shared\.js)\t\S+\thelper-\d+\thelper-\d+\.jsonl$/u);
  const ticked = lines.map((line) => line.split("\t")[0]).filter((file) => file !== "shared.js");
  assert.deepEqual(ticked.toSorted(), slices.flat().toSorted(), "each writer's every tick landed exactly once");

  const here = await readPassLedger(folder, "review");
  assert.deepEqual([here.read, here.unread, here.leftOut], [WRITERS * PER_WRITER + 1, 0, 1]);
  assert.deepEqual(here.unreadPaths, []);
  const firstShared = lines.find((line) => line.startsWith("shared.js\t")).split("\t");
  assert.equal(here.files.get("shared.js").tick.agent, firstShared[2], "the first tick of a path wins");
  assert.equal(here.files.get("src/w3/file7.js").tick.agent, "helper-3");

  // A new process (an editor restart) folds the files whole and reads the same state this one folded as they grew.
  const fresh = JSON.parse(await ticker(["read", folder, "review"]));
  assert.deepEqual(fresh, { ...here, files: [...here.files] });
});

test("a ledger lists each file once, keeps any path whole, and counts as it grows", async (t) => {
  const folder = await planFolder(t);
  const odd = "docs/a\tname\nwith\\breaks.md";
  await createPassLedger(folder, { ...RUN, run: "since", since: "b".repeat(40) }, [
    { path: "src/a.js", info: "1-20,40-45" },
    { path: odd },
    { path: "logo.png", state: "left-out", info: "binary" }
  ]);
  await assert.rejects(createPassLedger(folder, RUN, []), { code: "vibe64_pass_ledger_exists" });

  const added = await addPassLedgerLines(folder, "review", [{ path: "src/a.js" }, { path: "src/b.js" }, { path: "src/b.js" }, { path: odd }]);
  assert.deepEqual(added, [{ path: "src/b.js", state: "unread", info: "" }]);
  assert.deepEqual(await addPassLedgerLines(folder, "review", [{ path: "src/b.js" }]), []);

  assert.deepEqual(await appendPassTicks(folder, "review", [tick(odd), tick("logo.png"), tick("missing.js")]), [tick(odd)]);
  const ledger = await readPassLedger(folder, "review");
  assert.deepEqual([ledger.read, ledger.unread, ledger.leftOut], [1, 2, 1]);
  assert.deepEqual(ledger.unreadPaths, ["src/a.js", "src/b.js"]);
  assert.deepEqual(ledger.files.get("src/a.js"), { state: "unread", info: "1-20,40-45", tick: null });
  assert.equal(ledger.files.get(odd).tick.agent, "main");
  assert.deepEqual(ledger.record, { schemaVersion: 1, ...RUN, run: "since", since: "b".repeat(40) });
  assert.equal(await readPassLedger(folder, "review"), ledger, "unchanged files are not read again");

  const fresh = JSON.parse(await ticker(["read", folder, "review"]));
  assert.deepEqual(fresh.files, [...ledger.files]);
  assert.equal(await readPassLedger(folder, "other"), null);
});

test("the first tick wins, and ticks of unlisted or left-out paths count for nothing", async (t) => {
  const folder = await planFolder(t);
  await createPassLedger(folder, RUN, [{ path: "a.js" }, { path: "b.js" }, { path: "c.lock", state: "left-out", info: "lockfile" }]);
  const ticks = path.join(passLedgerFolder(folder, "review"), "ticks.tsv");
  await appendPassTicks(folder, "review", [tick("a.js", "helper-1")]);
  assert.deepEqual(await appendPassTicks(folder, "review", [tick("a.js", "helper-2")]), [], "an already ticked path is not appended");
  // Two writers that both saw a.js unread append it twice, and a stray writer ticks what the ledger does not list.
  await appendFile(ticks, "a.js\t2026-12-24T11:00:00.000Z\thelper-2\thelper-2.jsonl\nz.js\t2026-12-24T11:00:00.000Z\tmain\tmain.jsonl\n" +
    "c.lock\t2026-12-24T11:00:00.000Z\tmain\tmain.jsonl\n");
  const ledger = await readPassLedger(folder, "review");
  assert.equal(ledger.files.get("a.js").tick.agent, "helper-1");
  assert.equal(ledger.files.has("z.js"), false);
  assert.deepEqual([ledger.read, ledger.unread, ledger.leftOut], [1, 1, 1]);
});

test("a line a crash cut short is ignored and never swallows the next writer's line", async (t) => {
  const folder = await planFolder(t);
  await createPassLedger(folder, RUN, [{ path: "a.js" }, { path: "b.js" }]);
  const ledgerFolder = passLedgerFolder(folder, "review");
  await appendFile(path.join(ledgerFolder, "ticks.tsv"), "a.js\t2026-12-");
  await appendFile(path.join(ledgerFolder, "ledger.tsv"), "c.js\tunr");
  let ledger = await readPassLedger(folder, "review");
  assert.deepEqual([ledger.read, ledger.unread, ledger.files.size], [0, 2, 2]);

  await appendPassTicks(folder, "review", [tick("b.js")]);
  assert.deepEqual(await addPassLedgerLines(folder, "review", [{ path: "d.js" }]), [{ path: "d.js", state: "unread", info: "" }]);
  ledger = await readPassLedger(folder, "review");
  assert.deepEqual([ledger.read, ledger.unread], [1, 2]);
  assert.equal(ledger.files.get("a.js").tick, null);
  assert.deepEqual([...ledger.files.keys()], ["a.js", "b.js", "d.js"]);
  const fresh = JSON.parse(await ticker(["read", folder, "review"]));
  assert.deepEqual(fresh.files, [...ledger.files]);
});

test("a tick read before its file's listing counts once the listing is read, as a new process counts it", async (t) => {
  const folder = await planFolder(t);
  await createPassLedger(folder, RUN, [{ path: "a.js" }]);
  const ledgerFolder = passLedgerFolder(folder, "review");
  assert.equal((await readPassLedger(folder, "review")).unread, 1);
  // Another process added b.js and ticked it between this process's read of the listings and its read of the ticks.
  await appendFile(path.join(ledgerFolder, "ticks.tsv"), "b.js\t2026-12-24T11:00:00.000Z\thelper-1\thelper-1.jsonl\n");
  assert.equal((await readPassLedger(folder, "review")).read, 0);
  await appendFile(path.join(ledgerFolder, "ledger.tsv"), "b.js\tunread\t\n");
  const ledger = await readPassLedger(folder, "review");
  assert.deepEqual([ledger.read, ledger.unread], [1, 1]);
  assert.equal(ledger.files.get("b.js").tick.agent, "helper-1");
});

test("the current pass is the one started last", async (t) => {
  const folder = await planFolder(t);
  assert.equal(await currentPass(folder), null);
  await createPassLedger(folder, { ...RUN, pass: "data", start: "2026-12-24T08:00:00.000Z" }, []);
  await createPassLedger(folder, RUN, []);
  assert.equal(await currentPass(folder), "review");
  await assert.rejects(createPassLedger(folder, { ...RUN, pass: "../x" }, []), { code: "vibe64_pass_ledger_pass_invalid" });
});
