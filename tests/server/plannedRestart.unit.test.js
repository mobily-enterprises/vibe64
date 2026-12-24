import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import {
  PLANNED_SLEEP_READINESS_TOKEN,
  configurePlannedRestart,
  createPlannedRestart,
  plannedRestart
} from "@local/vibe64-core/server/plannedRestart";
import {
  CRUCIAL_OPERATIONS,
  PLANNED_RESTART_CANCELLED_NOTE,
  PLANNED_RESTART_NOTICE_FILE_SETTING,
  PLANNED_RESTART_REFUSAL_CODE,
  plannedRestartNoticeFrom,
  readBootId
} from "@local/vibe64-core/server/plannedRestartNotice";
import { VIBE64_SERVICE_DATA_ROOT_ENV } from "@local/vibe64-core/server/studioRoots";
import { configureIsolatedStudioProjectContext } from "./isolatedStudioContext.js";
import { Vibe64PlannedRestartProvider } from "@local/vibe64-core/server/Vibe64PlannedRestartProvider";
import { createCodexGitCommandService } from "@local/vibe64-terminals/server/codexGitCommand";
import { createPlannedRestartSteering } from "../../packages/vibe64-terminals/src/server/plannedRestartSteering.js";
import { Vibe64TerminalsFeature } from "../../packages/vibe64-terminals/src/server/Vibe64TerminalsFeature.js";

const BOOT = "0b4c5e2a-1d7f-4c39-9a51-6f2b8d0e7c11";
const RESTART_AT = Date.parse("2026-11-26T07:40:00.000Z");
const NOTICE = Object.freeze({
  schema: "vibe64.planned-restart.v1",
  id: "final2-rollout-1",
  restartAt: "2026-11-26T07:40:00.000Z",
  expiresAt: "2026-11-26T07:43:00.000Z",
  reason: "Platform update",
  bootId: BOOT
});

const SLEEP_NOTICE = Object.freeze({ ...NOTICE, id: "sleep-acme-0001", kind: "sleep", reason: "Unused for 30 minutes" });

function recordingLogger() {
  const warnings = [];
  const record = level => (fields, message) => {
    if (level === "warn") warnings.push({ fields, message });
  };
  return { warnings, logger: { ...silentLogger, info() {}, warn: record("warn"), error: record("error"), child: () => silentLogger } };
}

async function withNoticeFolder(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-planned-restart-"));
  try {
    return await run({ noticeFile: path.join(root, "notice.json"), recordsRoot: path.join(root, "records") });
  } finally {
    // The process's reader a test configured finishes its record writes before its folder goes.
    await plannedRestart().stop();
    configurePlannedRestart({});
    await rm(root, { force: true, recursive: true });
  }
}

// What every planned restart note asks of the AI, whatever the time.
const KEEP_WORKING = "Keep working: don't end your turn, and don't stop or skip commands, checks or subagents that " +
  "are running. Whatever still runs at the restart is stopped, and Vibe64 resumes your turn afterwards, naming what " +
  "was stopped. Don't start installs or migrations: a restart in their middle can leave them half done. Saves, " +
  "Updates, Preview starts and deploys are paused.";

const clock = (startMs) => {
  const state = { ms: startMs };
  return { now: () => state.ms, set: ms => { state.ms = ms; } };
};

