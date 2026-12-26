import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

import { createAgentCommandRepeats } from "../../packages/vibe64-terminals/src/server/agentCommandRepeats.js";
import { createRoutedTurnWakes, createServiceCommandServices } from "../../packages/vibe64-terminals/src/server/serviceCommandServices.js";
import { createServiceState } from "../../packages/vibe64-terminals/src/server/serviceState.js";

// The repeated-command count's wake (agentCommandRepeats.js), apart from agentCommandRepeats.unit.test.js only because
// that file holds a token-shaped test value, which keeps its working changes off the test machines until committed.

const MINUTE = 60_000;
const SESSION = "2026-11-26_20-00-00";
const TEST_COMMAND = "npm test -- tests/server/shop.test.js 2>&1 | tail -40";

// A loop: one command with the same input run again and again in one turn wakes the turn during it, through the
// quiet-wait watchdog's note path (quietWaitWatchdog.js), with the command, shown as the notice shows it, and its
// count. Once per command per turn, however cheap its runs.
test("the fifth identical run wakes the turn once with the command and its count; different inputs wake nothing", () => {
  const wakes = [];
  const repeats = createAgentCommandRepeats({ wake: (sessionId, message) => wakes.push({ sessionId, message }) });
  for (let run = 0; run < 4; run += 1) repeats.record(SESSION, "turn-1", "vibe64-helper check follow 41 --json", 200);
  assert.deepEqual(wakes, [], "four runs are not a loop");
  repeats.record(SESSION, "turn-1", "vibe64-helper check follow 41  --json", 200);
  assert.equal(wakes.length, 1, "the fifth run wakes the turn");
  assert.equal(wakes[0].sessionId, SESSION);
  assert.match(wakes[0].message, /`vibe64-helper check follow 41 --json` has run 5 times in this turn/u);
  for (let run = 0; run < 10; run += 1) repeats.record(SESSION, "turn-1", "vibe64-helper check follow 41 --json", 200);
  assert.equal(wakes.length, 1, "once per command per turn");
  // Different inputs are different commands: none of them ran five times.
  for (let file = 0; file < 20; file += 1) repeats.record(SESSION, "turn-1", `cat -n src/f${file}.js`, 200);
  assert.equal(wakes.length, 1);
  // A next turn counts again from nothing.
  for (let run = 0; run < 5; run += 1) repeats.record(SESSION, "turn-2", "vibe64-helper check follow 41", 200);
  assert.equal(wakes.length, 2);
  assert.match(wakes[1].message, /`vibe64-helper check follow 41` has run 5 times in this turn/u);
});

// The defect pass (26 Dec 2026): five reader helpers each ran the same command once, and the turn was told it ran one
// command five times. Each agent's runs are its own: the Main agent's (no agent named) and each helper's apart.
test("the same command run once by each of five agents is no loop; one agent running it five times still is", () => {
  const wakes = [];
  const repeats = createAgentCommandRepeats({ wake: (_sessionId, message) => wakes.push(message) });
  const notices = [];
  notices.push(repeats.record(SESSION, "turn-1", TEST_COMMAND, 2 * MINUTE));
  for (const agent of ["reader-1", "reader-2", "reader-3", "reader-4"]) {
    notices.push(repeats.record(SESSION, "turn-1", TEST_COMMAND, 2 * MINUTE, agent));
  }
  assert.deepEqual(wakes, [], "five agents running a command once each is not a loop");
  assert.deepEqual(notices.filter(Boolean), [], "nor a repeat: no agent ran it more than once");
  assert.equal(repeats.read(SESSION).repeatedMs, 0);
  assert.equal(repeats.read(SESSION).runs, 5, "every run still counts toward the turn");
  // One helper running it again and again is a loop, counted from its own first run.
  for (let run = 0; run < 4; run += 1) repeats.record(SESSION, "turn-1", TEST_COMMAND, 200, "reader-1");
  assert.equal(wakes.length, 1, "the helper's fifth run wakes the turn");
  assert.match(wakes[0], /has run 5 times in this turn/u);
  // And the Main agent's own fifth run is one too, as before.
  for (let run = 0; run < 4; run += 1) repeats.record(SESSION, "turn-1", TEST_COMMAND, 200);
  assert.equal(wakes.length, 2, "the Main agent's fifth run wakes the turn");
});

test("a fifth run that crosses the notice's line gets only the notice, not a wake as well", () => {
  const wakes = [];
  const repeats = createAgentCommandRepeats({ wake: (sessionId, message) => wakes.push(message) });
  const notices = [];
  for (let run = 0; run < 5; run += 1) notices.push(repeats.record(SESSION, "turn-1", TEST_COMMAND, 2 * MINUTE));
  assert.equal(notices.filter(Boolean).length, 1);
  assert.deepEqual(wakes, []);
});

// The catch-up review (23 Dec 2026): a cheap command's fifth run can cross the line by the turn's repeated time, which
// another command made; the notice then names that other command, so the loop is woken all the same.
test("a fifth run that crosses the line by other commands' time still wakes its loop, since the notice names another command", () => {
  const wakes = [];
  const repeats = createAgentCommandRepeats({ wake: (_sessionId, message) => wakes.push(message) });
  // Seven minutes twice: fourteen minutes of repeats, under the fifteen-minute line.
  for (let run = 0; run < 2; run += 1) assert.equal(repeats.record(SESSION, "turn-1", TEST_COMMAND, 7 * MINUTE), "");
  for (let run = 0; run < 4; run += 1) assert.equal(repeats.record(SESSION, "turn-1", "git status", 1), "");
  // The fifth git status takes a minute: the turn's repeats cross the line now, and the notice names the test command.
  const notice = repeats.record(SESSION, "turn-1", "git status", MINUTE);
  assert.match(notice, /`npm test -- tests\/server\/shop\.test\.js 2>&1 \| tail -40` has run 2 times/u);
  assert.equal(wakes.length, 1, "the loop the notice does not name is woken");
  assert.match(wakes[0], /`git status` has run 5 times in this turn/u);
});

