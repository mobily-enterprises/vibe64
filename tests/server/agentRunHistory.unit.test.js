// A session's agent run gains several events every turn (Codex one at each phase change as well). Opening or
// reloading the session reads the run, so a run that kept every turn's events made each open cost the session's
// whole stored history. The run keeps its last two turns; the turns before them are in its history, which no session
// read opens, and nothing is lost.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  agentRunHistoryLines,
  agentRunRetiredEventCount,
  retireAgentRunEvents,
  splitAgentRunHistory
} from "@local/vibe64-runtime/server/agentRunHistory";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { readVibe64WorkingTurns } from "@local/vibe64-runtime/server/workingTurns";
import { publicSession } from "../../packages/vibe64-sessions/src/server/sessionResults.js";
import { IO_COUNTED, bytesRead } from "./processIo.js";

const RUN_ID = "codex_app_server";
const THREAD_ID = "thread-0001";
const AGENT_RUNS = `${path.sep}agent-runs${path.sep}`;

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "vibe64-run-history-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const systemRoot = path.join(root, "state");
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(systemRoot, "projects/example") });
  await store.createSession({ runtimeKind: "genesis", sessionId: "main" });
  const runsRoot = store.paths("main").agentRunsRoot;
  return {
    store,
    systemRoot,
    runPath: path.join(runsRoot, `${RUN_ID}.json`),
    historyPath: path.join(runsRoot, `${RUN_ID}.history.jsonl`)
  };
}

const turnId = (turn) => `turn-${String(turn).padStart(4, "0")}`;

/**
 * One Codex turn as the app-server journal writes it: claimed, provider turn active (and a phase change), completed,
 * result processed. The last turn can be left working.
 */
async function writeTurn(store, turn, { working = false } = {}) {
  const write = (event, patch = {}) => store.writeAgentRunEvent("main", RUN_ID, { event, patch });
  await write({ kind: "codex-app-server-turn-claimed", message: "" }, {
    state: "starting", outerTurnId: `outer-${turnId(turn)}`, providerThreadId: THREAD_ID, providerTurnId: "",
    pendingUserMessageClientIds: [`client-${turnId(turn)}`]
  });
  await write({ kind: "codex-app-server-turn-active" }, { state: "active", providerTurnId: turnId(turn), providerPhase: "reasoning" });
  await write({ kind: "codex-app-server-turn-active" }, { state: "active", providerPhase: "" });
  if (working) return;
  await write({ kind: "codex-app-server-turn-completed" }, { state: "completed", providerPhase: "", pendingUserMessageClientIds: [] });
  await write({
    kind: "codex-app-server-result-processed", providerThreadId: THREAD_ID, providerTurnId: turnId(turn), resultReason: "completed"
  });
}

const EVENTS_PER_TURN = 5;

/**
 * Counts what a session read reads of agent-run files, by the bytes their handles return. A file is known by what its
 * handle opened, never by the name it was opened by: the session's folder is read through its folders held open
 * (/proc/self/fd/<folder>/<name>), so the name need not say agent-runs.
 */