/** Waits for what a reader's listeners started, bounded so a hang fails the test. */
async function until(check, label) {
  for (let tries = 0; tries < 400; tries += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test("a notice is obeyed only while valid: expired, written in another boot, or malformed, it is ignored", () => {
  const nowMs = RESTART_AT - 5 * 60_000;
  const read = (value, options = {}) => plannedRestartNoticeFrom(JSON.stringify(value), { bootId: BOOT, nowMs, ...options });
  assert.equal(read(NOTICE).notice?.id, "final2-rollout-1");
  assert.equal(read(NOTICE).notice?.reason, "Platform update");
  assert.equal(read(NOTICE, { nowMs: Date.parse(NOTICE.expiresAt) }).ignored, "it has expired");
  assert.equal(read(NOTICE, { bootId: "6c1f0d3e-0000-4000-8000-000000000000" }).ignored, "it was written during another boot of this machine");
  assert.equal(read(NOTICE, { bootId: "" }).ignored, "it was written during another boot of this machine");
  assert.match(read({ ...NOTICE, schema: "vibe64.planned-restart.v2" }).ignored, /schema/u);
  assert.match(read({ ...NOTICE, extra: true }).ignored, /exactly these fields/u);
  assert.match(read({ ...NOTICE, expiresAt: "2026-11-26T07:50:00.000Z" }).ignored, /at most 3 minutes/u);
  assert.match(read({ ...NOTICE, restartAt: "soon" }).ignored, /ISO times/u);
  assert.match(read({ ...NOTICE, id: "../x" }).ignored, /short plain name/u);
  assert.equal(plannedRestartNoticeFrom("{", { bootId: BOOT, nowMs }).ignored, "it is not JSON");
});

// A notice says its kind since planned sleeps: a restart's, or a sleep's (the host stopping its machine while unused).
// A notice written before them says none and still reads, as a restart.
test("a notice's kind is a restart or a sleep, and an old notice without one reads as a restart", () => {
  const nowMs = RESTART_AT - 60_000;
  const read = value => plannedRestartNoticeFrom(JSON.stringify(value), { bootId: BOOT, nowMs });
  assert.equal(read(NOTICE).notice?.kind, "restart");
  assert.equal(read({ ...NOTICE, kind: "restart" }).notice?.kind, "restart");
  assert.equal(read(SLEEP_NOTICE).notice?.kind, "sleep");
  assert.equal(read(SLEEP_NOTICE).notice?.restartAt, SLEEP_NOTICE.restartAt);
  assert.match(read({ ...NOTICE, kind: "nap" }).ignored, /kind/u);
  assert.match(read({ ...SLEEP_NOTICE, extra: true }).ignored, /exactly these fields/u);
});

// A sleep's notice comes only once nobody has used the workspace for 30 minutes. It refuses nothing until the host says
// its machine still takes the sleep, which the host says from its first check after the notice, seconds into the
// sleep's minute of lead, so Saves are refused for most of that minute; the moment anything keeps the workspace in use
// the host stops saying so, and nothing is refused. The AI is told nothing about a sleep.
test("a sleep's notice refuses nothing until the host is ready for it, then refuses a Save in a sleep's words; use lifts it", async () => {
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await writeFile(noticeFile, JSON.stringify(SLEEP_NOTICE));
    const host = { ready: null };
    const reader = createPlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT - 30_000, bootId: () => BOOT, pollMs: 0,
      isSleepReady: notice => host.ready === notice.id });
    await reader.start();
    assert.equal(reader.current()?.kind, "sleep");
    assert.equal(reader.refusal({ operation: "save" }), null, "not ready: nothing is refused");
    reader.beginCrucial("save").end();
    assert.equal(reader.warning(), "", "the AI hears nothing about a sleep");

    host.ready = SLEEP_NOTICE.id;
    const refused = reader.refusal({ operation: "save" });
    assert.equal(refused?.code, PLANNED_RESTART_REFUSAL_CODE);
    assert.equal(refused.message, "Save is paused: this workspace is going to sleep. Try again in a moment, and it stays awake.");
    assert.throws(() => reader.beginCrucial("save"), { code: PLANNED_RESTART_REFUSAL_CODE });
    assert.equal(reader.status().active?.kind, "sleep");

    // Someone comes back: the host's readiness clears, and the Save goes through.
    host.ready = null;
    assert.equal(reader.refusal({ operation: "save" }), null);
    reader.beginCrucial("save").end();
    await reader.stop();
  });

  // The host gives its readiness as an optional capability of the editor's terminals, which configure the reader with it;
  // without a host that stops its machine, a sleep's notice never refuses anything.
  assert.equal(Vibe64TerminalsFeature.optional.plannedSleepReadiness, PLANNED_SLEEP_READINESS_TOKEN);
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await writeFile(noticeFile, JSON.stringify(SLEEP_NOTICE));
    const reader = createPlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT - 30_000, bootId: () => BOOT, pollMs: 0 });
    await reader.start();
    assert.equal(reader.refusal({ operation: "save" }), null);
    await reader.stop();
  });
});

