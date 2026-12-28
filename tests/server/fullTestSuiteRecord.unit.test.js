import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { fixture } from "../fixtures/assistantRouting.js";
import {
  readFullTestSuitePass, recordFullTestSuitePass
} from "../../packages/vibe64-terminals/src/server/fullTestSuiteRecord.js";
import { createCheckPolicy } from "../../packages/vibe64-terminals/src/server/hostChecks.js";

// When the project's full test suite (every entry of its Verification) last passed on this app: one small file of the
// project's own, beside its pass suggestions' settings, which the "Full test suite is due" reminder reads.

async function temporaryRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-full-suite-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

test("the full test suite's last pass: none when missing or unreadable, read back once recorded, never moved back in time", async (t) => {
  const root = await temporaryRoot(t);
  assert.equal(await readFullTestSuitePass(root), null, "no record yet");
  await mkdir(path.join(root, "settings"), { recursive: true });
  await writeFile(path.join(root, "settings", "full-test-suite.json"), "{ not json");
  assert.equal(await readFullTestSuitePass(root), null, "an unreadable record is none, never an error");
  await writeFile(path.join(root, "settings", "full-test-suite.json"), JSON.stringify({ schemaVersion: 1, lastPassedAt: "yesterday" }));
  assert.equal(await readFullTestSuitePass(root), null, "a time that doesn't read is none");

  await recordFullTestSuitePass(root, new Date("2026-12-08T10:00:00.000Z"));
  assert.deepEqual(await readFullTestSuitePass(root), { lastPassedAt: "2026-12-08T10:00:00.000Z" });
  await recordFullTestSuitePass(root, "2026-12-01T10:00:00.000Z");
  assert.deepEqual(await readFullTestSuitePass(root), { lastPassedAt: "2026-12-08T10:00:00.000Z" }, "an earlier pass never replaces a later one");
  // Two passes recorded at once: the later stands, whichever is written last.
  await Promise.all([recordFullTestSuitePass(root, "2026-12-09T10:00:00.000Z"), recordFullTestSuitePass(root, "2026-12-08T12:00:00.000Z")]);
  assert.deepEqual(await readFullTestSuitePass(root), { lastPassedAt: "2026-12-09T10:00:00.000Z" });
});

test("a person's whole run records the full test suite's pass only once every declared Verification entry passed on the same tree", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  const stateRoot = f.context.runtime.stateRoot;
  // The session's source, as the host's check policy reads it.
  f.context.runtime.store.readSessionSourceDescriptor = async () => ({ sessionId: "session-1", metadata: f.source.metadata });
  const verification = [{ label: "lint", argv: ["npm", "run", "lint"] }, { label: "unit", argv: ["npm", "test"] }];
  const policy = createCheckPolicy({
    project: {
      createSessionStore: async ({ sessionId }) => (sessionId === "session-1" ? f.context.runtime.store : null),
      createRuntimeWithoutSource: async () => ({ stateRoot })
    },
    stack: async () => ({ verification })
  });
  const run = (argv, exit, runId) => policy.recordWholeRun("session-1", { check: argv, command: argv.join(" "), exit, runId });

  // One entry passing is not a passing suite, nor is a failing second one.
  const lint = await run(["npm", "run", "lint"], 0, "chk_1");
  assert.match(lint.tree, /^[a-f0-9]{64}$/u, "the entry's run is recorded on the session's tree");
  assert.equal(await readFullTestSuitePass(stateRoot), null);
  await run(["npm", "test"], 1, "chk_2");
  assert.equal(await readFullTestSuitePass(stateRoot), null, "a failing entry is no pass");
  // An entry's run is a named check of no files: it stands for that check of the whole entry.
  assert.equal((await policy.namedCheckRecord("session-1", { check: ["npm", "run", "lint"], files: [] }))?.runId, "chk_1");

  // A change to the tree: the entries that passed before count for the old tree only.
  await writeFile(path.join(f.source.source, "changed.js"), "export const changed = true;\n");
  await run(["npm", "test"], 0, "chk_3");
  assert.equal(await readFullTestSuitePass(stateRoot), null, "lint passed on another tree");

  // An entry that failed on this tree stands against the others' passes.
  await run(["npm", "run", "lint"], 1, "chk_3b");
  await run(["npm", "test"], 0, "chk_3c");
  assert.equal(await readFullTestSuitePass(stateRoot), null, "lint failed on this tree");

  // Every entry passed on this tree: the suite passed.
  const before = Date.now();
  await run(["npm", "run", "lint"], 0, "chk_4");
  const recorded = await readFullTestSuitePass(stateRoot);
  assert.ok(recorded && Date.parse(recorded.lastPassedAt) >= before - 1000, JSON.stringify(recorded));

  // A Stack that declares no Verification has no suite to pass.
  const empty = createCheckPolicy({
    project: {
      createSessionStore: async () => f.context.runtime.store,
      createRuntimeWithoutSource: async () => ({ stateRoot: path.join(stateRoot, "other") })
    },
    stack: async () => ({ verification: [] })
  });
  await empty.recordWholeRun("session-1", { check: ["npm", "test"], command: "npm test", exit: 0, runId: "chk_5" });
  assert.equal(await readFullTestSuitePass(path.join(stateRoot, "other")), null);
});