// The terminals' command services wake a looping turn as they wake a quiet one (serviceCommandServices.js
// createRoutedTurnWakes): through the routed turn's note, Vibe64's note to Main chat for the person whose request the
// turn runs.
test("a repeated command wakes the turn through the routed turn's note, for the person whose request it runs", async () => {
  const noted = [];
  const submittedBy = { id: "person-1" };
  const { commandRepeats } = createRoutedTurnWakes({
    logger: null,
    sessionAccess: {
      sessionContext: async () => ({ session: { metadata: { assistant_routing_request: JSON.stringify({ submittedBy }) } } }),
      projectRuntimeContext: () => ({ projectSlug: "shop" })
    },
    authorize: async (actor, slug) => ({ ...actor, slug }),
    noteMainChat: async (sessionId, input, options) => { noted.push({ sessionId, input, options }); return { delivered: true }; }
  });
  for (let run = 0; run < 5; run += 1) commandRepeats.record(SESSION, "turn-1", "vibe64-helper check follow 41", 200);
  await new Promise(setImmediate);
  assert.equal(noted.length, 1, "the fifth run wakes the turn through the note");
  assert.equal(noted[0].sessionId, SESSION);
  assert.match(noted[0].input.message, /`vibe64-helper check follow 41` has run 5 times in this turn/u);
  assert.deepEqual(noted[0].options, { vibe64User: { id: "person-1", slug: "shop" } });
});

// The terminals' command services as the terminals service composes them (serviceCommandServices.js): the session command
// service counts commands in the same repeated-command count whose wake goes through the routed turn's note, and the
// quiet-wait watchdog they give Claude's conversation host notes the turn through it too. Neither falls back to its own
// default: a session command service with a count of its own summarizes nothing of these, and a watchdog of its own
// notes nobody.
test("the command services count a turn's commands in the count that wakes through the routed note, and give out that note's watchdog", async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vibe64-command-wakes-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  // A short TMPDIR of its own holds the session's temporary folder, as the other session command tests keep it.
  const editorTemp = await realpath(await mkdtemp("/tmp/v64-cw-"));
  t.after(() => rm(editorTemp, { force: true, recursive: true }));
  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = editorTemp;
  t.after(() => {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  });
  const sourceRoot = path.join(root, "sessions", "active", SESSION, "source");
  await mkdir(sourceRoot, { recursive: true });
  const descriptor = {
    metadata: { source_kind: "session_clone", source_path: sourceRoot, source_path_authority: "managed_session_source" },
    sessionId: SESSION
  };
  const rows = [];
  const store = {
    async readSessionSourceDescriptor() { return descriptor; },
    async readMetadataValue() { return ""; },
    async writeConversationSystemMessage(_sessionId, row) { rows.push(row); return { id: row.messageId, system: row }; }
  };
  const noted = [];
  const services = createServiceCommandServices({
    env: {},
    inspectAssistantAccess: async () => ({}),
    logger: silentLogger,
    stagingEnvironmentProvider: {},
    project: {
      createSessionStore: async () => store,
      async readCurrentProject() { return { slug: "shop", projectRoot: path.join(root, "project") }; },
      runInProjectContext: (_slug, operation) => operation()
    },
    projectServices: { assertOpen() {}, ensure: async () => ({}) },
    publishAgentSessionChanged: async () => {},
    publishSessionChanged: { outputTarget: async () => {} },
    recordWorkflowOutcome: async () => ({}),
    runCodexGitGatewayCommand: async () => ({}),
    savedEnvValueLinks: {},
    sendAgentMessage: async () => ({}),
    noteMainChat: async (sessionId, input) => { noted.push({ sessionId, message: input.message }); return { delivered: true }; },
    sessionAccess: {
      sessionContext: async () => ({ session: { metadata: {} } }),
      projectRuntimeContext: () => ({ projectSlug: "shop" })
    },
    state: createServiceState({ readClaudeAccountStatus: async () => ({ loggedIn: false }) }),
    workspacePreparation: {}
  });
  t.after(() => services.agentSessionCommand.closeAllForSession(SESSION));
  await services.agentSessionCommand.bindSession(SESSION, { wrapperHostDir: path.join(root, "wrappers") });

  // The watchdog Claude's conversation host is given notes the routed turn.
  await services.quietWaits.note(SESSION, "Vibe64 noticed this turn has waited 10 min on its background tasks.");
  assert.deepEqual(noted, [{ sessionId: SESSION, message: "Vibe64 noticed this turn has waited 10 min on its background tasks." }]);

  // A loop in the count wakes the routed turn through the same note.
  for (let run = 0; run < 5; run += 1) services.commandRepeats.record(SESSION, "turn-1", "vibe64-helper check follow 41", 200);
  await new Promise(setImmediate);
  assert.equal(noted.length, 2, "the fifth run wakes the turn through the routed note");
  assert.match(noted[1].message, /`vibe64-helper check follow 41` has run 5 times in this turn/u);

  // The session command service summarizes the turn from that same count.
  for (let run = 0; run < 5; run += 1) services.commandRepeats.record(SESSION, "turn-1", TEST_COMMAND, 2 * MINUTE);
  const summary = await services.agentSessionCommand.summarizeTurnCommands(SESSION);
  assert.equal(summary?.id, "vibe64-command-repeats:turn-1", "the session command service reads the count the wakes go through");
  assert.match(rows[0].text, /`npm test -- tests\/server\/shop\.test\.js 2>&1 \| tail -40` 5 times \(10 min\)/u);
});