test("after a sleep, the record says sleep, and the banner's status gives when the workspace slept and when it woke", async () => {
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await writeFile(noticeFile, JSON.stringify(SLEEP_NOTICE));
    const before = createPlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT, bootId: () => BOOT, pollMs: 0,
      isSleepReady: () => true });
    await before.start();
    // The host stops the editor at the sleep's time; the machine comes back hours later, the notice gone.
    before.recordStop();
    await before.stop();
    await rm(noticeFile);

    const wokeAtMs = RESTART_AT + 6 * 60 * 60_000;
    const after = createPlannedRestart({ noticeFile, recordsRoot, now: () => wokeAtMs + 20_000, bootId: () => BOOT,
      startedAtMs: wokeAtMs, pollMs: 0 });
    await after.start();
    assert.deepEqual([after.restartedRecord()?.state, after.restartedRecord()?.kind], ["restarted", "sleep"]);
    const shown = after.status().restarted;
    assert.equal(shown.kind, "sleep");
    assert.equal(shown.restartedAt, new Date(RESTART_AT).toISOString());
    assert.equal(shown.backAt, new Date(wokeAtMs).toISOString());
    assert.deepEqual(shown.stopped, []);
    await after.settled();
    const record = JSON.parse(await readFile(path.join(recordsRoot, `${SLEEP_NOTICE.id}.json`), "utf8"));
    assert.deepEqual([record.kind, record.state], ["sleep", "restarted"]);
    await after.stop();
  });
});

// The host gives its readiness as the terminals feature's optional capability, and the feature's service configures the
// editor's one reader with it (service.js, servicePlannedRestart.js): the gate every crucial operation asks refuses a
// Save while the host says its machine takes the sleep, and not while it says otherwise.
// The feature's reader reads this machine's own boot id; a machine without one (not Linux) obeys no notice, so there
// nothing is refused, ready or not: the test is skipped there, and the Linux test machines' public server tests
// (`npm --prefix online run verify:public`) cover it.
const NO_BOOT_ID = !readBootId() && "this machine has no boot id, so it obeys no notice; the Linux test machines' public server tests cover this";
test("the host's readiness for a sleep reaches the editor's gate through the terminals feature", { skip: NO_BOOT_ID }, async t => {
  // The server configures the Studio project context before any feature reads it.
  await configureIsolatedStudioProjectContext({ cleanup: remove => t.after(remove) });
  const bootId = readBootId();
  for (const ready of [true, false]) {
    await withNoticeFolder(async ({ noticeFile }) => {
      const sleepAtMs = Date.now() + 60_000;
      await writeFile(noticeFile, JSON.stringify({ ...SLEEP_NOTICE, bootId,
        restartAt: new Date(sleepAtMs).toISOString(), expiresAt: new Date(sleepAtMs + 2 * 60_000).toISOString() }));
      const dependencies = {
        actionCatalogue: createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) }),
        env: {
          [VIBE64_SERVICE_DATA_ROOT_ENV]: path.join(path.dirname(noticeFile), "services"),
          [PLANNED_RESTART_NOTICE_FILE_SETTING]: noticeFile
        },
        events: { async publish(event) { return event; } },
        fastify: { addHook() {}, get() {} }, http: { router: { register() {} } },
        logger: { error() {}, info() {}, warn() {} },
        project: {
          createSessionStore() { return {}; },
          currentProjectRuntimeRoot: () => path.join(path.dirname(noticeFile), "runtime"),
          currentTargetRoot: () => path.join(path.dirname(noticeFile), "project"),
          async listPracticeProjectSlugs() { return []; },
          async listProjects() { return { ok: true, projects: [] }; },
          runInProjectContext(_slug, operation) { return operation(); }
        },
        plannedSleepReadiness: { isSleepReady: notice => ready && notice.id === SLEEP_NOTICE.id },
        uploads: { readSingleMultipartFile() {} }
      };
      const outputs = await Vibe64TerminalsFeature.setup(dependencies, { profile: "test" });
      try {
        await plannedRestart().start();
        assert.equal(plannedRestart().current()?.id, SLEEP_NOTICE.id, bootId);
        assert.equal(plannedRestart().refusal({ operation: "save" })?.code, ready ? PLANNED_RESTART_REFUSAL_CODE : undefined,
          ready ? "the host is ready: a Save is refused" : "the host is not ready: nothing is refused");
      } finally {
        await Vibe64TerminalsFeature.shutdown(dependencies, { outputs, profile: "test" });
      }
    });
  }
});

