// What JSKIT's goal read costs a turn's start (item 20 of the editor plan of 25 Dec 2026; JSKIT is changed in JSKIT, so
// this measures and asserts only that the measurement ran). A turn's delivery reads the conversation's goal between
// "deliver-validated" and "selection-saved" (assistantRoutingDelivery.js, records.currentGoal), which on Claude Code is
// JSKIT's readClaudeHistory over the conversation's native transcript (@jskit-ai/assistant-core
// src/server/conversation/claudeHistory.js). A live conversation keeps the parsed history (ownClaudeHistory) and
// extends it from the bytes appended since; ten minutes after its last read with no turn running it lets it go
// (OWNED_HISTORY_IDLE_MS), and the next read parses the whole transcript from byte 0. Here, at 1 MB and at 400 MB of
// native history: the goal read after that release and while held (one turn appended), and a turn's start through
// routing with each (editorLoadSessions.js's transcript, the routing fixture's fake engine with JSKIT's real read).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import { readClaudeHistory } from "@jskit-ai/assistant-core/server/claude-history";
import { fixture } from "../fixtures/assistantRouting.js";
import { appendMainTurn, claudeProjectFolder, writeMainTranscript } from "../fixtures/editorLoadSessions.js";

const CONVERSATION = "00000000-0000-4000-8000-00000000c0de";
const SIZES = Object.freeze([["1 MB", 1024 * 1024], ["400 MB", 400 * 1024 * 1024]]);
// The state a live conversation owns (JSKIT's createClaudeHistoryState; a release sets it to null and the next read
// makes a new one), which a read extends.
const releasedState = () => ({ path: "", value: null, reading: null, projection: null });

const roots = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true, maxRetries: 5 }))));

/** One goal read: its time, CPU and the bytes it parsed (from where the state's parsed prefix ended to the file's end). */
async function goalRead(options, state) {
  const from = state.value?.offset ?? 0;
  const cpu = process.cpuUsage();
  const began = performance.now();
  const history = await readClaudeHistory({ ...options, history: state });
  const ms = Math.round(performance.now() - began);
  const used = process.cpuUsage(cpu);
  return { ms, cpuMs: Math.round((used.user + used.system) / 1000), bytes: state.value.offset - from, goal: history.goal?.status || null };
}

for (const [label, bytes] of SIZES) {
  test(`JSKIT's goal read and a turn's start at ${label} of native history, after its idle release and while held`, { timeout: 120_000 }, async (t) => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vibe64-history-read-")));
    roots.push(root);
    const workdir = path.join(root, "source");
    await mkdir(workdir);
    const configRoot = path.join(root, "claude");
    const file = path.join(await claudeProjectFolder(configRoot, workdir), `${CONVERSATION}.jsonl`);
    const { size, turns } = await writeMainTranscript(file, bytes, workdir);
    const options = { configRoot, workdir, conversationId: CONVERSATION };

    const state = releasedState();
    const released = await goalRead(options, state);
    const appended = await appendMainTurn(file, turns, workdir);
    const held = await goalRead(options, state);

    // A turn's start through routing, its goal read JSKIT's: first with the history let go, then held after a turn.
    const f = await fixture(t, { mode: "senior" }, { readyPlan: false });
    const starts = [];
    f.service = f.restart({ onTiming: ({ stages }) => starts.push(stages["selection-saved"] - stages["deliver-validated"]) });
    let turnState = releasedState();
    f.agent.readGoal = async () => {
      await readClaudeHistory({ ...options, history: turnState });
      return { goal: null };
    };
    const turn = async (index) => {
      await f.service.send("session-1", { messageId: `turn-${index}`, message: `Go on with item ${index}.`, submissionKind: "send" }, f.context);
      await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: f.state()?.turnId || "" } } }, f.context);
    };
    await turn(1);
    await appendMainTurn(file, turns + 1, workdir);
    await turn(2);
    turnState = releasedState();
    await appendMainTurn(file, turns + 2, workdir);
    await turn(3);
    const [releasedStart, heldStart, releasedAgain] = starts;
    const share = (start) => Math.round(released.ms / Math.max(1, start) * 100);
    t.diagnostic(`${label} (${size} bytes, ${turns} turns): goal read after release ${released.ms} ms, ${released.cpuMs} ms CPU, ` +
      `${released.bytes} bytes parsed; held ${held.ms} ms, ${held.cpuMs} ms CPU, ${held.bytes} bytes parsed (${appended} appended); ` +
      `turn start (deliver-validated to selection-saved) after release ${releasedStart} and ${releasedAgain} ms, held ${heldStart} ms; ` +
      `the released goal read is about ${share(Math.max(releasedStart, releasedAgain))}% of a released turn's start`);

    assert.equal(released.bytes, size, "a read after the release parses the whole transcript");
    assert.equal(held.bytes, appended, "a held read parses only what was appended");
    assert.equal(released.goal, "active");
    assert.equal(starts.length, 3);
    for (const ms of [released.ms, held.ms, ...starts]) assert.ok(Number.isFinite(ms) && ms >= 0);
  });
}
