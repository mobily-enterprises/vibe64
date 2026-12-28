import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { configurePlannedRestart, plannedRestart } from "@local/vibe64-core/server/plannedRestart";
import { createAssistantRoutingInterruptions } from "../../packages/vibe64-terminals/src/server/assistantRoutingInterruptions.js";

// A restart cuts a Main turn off while its helpers run. The run that ended keeps the background items its working line
// last showed (claudeConversationEvents.js), and the resumed turn's note names the helpers among them, to resume each by
// its id (turnInterruptions.js helpersRunningLine): after any orderly restart, and after a planned one, whose note
// leads. The routing's records, delivery and the editor's runs are the test's own.

const AT = "2026-12-23T04:18:05.000Z";
const HELPERS_LINE = "These helpers were running: a1b2 (Deslop the API). Resume each by its id with SendMessage rather " +
  "than starting it again.";
const BACKGROUND_ITEMS = Object.freeze([
  { id: "a1b2", kind: "local_agent", label: "Deslop the API", startedAt: AT, status: "running" },
  { id: "watch", kind: "local_bash", label: "Watches the build", startedAt: AT, status: "running" }
]);

/** The routing's interruptions with records that keep the resume note, and a run that ended with a restart. */
function interruptions() {
  const resumeNotes = [];
  const delivered = [];
  const records = {
    async prepareFollowup(_context, state, _stage, { resumeNote }) {
      resumeNotes.push(resumeNote);
      state.followup = { message: resumeNote };
    },
    save: async () => {},
    writeNotice: async () => {},
    currentGoal: async () => ({ goal: null }),
    waitForPerson: async () => false
  };
  const routing = createAssistantRoutingInterruptions({
    records,
    delivery: { deliver: async (sessionId) => { delivered.push(sessionId); return { delivered: true }; } },
    exclusiveAfterWrites: async () => ({}),
    serverRun: { endOf: async () => ({ cause: "restart", at: AT }), countCrashTurn: async () => {} },
    logger: silentLogger
  });
  return { delivered, resumeNotes, routing };
}

/** A Main chat request whose turn the restart cut off, and the run that ended with it, its helpers still listed. */
function cutTurn() {
  const state = { status: "working", messageId: "message-1", input: { messageId: "message-1", message: "Keep working" },
    turnId: "turn-1", serverRunId: "run-before", interruptions: [] };
  const run = { state: "interrupted", backgroundItems: BACKGROUND_ITEMS.map((item) => ({ ...item })) };
  return { state, run, context: { routingConversationId: "main" } };
}

test("a restart's resume note names the helpers the ended run had running", async () => {
  const { delivered, resumeNotes, routing } = interruptions();
  const { state, run, context } = cutTurn();
  const interruption = await routing.interruptionOf(state, run);
  assert.deepEqual(interruption.backgroundItems, run.backgroundItems, "the ended run's items reach the interruption");
  assert.equal(await routing.afterInterruption("s1", context, state, interruption), true);
  assert.equal(resumeNotes.length, 1);
  assert.ok(resumeNotes[0].endsWith(` ${HELPERS_LINE}]`), resumeNotes[0]);
  assert.deepEqual(delivered, ["s1"], "the turn was resumed");
});

/**
 * The routing's interruptions while this editor sent the turn (no earlier run ended it), with Genesis's pass runs at a
 * step the test moves (`status.step.n`), and records that keep each notice, delivery and saved error.
 */
function liveInterruptions() {
  const status = { run: { runId: "run-7", pass: "data", title: "Data pass" }, step: { n: 2 } };
  const notices = [];
  const delivered = [];
  const resumeNotes = [];
  const records = {
    async prepareFollowup(_context, state, _stage, { resumeNote }) {
      resumeNotes.push(resumeNote);
      state.followup = { message: resumeNote };
    },
    save: async () => {},
    writeNotice: async (_context, _state, notice) => { notices.push(notice); },
    currentGoal: async () => ({ goal: null }),
    waitForPerson: async () => false
  };
  const routing = createAssistantRoutingInterruptions({
    records,
    delivery: { deliver: async (sessionId) => { delivered.push(sessionId); return { delivered: true }; } },
    exclusiveAfterWrites: async () => ({}),
    serverRun: { endOf: async () => null, countCrashTurn: async () => {} },
    logger: silentLogger,
    passRun: { status: async () => structuredClone(status) }
  });
  return { status, notices, delivered, resumeNotes, routing };
}

// What JSKIT's Claude client ends a turn with when its event queue overflows (assistant-core claudeClient.js): the
// client fails, JSKIT records it as the entry's observation error and stops the engine's process, and the turn is
// interrupted with these words (claudeProcessStart.js onFailure); the run Vibe64 writes keeps both
// (claudeConversationEvents.js publishRun).
const QUEUE_LIMIT = "Claude event processing exceeded its queue limit.";
const QUEUE_LIMIT_RUN = Object.freeze({ state: "interrupted", error: QUEUE_LIMIT, observationError: QUEUE_LIMIT });