// A planned stop recorded before notices had a kind (planned sleeps) says none: after the restart it reads as one.
test("a planned stop recorded before notices had a kind reads as a restart after it", async () => {
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await mkdir(recordsRoot, { recursive: true });
    const empty = { operations: [], commands: [] };
    await writeFile(path.join(recordsRoot, `${NOTICE.id}.json`), JSON.stringify({
      schema: "vibe64.planned-restart-record.v1", id: NOTICE.id, restartAt: NOTICE.restartAt, expiresAt: NOTICE.expiresAt,
      reason: NOTICE.reason, bootId: BOOT, state: "in-force", noticedAt: new Date(RESTART_AT - 4 * 60_000).toISOString(),
      chats: [], atNotice: empty, stoppedAt: new Date(RESTART_AT).toISOString(), atRestart: empty, endedAt: null, restartedAt: null
    }));
    const after = createPlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT + 40_000, bootId: () => BOOT,
      startedAtMs: RESTART_AT + 20_000, pollMs: 0 });
    await after.start();
    assert.equal(after.restartedRecord()?.state, "restarted");
    assert.equal(after.status().restarted?.kind, "restart");
    await after.stop();
  });
});

test("an expired notice, or one from another boot, refuses nothing and is warned about once", async () => {
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    for (const [label, notice, nowMs] of [
      ["expired", NOTICE, Date.parse(NOTICE.expiresAt) + 1],
      ["another boot", { ...NOTICE, bootId: "6c1f0d3e-0000-4000-8000-000000000000" }, RESTART_AT - 60_000]
    ]) {
      await writeFile(noticeFile, JSON.stringify(notice));
      const { logger, warnings } = recordingLogger();
      const reader = createPlannedRestart({ noticeFile, recordsRoot, logger, now: () => nowMs, bootId: () => BOOT, pollMs: 0 });
      await reader.start();
      await reader.poll();
      await reader.poll();
      assert.equal(reader.current(), null, label);
      assert.equal(reader.refusal({ operation: "save" }), null, label);
      assert.equal(warnings.filter(({ fields }) => fields.event === "vibe64.planned_restart.notice_ignored").length, 1, label);
      await reader.stop();
    }
  });
});

test("while a notice is in force every crucial operation is refused naming the restart time, and allowed again after expiry", async () => {
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await writeFile(noticeFile, JSON.stringify(NOTICE));
    const time = clock(RESTART_AT - 5 * 60_000);
    const reader = createPlannedRestart({ noticeFile, recordsRoot, now: time.now, bootId: () => BOOT, pollMs: 0 });
    const events = [];
    reader.onChange(event => events.push(`${event.type}:${event.cause || ""}`));
    await reader.start();
    for (const [operation, label] of Object.entries(CRUCIAL_OPERATIONS)) {
      const refused = reader.refusal({ operation });
      assert.equal(refused?.code, PLANNED_RESTART_REFUSAL_CODE, operation);
      assert.equal(refused.restartAt, NOTICE.restartAt);
      assert.equal(refused.message, `${label} is paused: this workspace restarts at 07:40 UTC. Try again after the restart.`);
      assert.throws(() => reader.beginCrucial(operation), { code: PLANNED_RESTART_REFUSAL_CODE });
    }
    assert.equal(reader.refusal({ operation: "backup", label: "A backup" }).message.startsWith("A backup is paused"), true);
    assert.match(reader.warning(), /^Vibe64: this workspace restarts at 07:40 UTC \(in 5 minutes\)\..*Before 07:39 UTC, write one line in your plan's Progress/u);

    time.set(Date.parse(NOTICE.expiresAt));
    for (const operation of Object.keys(CRUCIAL_OPERATIONS)) assert.equal(reader.refusal({ operation }), null, operation);
    reader.beginCrucial("save").end();
    assert.equal(reader.warning(), "");
    await reader.poll();
    await reader.settled();
    assert.deepEqual(events, ["started:", "ended:expired"]);
    const record = JSON.parse(await readFile(path.join(recordsRoot, `${NOTICE.id}.json`), "utf8"));
    assert.equal(record.state, "expired");
    await reader.stop();
  });
});

// A host that stops its machine while it is unused reads the crucial operations running, with no notice in force.
test("the crucial operations running are listed with when each began, and none once they end", () => {
  const time = clock(RESTART_AT - 60 * 60_000);
  const reader = createPlannedRestart({ now: time.now });
  assert.deepEqual(reader.crucialRunning(), []);
  const save = reader.beginCrucial("save", { sessionId: "2026-11-26_06-00-00" });
  time.set(RESTART_AT - 50 * 60_000);
  assert.deepEqual(reader.crucialRunning(), [{ id: "save", startedAt: new Date(RESTART_AT - 60 * 60_000).toISOString() }]);
  save.end();
  assert.deepEqual(reader.crucialRunning(), []);
});