function countRunReads(t) {
  const counts = { bytes: 0, files: 0 };
  const originalOpen = fs.open;
  t.mock.method(fs, "open", async (...args) => {
    const handle = await originalOpen(...args);
    if ((await fs.readlink(`/proc/self/fd/${handle.fd}`)).includes(AGENT_RUNS)) {
      const readFile = handle.readFile.bind(handle);
      handle.readFile = async (...readArgs) => {
        const value = await readFile(...readArgs);
        counts.files += 1;
        counts.bytes += Buffer.byteLength(value);
        return value;
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  return {
    counts,
    restore() {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  };
}

async function readCost(t, turns) {
  const f = await fixture(t);
  for (let turn = 1; turn <= turns; turn += 1) await writeTurn(f.store, turn);
  // A fresh store, as a reload after the editor restarted: nothing is remembered from the writes.
  const reader = createVibe64SessionStore({ projectContextRoot: path.dirname(f.systemRoot), projectRuntimeRoot: path.join(f.systemRoot, "projects/example") });
  const historyBytes = await fs.stat(f.historyPath).then((stats) => stats.size, () => 0);
  const reads = countRunReads(t);
  let session;
  const started = process.hrtime.bigint();
  const readBefore = bytesRead();
  try {
    session = await reader.readSession("main");
  } finally {
    reads.restore();
  }
  const processRead = bytesRead() - readBefore;
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  const events = session.agentRuns.reduce((sum, run) => sum + run.events.length, 0);
  t.diagnostic(`${turns} stored turn(s): read ${reads.counts.files} run file(s), ${reads.counts.bytes} bytes ` +
    `(${processRead} by any read call), ${events} events, ${ms.toFixed(2)} ms; history ${historyBytes} bytes`);
  return { ...reads.counts, events, historyBytes, processRead, session };
}

test("a session read costs its run's last two turns, at 2 stored turns as at 100", IO_COUNTED, async (t) => {
  const one = await readCost(t, 1);
  const two = await readCost(t, 2);
  const hundred = await readCost(t, 100);
  assert.equal(one.events, EVENTS_PER_TURN);
  assert.deepEqual([two.files, hundred.files], [1, 1]);
  assert.equal(two.events, 2 * EVENTS_PER_TURN);
  assert.equal(hundred.events, two.events, "100 stored turns return the same two turns' events as 2 do");
  // The run also says how much of its history it wrote: a few bytes more, never a turn's worth.
  assert.ok(hundred.bytes <= two.bytes + 64, `100 stored turns read ${hundred.bytes} bytes, 2 read ${two.bytes}`);
  // Nor by any other read path (a plain readFile, a stream, a sync read): what the whole process read grows by far less
  // than the history the 98 earlier turns hold.
  assert.ok(hundred.historyBytes > 32 * 1024, `the history holds ${hundred.historyBytes} bytes`);
  assert.ok(hundred.processRead - two.processRead < 16 * 1024,
    `100 stored turns read ${hundred.processRead} bytes in all, 2 read ${two.processRead}, beside a ${hundred.historyBytes}-byte history`);
  assert.deepEqual(hundred.session.agentRuns[0].events.map((event) => event.providerTurnId).filter(Boolean), [turnId(99), turnId(100)]);
});

test("the turns before the last two move to the run's history whole and in order, and the working turn and the one just ended stay", async (t) => {
  const f = await fixture(t);
  const written = [];
  const store = {
    async writeAgentRunEvent(...args) {
      const record = await f.store.writeAgentRunEvent(...args);
      written.push(record.events.at(-1));
      return record;
    }
  };
  for (let turn = 1; turn <= 6; turn += 1) await writeTurn(store, turn, { working: turn === 6 });

  const run = (await f.store.readSession("main")).agentRuns[0];
  const historyText = await fs.readFile(f.historyPath, "utf8");
  const history = historyText.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual([...history, ...run.events], written, "every event is in the history or the run, once, in order");
  assert.equal(run.eventHistoryBytes, Buffer.byteLength(historyText));
  assert.equal(history.length, 4 * EVENTS_PER_TURN, "turns 1 to 4 are in the history");
  // Turn 5's result-processed event, which a late result of that turn finds, and turn 6 working.
  assert.equal(run.events.findLast((event) => event.kind === "codex-app-server-result-processed").providerTurnId, turnId(5));
  assert.equal(run.active, true);
  assert.equal(run.providerTurnId, turnId(6));
  // The working turn's start is the same as before the move.
  assert.deepEqual(await readVibe64WorkingTurns({ systemRoot: f.systemRoot }),
    [{ projectSlug: "example", sessionId: "main", startedAt: written.at(-3).at }]);
});

test("a history append whose run never reached the disk is cut off before the next one, so no event is there twice", async (t) => {
  const f = await fixture(t);
  for (let turn = 1; turn <= 3; turn += 1) await writeTurn(f.store, turn);
  const runBefore = await fs.readFile(f.runPath, "utf8");
  const historyBefore = await fs.readFile(f.historyPath, "utf8");
  // Turn 4 starts: its history append lands, and the power goes before its run is published.
  await writeTurn(f.store, 4);
  await fs.writeFile(f.runPath, runBefore);
  assert.ok((await fs.stat(f.historyPath)).size > Buffer.byteLength(historyBefore));

  for (let turn = 4; turn <= 5; turn += 1) await writeTurn(f.store, turn);
  const run = (await f.store.readSession("main")).agentRuns[0];
  const history = (await fs.readFile(f.historyPath, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const turns = [...history, ...run.events].filter((event) => event.kind === "codex-app-server-result-processed")
    .map((event) => event.providerTurnId);
  assert.deepEqual(turns, [1, 2, 3, 4, 5].map(turnId));
});

test("a page's session carries its runs' fields without their events", () => {
  const session = publicSession({
    sessionId: "main",
    agentRuns: [{ id: RUN_ID, active: true, state: "active", providerTurnId: turnId(1), events: [{ kind: "x", state: "active" }] }],
    backgroundTasks: [{ id: "save-work", events: [{ kind: "started" }] }]
  });
  assert.deepEqual(session.agentRuns, [{ id: RUN_ID, active: true, state: "active", providerTurnId: turnId(1) }]);
  assert.deepEqual(session.backgroundTasks[0].events, [{ kind: "started" }], "background tasks' events are shown");
  assert.equal(session.ok, true);
});

// The pure rules, with runs written by hand: a turn starts at an event in an active state that follows one that is not,
// and the history keeps the events of every turn before the last two, never more than it recorded.
const event = (state, n) => ({ kind: `event-${n}`, state });
const turnEvents = (first) => [event("starting", first), event("active", first + 1), event("completed", first + 2)];
const THREE_TURNS = [...turnEvents(0), ...turnEvents(3), ...turnEvents(6), event("starting", 9), event("active", 10)];

test("the events before a run's last two turns are counted from the start of its second-to-last turn", () => {
  assert.equal(agentRunRetiredEventCount([]), 0);
  assert.equal(agentRunRetiredEventCount(turnEvents(0)), 0, "one turn");
  assert.equal(agentRunRetiredEventCount([...turnEvents(0), ...turnEvents(3)]), 0, "two turns");
  assert.equal(agentRunRetiredEventCount([...turnEvents(0), ...turnEvents(3), event("starting", 6), event("active", 7)]), 3, "three turns, the third working");
  assert.equal(agentRunRetiredEventCount(THREE_TURNS), 6, "four turns");
  assert.equal(agentRunRetiredEventCount([event("active", 0), event("active", 1), event("completed", 2), event("active", 3), event("completed", 4)]), 0,
    "a run's first event opens its first turn: it is not a later start");
});

test("splitting a run moves its old turns after only the history it recorded, and leaves a run of two turns as it is", () => {
  const lines = agentRunHistoryLines(THREE_TURNS.slice(0, 6));
  const split = splitAgentRunHistory({ id: "run", events: THREE_TURNS }, null);
  assert.equal(split.history.toString("utf8"), lines);
  assert.deepEqual(split.record, { id: "run", events: THREE_TURNS.slice(6), eventHistoryBytes: Buffer.byteLength(lines) });
  assert.equal(splitAgentRunHistory({ events: THREE_TURNS.slice(6) }, Buffer.from("anything")), null);

  // A history longer than the run recorded holds events of an append that never reached the run: they are cut off.
  const leftover = Buffer.from("recorded\nleftover-of-a-crash\n");
  const cut = splitAgentRunHistory({ events: THREE_TURNS, eventHistoryBytes: Buffer.byteLength("recorded\n") }, leftover);
  assert.equal(cut.history.toString("utf8"), `recorded\n${lines}`);
  assert.equal(cut.record.eventHistoryBytes, cut.history.length);
  // A history shorter than recorded is kept whole, and no history or no record of one starts afresh.
  assert.equal(splitAgentRunHistory({ events: THREE_TURNS, eventHistoryBytes: 1000 }, Buffer.from("short\n")).history.toString("utf8"), `short\n${lines}`);
  assert.equal(splitAgentRunHistory({ events: THREE_TURNS, eventHistoryBytes: 5 }, null).history.toString("utf8"), lines);
  for (const eventHistoryBytes of [undefined, -4, 1.5, "x", 0]) {
    assert.equal(splitAgentRunHistory({ events: THREE_TURNS, eventHistoryBytes }, leftover).history.toString("utf8"), lines, String(eventHistoryBytes));
  }
});

test("retiring a run's old turns appends them to its history after cutting off what the run never recorded", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "vibe64-run-retire-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const historyPath = path.join(directory, "run.history.jsonl");
  const lines = agentRunHistoryLines(THREE_TURNS.slice(0, 6));

  const twoTurns = { events: THREE_TURNS.slice(6) };
  assert.equal(await retireAgentRunEvents(historyPath, twoTurns), twoTurns, "a run of two turns is returned as it is");
  await assert.rejects(fs.stat(historyPath), { code: "ENOENT" }, "and no history is made for it");

  const first = await retireAgentRunEvents(historyPath, { id: "run", events: THREE_TURNS });
  assert.deepEqual(first, { id: "run", events: THREE_TURNS.slice(6), eventHistoryBytes: Buffer.byteLength(lines) });
  assert.equal(await fs.readFile(historyPath, "utf8"), lines);

  // The same run again after a crash between the history's append and the run's publish: nothing is there twice.
  const again = await retireAgentRunEvents(historyPath, { id: "run", events: THREE_TURNS });
  assert.equal(again.eventHistoryBytes, Buffer.byteLength(lines));
  assert.equal(await fs.readFile(historyPath, "utf8"), lines);

  // A run that recorded a shorter history than the file holds: the extra bytes go, the recorded ones stay.
  await fs.writeFile(historyPath, `recorded\nleftover\n`);
  const cut = await retireAgentRunEvents(historyPath, { events: THREE_TURNS, eventHistoryBytes: Buffer.byteLength("recorded\n") });
  assert.equal(await fs.readFile(historyPath, "utf8"), `recorded\n${lines}`);
  assert.equal(cut.eventHistoryBytes, Buffer.byteLength(`recorded\n${lines}`));
});