/** A request in implementation whose turn `turnId` the host cut; a pass request's when `pass`. */
function hostCutTurn(turnId, { pass = true, run = QUEUE_LIMIT_RUN } = {}) {
  const state = { status: "working", workflow: true, stage: "implementation", messageId: "message-1",
    input: { messageId: "message-1", message: "Run the Data pass" }, turnId, serverRunId: "this-run", interruptions: [],
    ...(pass ? { passRun: { pass: "data", title: "Data pass", runId: "run-7", startCommit: "abc", queueId: null, master: false } } : {}) };
  return { state, run: { ...run }, context: { routingConversationId: "" } };
}

test("a pass's turn the host cut is resumed by itself once for its run's step, with a chat notice", async () => {
  const { status, notices, delivered, resumeNotes, routing } = liveInterruptions();
  const { state, run, context } = hostCutTurn("turn-1");
  run.backgroundItems = BACKGROUND_ITEMS.map((item) => ({ ...item }));
  const interruption = await routing.interruptionOf(state, run);
  assert.equal(interruption.cause, "connection", "the host lost the engine's events, not the AI's failure");
  assert.equal(await routing.afterInterruption("s1", context, state, interruption), true);
  assert.deepEqual(delivered, ["s1"], "the turn was resumed without the person");
  assert.equal(state.status, "working", "the request stays at work");
  assert.equal(state.error, undefined);
  assert.match(resumeNotes[0], /your previous turn was interrupted\. The connection to the AI was lost at .*: Claude event processing exceeded its queue limit\./u);
  assert.ok(resumeNotes[0].includes(` ${HELPERS_LINE}]`), "it names the helpers the cut turn had running");
  assert.match(resumeNotes[0], /\[Vibe64: Continue Data pass: step 2 of 4 \(vibe64-helper pass status\)\.\]$/u);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /^The connection to the AI was lost at .*: Claude event processing exceeded its queue limit\.\nResumed after the connection to the AI was lost at /u);

  // Cut again at the same step: no loop. The turn stops for the person, as before.
  const again = hostCutTurn("turn-2");
  Object.assign(state, { turnId: "turn-2", status: "working" });
  delete state.followup;
  assert.equal(await routing.afterInterruption("s1", context, state, await routing.interruptionOf(state, again.run)), true);
  assert.deepEqual(delivered, ["s1"], "never resumed twice at one step");
  assert.match(state.error, /^The connection to the AI was lost: Claude event processing exceeded its queue limit\. Send a message to go on\.$/u);
  assert.match(notices.at(-1).text, /\nNot resumed\.$/u);

  // At the run's next step, a cut is that step's own: resumed once more.
  status.step.n = 3;
  Object.assign(state, { turnId: "turn-3", status: "working" });
  delete state.error;
  assert.equal(await routing.afterInterruption("s1", context, state,
    await routing.interruptionOf(state, hostCutTurn("turn-3").run)), true);
  assert.deepEqual(delivered, ["s1", "s1"]);
  assert.match(resumeNotes.at(-1), /step 3 of 4/u);
});

test("a pass's turn whose AI engine process died is resumed by itself too", async () => {
  const { notices, delivered, routing } = liveInterruptions();
  const { state, context } = hostCutTurn("turn-1");
  const interruption = await routing.interruptionOf(state, { state: "interrupted", error: "Claude stopped unexpectedly (exit 137)." });
  assert.equal(interruption.cause, "engine");
  assert.equal(await routing.afterInterruption("s1", context, state, interruption), true);
  assert.deepEqual(delivered, ["s1"]);
  assert.match(notices[0].text, /\nResumed after the AI engine stopped at /u);
});

test("a plain request the host cut, and a pass's turn the AI or its account ended, are not resumed", async () => {
  for (const [name, options] of [
    ["a plain request", { pass: false }],
    ["the AI's own error", { run: { state: "failed", error: "API Error: 500" } }],
    // The engine stopping the turn with a reason of its own is not the host failing.
    ["the engine's own stop", { run: { state: "interrupted", error: "Work stopped." } }]
  ]) {
    const { delivered, notices, routing } = liveInterruptions();
    const { state, run, context } = hostCutTurn("turn-1", options);
    assert.equal(await routing.afterInterruption("s1", context, state, await routing.interruptionOf(state, run)), true, name);
    assert.deepEqual(delivered, [], `${name}: nothing resumed it`);
    assert.match(state.error, /Send a message to go on\.$/u, name);
    assert.match(notices[0].text, /\nNot resumed\.$/u, name);
  }
});