// The notice stays in force until it expires, up to 3 minutes after the restart's time. Its words never name a time
// that has passed: the refusal said "restarts at 07:40 UTC" at 07:42, and the AI's note "(in under a minute)" and
// "Before 07:39 UTC" (29 Nov 2026).
test("in the restart's last minute the AI's note names no passed time, and from its time every word says it is restarting now", async () => {
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await writeFile(noticeFile, JSON.stringify(NOTICE));
    const time = clock(RESTART_AT - 30_000);
    const reader = createPlannedRestart({ noticeFile, recordsRoot, now: time.now, bootId: () => BOOT, pollMs: 0 });
    await reader.start();
    assert.equal(reader.refusal({ operation: "save" }).message,
      "Save is paused: this workspace restarts at 07:40 UTC. Try again after the restart.");
    assert.equal(reader.warning(), "Vibe64: this workspace restarts at 07:40 UTC (in under a minute). " + KEEP_WORKING +
      " Write one line in your plan's Progress now: where you are and what's next. Then go on working.");

    for (const ms of [RESTART_AT, Date.parse(NOTICE.expiresAt) - 1]) {
      time.set(ms);
      const refused = reader.refusal({ operation: "save" });
      assert.equal(refused.message, "Save is paused: this workspace is restarting now. Try again in a moment.");
      assert.equal(refused.restartAt, NOTICE.restartAt);
      assert.equal(reader.refusal({ operation: "update", after: "Choose Update again after the restart." }).message,
        "Update this session is paused: this workspace is restarting now. Choose Update again after the restart.");
      assert.equal(reader.warning(), "Vibe64: this workspace is restarting now. " + KEEP_WORKING +
        " Write one line in your plan's Progress now: where you are and what's next. Then go on working.");
    }
    await reader.stop();
  });
});

// A note that said "stop long ones at a safe point and tell your subagents to wrap up" made an AI stop a plan check
// that had run 19 minutes and end its turn, 2 minutes before the restart; its turn was resumed afterwards, but the
// check's work was thrown away (7 Dec 2026). The note now keeps the AI working: the restart stops what still runs, and
// the resumed turn is told what that was. It holds only what a restart in its middle would leave half done.
test("the AI's note keeps it working through the window and asks for one line of Progress, never to stop or wrap up", async () => {
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await writeFile(noticeFile, JSON.stringify(NOTICE));
    const time = clock(RESTART_AT - 4 * 60_000);
    const reader = createPlannedRestart({ noticeFile, recordsRoot, now: time.now, bootId: () => BOOT, pollMs: 0 });
    await reader.start();
    try {
      assert.equal(reader.warning(), "Vibe64: this workspace restarts at 07:40 UTC (in 4 minutes). " + KEEP_WORKING +
        " Before 07:39 UTC, write one line in your plan's Progress: where you are and what's next. Then go on working.");
      for (const ms of [RESTART_AT - 4 * 60_000, RESTART_AT - 30_000, RESTART_AT]) {
        time.set(ms);
        const note = reader.warning();
        assert.match(note, /Keep working: don't end your turn, and don't stop or skip commands, checks or subagents that are running\./u);
        assert.match(note, /Vibe64 resumes your turn afterwards, naming what was stopped\./u);
        assert.match(note, /Don't start installs or migrations: a restart in their middle can leave them half done\./u);
        assert.match(note, /write one line in your plan's Progress/iu);
        assert.doesNotMatch(note, /stop long|wrap up|safe point|Don't start new subagents|tests, builds/iu);
      }
    } finally {
      await reader.stop();
    }
  });
});

test("a host's own operation is refused through the provider's gate in the same words", async () => {
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await writeFile(noticeFile, JSON.stringify(NOTICE));
    const reader = configurePlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT - 60_000, bootId: () => BOOT, pollMs: 0 });
    await reader.start();
    const { plannedRestart } = Vibe64PlannedRestartProvider.setup({});
    assert.deepEqual(plannedRestart.refusal({ operation: "staging-publish", typicalMs: 120_000 }), {
      code: PLANNED_RESTART_REFUSAL_CODE,
      message: "Publish to staging is paused: this workspace restarts at 07:40 UTC. Try again after the restart.",
      restartAt: NOTICE.restartAt
    });
    assert.equal(plannedRestart.status().active.id, NOTICE.id);
  });
});

