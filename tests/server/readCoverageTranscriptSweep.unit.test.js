import assert from "node:assert/strict";
import fsPromises, { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import { recordHookEvent } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverageHooks.js";
import { fileText, readEntry, readHookEvent, sourceName } from "../fixtures/editorLoadSessions.js";

// 25 Dec 2026, the editor load test at 10 busy sessions (editorLoad.unit.test.js): the editor spent a quarter of its
// CPU in read coverage's refresh, which stat'ed each of a session's 2,001 transcripts and built two strings of all their
// cursors at every tick, though one helper's transcript had grown. Once the session's hooks record its reads, a query
// stats the transcripts its hooks named since the last one, those that grew lately and those new to it; the others are
// swept once a minute. Its cost follows what the helpers did, not how many helpers the session ever had. A session whose
// hooks recorded nothing still has every transcript read at each query (readCoverage.test.js).

// The transcripts' lstat calls while `counted.root` is set, through read coverage's own fs/promises calls.
const counted = { root: "", stats: 0 };
const { lstat: realLstat } = fsPromises;
fsPromises.lstat = async (file, ...rest) => {
  if (counted.root && typeof file === "string" && file.startsWith(counted.root) && file.endsWith(".jsonl")) counted.stats += 1;
  return realLstat(file, ...rest);
};
syncBuiltinESMExports();

/** A session whose Main chat has `helpers` helper transcripts, each its brief, indexed once. */
async function session(t, helpers) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-coverage-sweep-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  await mkdir(path.join(source, "src"), { recursive: true });
  for (let index = 0; index < 4; index += 1) await writeFile(path.join(source, sourceName(index)), fileText(sourceName(index)));
  const transcripts = path.join(root, "claude");
  const main = path.join(transcripts, "main.jsonl");
  const subagents = path.join(transcripts, "main", "subagents");
  await mkdir(subagents, { recursive: true });
  const brief = JSON.stringify({ type: "user", message: { role: "user", content: "Read your part." } }) + "\n";
  await writeFile(main, brief);
  const helperFile = (index) => path.join(subagents, `agent-h${index}.jsonl`);
  const listed = Array.from({ length: helpers }, (_, index) => helperFile(index));
  await Promise.all(listed.map((file) => writeFile(file, brief)));
  const state = path.join(root, "state");
  const clock = { now: Date.parse("2026-12-25T09:00:00.000Z") };
  const coverage = createReadCoverage({ sourceRoot: source, connectedRoots: [], transcripts: async () => ({ main: [main], helpers: [...listed] }),
    stateDirectory: state, resolveTurn: async () => null, now: () => clock.now });
  await coverage.readsOf({ files: [] });
  /** The query's reads of `name`, and how many transcripts it stat'ed. */
  const query = async (name) => {
    counted.root = transcripts;
    counted.stats = 0;
    try {
      const { files } = await coverage.readsOf({ files: [name] });
      return { reads: files.get(name)?.length || 0, stats: counted.stats };
    } finally {
      counted.root = "";
    }
  };
  /** A helper's Read of `name`: its transcript's record, and its hook's unless `hook` is false. */
  const read = async (helper, name, { hook = true } = {}) => {
    await appendFile(helperFile(helper), readEntry(source, name, `toolu_${helper}_${name}`));
    if (hook) await recordHookEvent({ directory: state, sourceRoot: source, ...readHookEvent(main, `h${helper}`, source, name) });
  };
  return { clock, query, read, listed, helperFile, brief, coverage };
}

test("a tick after a helper's hooked read stats as many transcripts at 2,000 helpers as at 20", async (t) => {
  const counts = {};
  for (const helpers of [20, 2000]) {
    const s = await session(t, helpers);
    await s.read(3, sourceName(1));
    const after = await s.query(sourceName(1));
    assert.ok(after.reads >= 1, `${helpers} helpers: the hooked read counts at once`);
    counts[helpers] = after.stats;
  }
  t.diagnostic(`transcripts stat'ed by a query after one hooked read: ${JSON.stringify(counts)}`);
  assert.equal(counts[2000], counts[20]);
  assert.ok(counts[2000] <= 3, `${counts[2000]} transcripts stat'ed`);
});

test("a transcript that grew without a hook is read by the next sweep, and a newly listed one at once", async (t) => {
  const s = await session(t, 50);
  // The session's hooks record its reads.
  await s.read(1, sourceName(0));
  await s.query(sourceName(0));
  await s.read(7, sourceName(2), { hook: false });
  s.clock.now += 61_000;
  assert.ok((await s.query(sourceName(2))).reads >= 1, "the minute's sweep reads the grown transcript");
  await writeFile(s.helperFile(50), s.brief);
  s.listed.push(s.helperFile(50));
  await s.read(50, sourceName(3), { hook: false });
  assert.ok((await s.query(sourceName(3))).reads >= 1, "a transcript new to the index is read at once, with no sweep");
});

// A pass's tick with no files named asks which files were read since the run started (passLedgerCommands.js), rather
// than paging Genesis's unread list 50 at a time.
test("filesRead lists by name the source's files some read reached in the window, and none before it", async (t) => {
  const s = await session(t, 1);
  await s.read(0, sourceName(0));
  await s.read(0, sourceName(2));
  assert.deepEqual((await s.coverage.filesRead({ since: { time: "2000-01-01T00:00:00.000Z" } })).sort(), [sourceName(0), sourceName(2)].sort());
  assert.deepEqual(await s.coverage.filesRead({ since: { time: "2999-01-01T00:00:00.000Z" } }), []);
});