// F87 (27 Dec 2026): the owner changed the signed-in Claude account while a UX pass's turn ran; JSKIT's Claude engine
// stopped the turn ("The signed-in Claude account changed.", assistant-core claudeProcess.js), and its entry read "The
// AI engine stopped at 16:18 UTC: The signed-in Claude account changed. Not resumed." until the operator wrote. An
// account change is planned and recoverable: the turn it cut is resumed by itself, once, from the session's state, as a
// restart's turn is, on the account connected now. Cut by another change after that, it stops for the person.
const ACCOUNT_CHANGED_RUN = Object.freeze({ state: "interrupted", error: "The signed-in Claude account changed." });

test("a turn an AI account change cut is resumed by itself once, recorded as the account change; cut again, it stops", async () => {
  for (const pass of [false, true]) {
    const { notices, delivered, resumeNotes, routing } = liveInterruptions();
    const { state, run, context } = hostCutTurn("turn-1", { pass, run: ACCOUNT_CHANGED_RUN });
    const interruption = await routing.interruptionOf(state, run);
    assert.equal(interruption.cause, "account-change", "recorded as the account change, not the engine's failure");
    assert.equal(await routing.afterInterruption("s1", context, state, interruption), true);
    assert.deepEqual(delivered, ["s1"], `${pass ? "a pass's" : "a plain"} turn was resumed without the person`);
    assert.equal(state.error, undefined);
    assert.deepEqual(state.interruptions.map(({ cause, resumedAt }) => [cause, Boolean(resumedAt)]), [["account-change", true]]);
    assert.match(resumeNotes[0], /^\[Vibe64 note: your previous turn was interrupted\. The AI account changed at \d\d:\d\d UTC, which stopped this turn\. Vibe64 resumed this conversation\./u);
    if (pass) assert.match(resumeNotes[0], /\[Vibe64: Continue Data pass: step 2 of 4 \(vibe64-helper pass status\)\.\]$/u);
    assert.match(notices[0].text, /^The AI account changed at \d\d:\d\d UTC, which stopped this turn\.\nResumed after the AI account changed at \d\d:\d\d UTC\.$/u);

    // The same end seen again decides nothing.
    assert.equal(await routing.afterInterruption("s1", context, state, interruption), true);
    assert.deepEqual(delivered, ["s1"]);

    // The resumed turn cut by another account change: once, so it stops for the person.
    Object.assign(state, { turnId: "turn-2", status: "working" });
    delete state.followup;
    assert.equal(await routing.afterInterruption("s1", context, state,
      await routing.interruptionOf(state, { ...ACCOUNT_CHANGED_RUN })), true);
    assert.deepEqual(delivered, ["s1"], "an account change resumes a request's turn once");
    assert.equal(state.error, "The AI account changed, which stopped this turn. Send a message to go on.");
    assert.match(notices.at(-1).text, /^The AI account changed at \d\d:\d\d UTC, which stopped this turn\.\nNot resumed\.$/u);
    assert.deepEqual(state.interruptions.map(({ cause, resumedAt }) => [cause, Boolean(resumedAt)]),
      [["account-change", true], ["account-change", false]]);
  }
});

test("a planned restart's resume note leads with the restart's own note and names the helpers running", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-routing-interruptions-"));
  const BOOT = "0b4c5e2a-1d7f-4c39-9a51-6f2b8d0e7c11";
  const restartAt = Date.parse(AT);
  try {
    const recordsRoot = path.join(root, "records");
    await mkdir(recordsRoot, { recursive: true });
    const empty = { operations: [], commands: [] };
    await writeFile(path.join(recordsRoot, "rollout-1.json"), JSON.stringify({
      schema: "vibe64.planned-restart-record.v1", id: "rollout-1", restartAt: AT,
      expiresAt: new Date(restartAt + 3 * 60_000).toISOString(), reason: "Platform update", bootId: BOOT, kind: "restart",
      state: "in-force", noticedAt: new Date(restartAt - 4 * 60_000).toISOString(), chats: [], atNotice: empty,
      stoppedAt: AT, atRestart: empty, endedAt: null, restartedAt: null
    }));
    const reader = configurePlannedRestart({ noticeFile: path.join(root, "notice.json"), recordsRoot,
      now: () => restartAt + 40_000, bootId: () => BOOT, startedAtMs: restartAt + 20_000, pollMs: 0 });
    await reader.start();
    assert.equal(reader.restartedRecord()?.state, "restarted", "this server is the restarted one");

    const { resumeNotes, routing } = interruptions();
    const { state, run, context } = cutTurn();
    assert.equal(await routing.afterInterruption("s1", context, state, await routing.interruptionOf(state, run)), true);
    assert.equal(resumeNotes.length, 1);
    assert.match(resumeNotes[0], /^\[Vibe64: Restarted at 04:18 UTC\. This was stopped: your turn\. Continue from your notes\. /u);
    assert.ok(resumeNotes[0].endsWith(` ${HELPERS_LINE}]`), resumeNotes[0]);
  } finally {
    await plannedRestart().stop();
    configurePlannedRestart({});
    await rm(root, { force: true, recursive: true });
  }
});