test("the AI's git commit, push and rebase are refused in the window; its other Git commands are not", async () => {
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await writeFile(noticeFile, JSON.stringify(NOTICE));
    const time = clock(RESTART_AT - 60_000);
    const reader = configurePlannedRestart({ noticeFile, recordsRoot, now: time.now, bootId: () => BOOT, pollMs: 0 });
    await reader.start();
    const project = { async createSessionStore() { throw Object.assign(new Error("no session store here"), { code: "test_no_store" }); } };
    const git = createCodexGitCommandService({ env: {}, logger: silentLogger, project, runGatewayCommand: () => assert.fail("nothing runs") });
    const run = args => git.run({ command: "git", args, sessionId: "2026-11-26_07-00-00" }).catch(error => ({ ok: false, code: error.code }));
    for (const args of [["commit", "-m", "x"], ["push", "origin", "HEAD"], ["-C", ".", "rebase", "main"]]) {
      const result = await run(args);
      assert.equal(result.code, PLANNED_RESTART_REFUSAL_CODE, args.join(" "));
      assert.match(result.error, /^git (commit|push|rebase) is paused: this workspace restarts at 07:40 UTC\./u);
    }
    assert.notEqual((await run(["status"])).code, PLANNED_RESTART_REFUSAL_CODE);
    time.set(Date.parse(NOTICE.expiresAt));
    assert.notEqual((await run(["commit", "-m", "x"])).code, PLANNED_RESTART_REFUSAL_CODE);
  });
});

/** Chats as the terminals service visits them, recording each steer and note. */
function fakeChats(chats) {
  const steered = [];
  const told = [];
  async function forEachChat(visit) {
    for (const chat of chats) {
      await visit({
        ...chat,
        steer: async message => { steered.push({ key: `${chat.sessionId}/${chat.conversationId}`, message }); return "delivered"; },
        tell: async message => { told.push({ key: `${chat.sessionId}/${chat.conversationId}`, message }); }
      });
    }
  }
  return { forEachChat, steered, told };
}

const CHATS = [
  { sessionId: "s-working", conversationId: "", sessionName: "Working", running: true },
  { sessionId: "s-idle", conversationId: "", sessionName: "Idle", running: false },
  { sessionId: "s-working", conversationId: "side-1", sessionName: "Working", running: true }
];

test("a running turn is steered with Vibe64's note and an idle chat is not; when the restart doesn't happen the steered chats hear so, and nothing else happens", async () => {
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await writeFile(noticeFile, JSON.stringify(NOTICE));
    const reader = createPlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT - 4 * 60_000, bootId: () => BOOT, pollMs: 0 });
    const chats = fakeChats(CHATS);
    createPlannedRestartSteering({ reader, forEachChat: chats.forEachChat, logger: silentLogger });
    await reader.start();
    await until(() => chats.steered.length === 2, "the steers");
    assert.deepEqual(chats.steered.map(({ key }) => key), ["s-working/", "s-working/side-1"]);
    assert.match(chats.steered[0].message, /^Vibe64: this workspace restarts at 07:40 UTC \(in 4 minutes\)/u);

    // The host removes the file before the restart time: the restart was cancelled.
    await rm(noticeFile);
    await reader.poll();
    assert.equal(reader.refusal({ operation: "update" }), null);
    await until(() => chats.told.length === 2, "the told chats");
    await reader.settled();
    assert.deepEqual(chats.told, [
      { key: "s-working/", message: PLANNED_RESTART_CANCELLED_NOTE },
      { key: "s-working/side-1", message: PLANNED_RESTART_CANCELLED_NOTE }
    ]);
    const record = JSON.parse(await readFile(path.join(recordsRoot, `${NOTICE.id}.json`), "utf8"));
    assert.equal(record.state, "cancelled");
    await reader.stop();
  });
});

// A sleep tells the chats nothing, so its notice's start and end walk no chat and log nothing (before 21 Dec 2026 both
// walked every chat of every open session, and logged that the running turns were told about a restart).
test("a sleep's notice visits no chat and logs nothing as it starts and ends; a restart's still does", async () => {
  for (const [notice, visited] of [[SLEEP_NOTICE, false], [NOTICE, true]]) {
    await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
      await writeFile(noticeFile, JSON.stringify(notice));
      const reader = createPlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT - 4 * 60_000, bootId: () => BOOT, pollMs: 0 });
      const chats = fakeChats(CHATS);
      let visits = 0;
      const forEachChat = visit => {
        visits += 1;
        return chats.forEachChat(visit);
      };
      const { logger, warnings } = recordingLogger();
      createPlannedRestartSteering({ reader, forEachChat, logger });
      await reader.start();
      await rm(noticeFile);
      await reader.poll();
      await reader.settled();
      // A walk starts as the reader announces the notice's start or end (inside start() and poll(), so `visits` is
      // final by now), and logs once it has visited every chat: a restart's two walks are waited for by what they log.
      if (visited) await until(() => warnings.length >= 2, "the restart's two walks to log");
      assert.equal(visits, visited ? 2 : 0, notice.kind || "restart");
      assert.deepEqual(warnings.map(({ fields }) => fields.event), visited
        ? ["vibe64.planned_restart.steered", "vibe64.planned_restart.not_happened_told"]
        : [], notice.kind || "restart");
      await reader.stop();
    });
  }
});

