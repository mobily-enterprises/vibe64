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
const HELPERS_LINE = "These helpers were running: a1b2 (Deslop the API). Resume each by its id with SendMessage, keeping " +
  "its \"Deep run:\" line, rather than starting it again.";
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