test("whole runs that end at once, as checks run in parallel do, lose no record: the suite passed once every entry did", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  const stateRoot = f.context.runtime.stateRoot;
  f.context.runtime.store.readSessionSourceDescriptor = async () => ({ sessionId: "session-1", metadata: f.source.metadata });
  const verification = ["lint", "unit", "database", "browser", "public"].map((label) => ({ label, argv: ["npm", "run", label] }));
  const policy = createCheckPolicy({
    project: { createSessionStore: async () => f.context.runtime.store, createRuntimeWithoutSource: async () => ({ stateRoot }) },
    stack: async () => ({ verification })
  });
  await Promise.all(verification.map(({ label, argv }) =>
    policy.recordWholeRun("session-1", { check: argv, command: argv.join(" "), exit: 0, runId: `chk_${label}` })));
  const kept = await Promise.all(verification.map(async ({ argv }) => (await policy.namedCheckRecord("session-1", { check: argv, files: [] }))?.runId));
  assert.deepEqual(kept, verification.map(({ label }) => `chk_${label}`), "every entry's run is recorded");
  assert.ok(await readFullTestSuitePass(stateRoot), "and the suite passed");
});

// Genesis 1.12.1: a pass finishes once reviewed, and its record says whether the whole Verification held. The whole
// Verification runs only when the person asks for it (`vibe64-helper check whole`, or Passes' full test suite run): once
// it passed on the session's tree while a pass's review holds at HEAD, Vibe64 records it as the pass's `verified`, so its
// record shows "(verified at <short>)". Nothing else starts a full run.
test("the person's whole Verification passing while a pass's review holds is recorded as the pass's verified", async (t) => {
  const f = await fixture(t, { mode: "auto" }, { readyPlan: false, source: true });
  const stateRoot = f.context.runtime.stateRoot;
  f.context.runtime.store.readSessionSourceDescriptor = async () => ({ sessionId: "session-1", metadata: f.source.metadata });
  const verification = [{ label: "lint", argv: ["npm", "run", "lint"] }, { label: "unit", argv: ["npm", "test"] }];
  const head = await f.source.head();
  // Genesis's status of the open run: at Finish (step 4 of 4, its review holding at HEAD), not verified yet.
  let status = { run: { pass: "security-pass", runId: "security-pass-1" }, step: { n: 4, of: 4, name: "Finish" }, verified: false,
    head, tree: "genesis-tree-hash" };
  const steps = [];
  const passRun = {
    stateDir: () => stateRoot,
    status: async (context, input) => {
      assert.equal(context.sourceRoot, f.source.source, "Genesis is asked in the session's source");
      assert.deepEqual(input, {});
      return status;
    },
    step: async (context, input) => { steps.push(input); return {}; }
  };
  const policy = createCheckPolicy({
    project: { createSessionStore: async () => f.context.runtime.store, createRuntimeWithoutSource: async () => ({ stateRoot }) },
    stack: async () => ({ verification }),
    passRun
  });
  const run = (argv, exit, runId) => policy.recordWholeRun("session-1", { check: argv, command: argv.join(" "), exit, runId });

  await run(["npm", "run", "lint"], 0, "chk_1");
  assert.deepEqual(steps, [], "one entry is not the whole Verification");
  await run(["npm", "test"], 0, "chk_2");
  assert.deepEqual(steps, [{ step: "verified", head, tree: "genesis-tree-hash", exit: 0, ref: "chk_2" }],
    "the whole Verification passed: recorded as the pass's verified, by host:vibe64 (the adapter's), on HEAD and Genesis's tree");

  // A pass whose review doesn't hold at HEAD yet, or one already verified, records nothing; nor does no open run.
  for (const later of [{ ...status, step: { n: 3, of: 4, name: "Review" } }, { ...status, verified: true }, { run: null, queue: null }]) {
    status = later;
    steps.length = 0;
    await run(["npm", "test"], 0, "chk_3");
    assert.deepEqual(steps, [], JSON.stringify(later));
  }
});