test("after the restart, the session that was working resumes with what the restart stopped", async () => {
  // A command longer than the 200 characters the record once kept (29 Nov 2026): the AI's note and the banner's data
  // have all of it; the banner shows a short piece of it (vibe64PlannedRestartPresentation.js).
  const longCommand = 'f=/srv/example-app/tmp/session-link/to-agent; s=$(stat -c %Y "$f"); for i in $(seq 1 110); do ' +
    '[ "$(stat -c %Y "$f")" != "$s" ] && { echo "MESSAGE:"; cat "$f"; exit 0; }; sleep 15; done; echo "NO MESSAGE"';
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await writeFile(noticeFile, JSON.stringify(NOTICE));
    const before = createPlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT - 30_000, bootId: () => BOOT, pollMs: 0 });
    await before.start();
    before.noteTold({ sessionId: "s-working", sessionName: "Working", steered: true });
    before.trackCommand("s-working", "npm   test -- tests/server/a.test.js");
    before.trackCommand("s-working", longCommand);
    before.trackCommand("s-other", "npm run build");
    // The host stops the editor at the restart time, and removes the notice as the machine comes back.
    before.recordStop();
    await before.stop();
    await rm(noticeFile);

    const after = createPlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT + 40_000, bootId: () => BOOT,
      startedAtMs: RESTART_AT + 20_000, pollMs: 0 });
    await after.start();
    assert.equal(after.restartedRecord()?.state, "restarted");
    assert.equal(await after.resumeNote({ sessionId: "s-working" }),
      "Vibe64: Restarted at 07:39 UTC. This was stopped: your turn; the command `npm test -- tests/server/a.test.js`; " +
      `the command \`${longCommand}\`. Continue from your notes.`);
    assert.equal(await after.resumeNote({ sessionId: "s-quiet" }),
      "Vibe64: Restarted at 07:39 UTC. This was stopped: your turn. Continue from your notes.");
    assert.equal(after.refusal({ operation: "save" }), null);
    // The banner counts the sessions whose AI did pick up, never those only told (22 Dec 2026: it said four picked up
    // while none was resumed).
    assert.equal(after.status().restarted.sessions, 0, "told is not resumed");
    after.noteResumed({ sessionId: "s-working" });
    after.noteResumed({ sessionId: "s-working" });
    const shown = after.status().restarted;
    assert.equal(shown.id, NOTICE.id);
    assert.equal(shown.sessions, 1);
    assert.deepEqual(shown.stopped, [
      { label: "the command", command: "npm test -- tests/server/a.test.js", sessionName: "Working" },
      { label: "the command", command: longCommand, sessionName: "Working" },
      { label: "the command", command: "npm run build", sessionName: "" }
    ]);
    await after.stop();
  });
});

test("the stop's record stays on disk when a record write was already under way as the editor stopped", async () => {
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await writeFile(noticeFile, JSON.stringify(NOTICE));
    const before = createPlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT - 30_000, bootId: () => BOOT, pollMs: 0 });
    await before.start();
    await before.settled();
    before.trackCommand("s-working", "npm run build");
    before.noteTold({ sessionId: "s-working", sessionName: "Working", steered: true });
    // The told chat's write has begun, with its copy of the record, when the editor stops; nothing is queued after it.
    await new Promise(resolve => setImmediate(resolve));
    before.recordStop();
    await before.stop();
    const saved = JSON.parse(await readFile(path.join(recordsRoot, `${NOTICE.id}.json`), "utf8"));
    assert.equal(saved.stoppedAt, new Date(RESTART_AT - 30_000).toISOString(), "the stop's record, never the older copy");
    assert.deepEqual(saved.atRestart?.commands, [{ sessionId: "s-working", command: "npm run build" }]);
    assert.deepEqual(saved.chats.map(chat => chat.sessionId), ["s-working"]);
  });
});

test("an editor that starts again well before the restart time, the notice gone, did not restart for it: the restart didn't happen", async () => {
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await writeFile(noticeFile, JSON.stringify(NOTICE));
    const before = createPlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT - 4 * 60_000, bootId: () => BOOT, pollMs: 0 });
    await before.start();
    before.noteTold({ sessionId: "s-working", steered: true });
    before.recordStop();
    await before.stop();
    await rm(noticeFile);

    const after = createPlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT - 3 * 60_000, bootId: () => BOOT,
      startedAtMs: RESTART_AT - 3 * 60_000, pollMs: 0 });
    const ended = [];
    after.onChange(event => ended.push(event));
    await after.start();
    assert.equal(after.restartedRecord(), null);
    assert.equal(await after.resumeNote({ sessionId: "s-working" }), "", "a restart that didn't happen resumes nothing");
    assert.deepEqual(ended.map(event => [event.type, event.cause, event.record.chats.length]), [["ended", "cancelled", 1]]);
    await after.stop();
  });
});

test("an editor that starts again in the same window, the notice still there, keeps the window and what it was told", async () => {
  await withNoticeFolder(async ({ noticeFile, recordsRoot }) => {
    await writeFile(noticeFile, JSON.stringify(NOTICE));
    const before = createPlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT - 4 * 60_000, bootId: () => BOOT, pollMs: 0 });
    await before.start();
    before.noteTold({ sessionId: "s-working", steered: true });
    before.recordStop();
    await before.stop();

    const again = createPlannedRestart({ noticeFile, recordsRoot, now: () => RESTART_AT - 3 * 60_000, bootId: () => BOOT,
      startedAtMs: RESTART_AT - 3 * 60_000, pollMs: 0 });
    await again.start();
    assert.equal(again.refusal({ operation: "save" })?.code, PLANNED_RESTART_REFUSAL_CODE);
    assert.equal(again.restartedRecord(), null);
    await rm(noticeFile);
    await again.poll();
    await again.settled();
    const record = JSON.parse(await readFile(path.join(recordsRoot, `${NOTICE.id}.json`), "utf8"));
    assert.deepEqual([record.state, record.chats.map(chat => chat.sessionId)], ["cancelled", ["s-working"]]);
    await again.stop();
  });
});

test("every crucial operation the editor runs keeps its gate where it starts", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const read = file => readFile(path.join(root, file), "utf8");
  // A host's own operations: the host gates them through the provider (Vibe64PlannedRestartProvider.js).
  const hostOperations = new Set(["staging-publish", "production-deploy", "project-restore"]);
  const sites = {
    save: ["packages/vibe64-sessions/src/server/sessionWork.js", "packages/vibe64-terminals/src/server/serviceSessionWork.js"],
    update: ["packages/vibe64-sessions/src/server/sessionWork.js", "packages/vibe64-terminals/src/server/serviceSessionWork.js"],
    "workspace-preparation": ["packages/vibe64-terminals/src/server/workspaceSetupStart.js"],
    "output-prepare": ["packages/vibe64-terminals/src/server/outputTargetLaunchStart.js"],
    "project-import": ["packages/vibe64-project/src/server/service.js"],
    "project-archive": ["packages/vibe64-project/src/server/projectArchive.js"],
    "session-create": ["packages/vibe64-sessions/src/server/sessionCreation.js"],
    "session-delete": ["packages/vibe64-sessions/src/server/sessionArchive.js"],
    "env-save": ["packages/vibe64-project/src/server/service.js"],
    "git-write": ["packages/vibe64-terminals/src/server/codexGitCommand.js"]
  };
  assert.deepEqual(Object.keys(CRUCIAL_OPERATIONS).filter(operation => !hostOperations.has(operation)).sort(), Object.keys(sites).sort());
  // The gate's own call, never the operation's name alone: sessionWork.js also names "save" and "update" in its work
  // records and types, so a check of the bare name still passed with their gates removed (23 Dec 2026).
  const gate = operation => new RegExp(
    `(?:refuseDuringPlannedRestart|withCrucialOperation)\\(\\s*"${operation}"|\\.refusal\\(\\{\\s*operation:\\s*"${operation}"`, "u");
  for (const [operation, files] of Object.entries(sites)) {
    for (const file of files) assert.match(await read(file), gate(operation), `${operation}'s gate in ${file}`);
  }
});
