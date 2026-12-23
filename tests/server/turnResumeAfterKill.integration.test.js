import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assistantRoutingRequestForDisplay, assistantRoutingStatusLabel } from "@local/vibe64-runtime/shared/assistantRouting";
import { sessionAssistantWorking } from "../../packages/vibe64-terminals/src/server/serviceSessionRecords.js";
import { goalHarness } from "./claudeGoalTestHelpers.js";

// The server-level proof of what an interrupted turn does: a real Vibe64 server process whose Main chat turn is
// working is killed (SIGKILL, by its own pid), and the next server ends that turn's request with its reason, a red
// entry in the chat's history, sending nothing; the person's next message goes on as a new request in the same Claude
// conversation; and an orderly restart then keeps the state: its turn carries on, with Vibe64's note leading its
// message, told in one informational line. Claude is the goal harness's synthetic one (claudeGoalTestHelpers.js); the routing rules' other
// cases are assistantRoutingTurnResume.unit.test.js.

const SERVER = fileURLToPath(new URL("./fixtures/turnResumeServer.mjs", import.meta.url));
const NOTE = "[Vibe64 note: your previous turn was interrupted.";

/** A second server process over the harness's folder, once its Main chat turn is working. */
async function startKillableServer(t, root) {
  const output = [];
  const server = spawn(process.execPath, [SERVER, root], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  server.stdout.on("data", chunk => output.push(String(chunk)));
  server.stderr.on("data", chunk => output.push(String(chunk)));
  const exited = new Promise(resolve => server.once("exit", (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
    await exited;
  });
  const first = await Promise.race([new Promise(resolve => server.once("message", resolve)), exited]);
  assert.deepEqual(first, { working: true }, output.join(""));
  return { server, exited };
}

test("a Main chat turn whose server was killed mid-turn ends its request until the person's next message, whose turn carries on through an orderly restart", { timeout: 60_000 }, async t => {
  // This harness's server only sets the session up; the server process it starts runs the turn and is killed.
  const h = await goalHarness(t);
  const { server, exited } = await startKillableServer(t, h.root);
  server.kill("SIGKILL");
  assert.deepEqual(await exited, { code: null, signal: "SIGKILL" });
  await h.restart();

  // The Claude processes that ran the Main chat conversation (not its account or model checks).
  const starts = async () => (await h.trace()).filter(row => Array.isArray(row.args) &&
    (row.args.includes("--session-id") || row.args.includes("--resume")));
  const resumes = async () => (await h.trace()).filter(row => row.frame?.type === "user" &&
    JSON.stringify(row.frame.message.content).includes(NOTE));
  const notices = async () => (await h.store.readConversationLog("test"))
    .filter(turn => turn.system?.messageId?.startsWith("vibe64-turn-interrupted:"));
  const conversationOf = args => args[args.indexOf(args.includes("--resume") ? "--resume" : "--session-id") + 1];
  const request = async () => assistantRoutingRequestForDisplay((await h.store.readSession("test")).metadata);
  await h.inProject(async () => {
    const [killed] = await starts();
    const recovery = await h.service.recoverInterruptedTurns();
    assert.equal(recovery.ok, true, JSON.stringify({ recovery, warnings: h.warnings }));
    const [stopped] = await notices();
    assert.match(stopped.system.text,
      /^Vibe64 restarted at \d\d:\d\d UTC \(the server stopped unexpectedly\)\.\nNot resumed\.$/u);
    assert.equal(stopped.metadata.vibe64TurnInterruption.outcome, "not-resumed");
    assert.deepEqual(await resumes(), [], "nothing is sent by itself");
    assert.equal(await h.turnActive(), false);
    const ended = await request();
    assert.equal(ended.status, "complete");
    assert.equal(ended.error, "Vibe64 restarted (the server stopped unexpectedly). Send a message to go on.");
    assert.equal(sessionAssistantWorking(await h.store.readSession("test")), false, "the stopped turn is not the AI at work");

    // The person's next message goes on, as a new request, in a turn the synthetic Claude keeps working on ("Keep
    // working on …") until the orderly restart below: whether the AI is busy is its engine's. 23 Dec 2026, CI and
    // this file's checks from e4bb66a23 on: the message was "Go on with the report", which that Claude answers at
    // once, so its turn ended by itself and the restart found nothing to carry on, unless the restart came before
    // Vibe64 read that end (it did on earlier commits, and failed on d14cb9e29 too once the test took longer there).
    const next = await h.sendAsPerson({ messageId: "go-on", message: "Keep working on the report from where it stopped" });
    assert.notEqual(next.ok, false, JSON.stringify(next));
    await h.waitFor(async () => (await request())?.messageId === "go-on" && await h.turnActive(),
      async () => JSON.stringify({ trace: await h.trace(), warnings: h.warnings }));
    assert.deepEqual(await resumes(), [], "the person's own message, never a resume");
    // The same Claude conversation continues with it.
    const resumedBy = (await starts()).at(-1);
    assert.ok(resumedBy.args.includes("--resume"), JSON.stringify(resumedBy));
    assert.equal(conversationOf(resumedBy.args), conversationOf(killed.args));
    const events = h.warnings.map(record => record?.event);
    for (const event of ["vibe64.turn_resume.recovery_started", "vibe64.turn_resume.stopped", "vibe64.turn_resume.recovery_finished"]) {
      assert.ok(events.includes(event), JSON.stringify(h.warnings));
    }
    assert.equal(sessionAssistantWorking(await h.store.readSession("test")), true, "the new request's turn is the AI at work");

    // Stopped and started again at once, in order, as a release or its rollback stops it: the state is kept, so the
    // turn carries on, told in one informational line, however soon after its resume.
    assert.equal(await h.turnActive(), true, "the person's turn is still at work when the restart comes");
    await h.restart();
    assert.equal((await h.service.recoverInterruptedTurns()).ok, true, JSON.stringify(h.warnings));
    await h.waitFor(async () => (await resumes()).length === 1, async () => JSON.stringify({ notices: await notices(), warnings: h.warnings }));
    const carried = await h.waitFor(async () => (await notices()).find(turn => turn.metadata?.vibe64TurnInterruption?.cause === "restart"),
      async () => JSON.stringify({ notices: await notices(), warnings: h.warnings }));
    assert.match(carried.system.text, /^Vibe64 was restarted at \d\d:\d\d UTC; this turn carried on\.$/u);
    assert.equal(carried.metadata.vibe64TurnInterruption.outcome, "resumed");
    await h.waitFor(() => h.turnActive(), "Claude works on the turn again");
    const session = await h.store.readSession("test");
    assert.equal(assistantRoutingRequestForDisplay(session.metadata).error, undefined);
    assert.equal(sessionAssistantWorking(session), true, "the turn is the AI at work again");
    assert.equal((await notices()).length, 2, "each interruption is told once");
  });
});

test("a Main chat turn no attempt after a restart could recover stops once, saying why in red, and no later restart tries it again", { timeout: 60_000 }, async t => {
  const h = await goalHarness(t);
  const request = async () => assistantRoutingRequestForDisplay((await h.store.readSession("test")).metadata);
  const notices = async () => (await h.store.readConversationLog("test"))
    .filter(turn => turn.system?.messageId?.startsWith("vibe64-turn-interrupted:"));
  const events = name => h.warnings.filter(record => record?.event === name).length;
  await h.inProject(async () => {
    await h.routeAsSenior();
    const sent = await h.sendAsPerson({ messageId: "long-request", message: "Keep working on the report" });
    assert.notEqual(sent.ok, false, JSON.stringify(sent));
    await h.waitFor(async () => await h.turnActive() && (await request())?.delivery === "accepted", "Claude works on the delivered turn");
    // The person who sent it is removed from the project while Vibe64 restarts: no attempt can resume it as them.
    h.removeSender();
    await h.restart();
    // The recovery's one attempt fails.
    const recovery = await h.service.recoverInterruptedTurns();
    assert.equal(recovery.ok, false, JSON.stringify(recovery));
    assert.equal(recovery.results.find(result => result.chat === "main")?.stopped, true, JSON.stringify({ recovery, warnings: h.warnings }));
    const stopped = await request();
    assert.equal(stopped.status, "complete", "it no longer reads as the AI at work");
    assert.equal(stopped.error,
      "Vibe64 could not resume this turn after the restart: goal-owner can no longer use this project. Send a message to go on.");
    assert.equal(assistantRoutingStatusLabel(stopped), "Stopped before it finished.");
    const entries = await notices();
    assert.equal(entries.length, 1, JSON.stringify(entries));
    assert.match(entries[0].system.text,
      /^Vibe64 restarted at \d\d:\d\d UTC \(it was stopped and started again\)\.\nNot resumed: goal-owner can no longer use this project\.$/u);
    assert.equal(entries[0].metadata.vibe64TurnInterruption.outcome, "not-resumed");
    assert.equal(events("vibe64.turn_resume.recovery_stopped"), 1, JSON.stringify(h.warnings));
    const failures = events("vibe64.turn_resume.recovery_failed");
    // Later restarts leave it alone: no attempt, no entry and no log line of its own.
    for (let restart = 0; restart < 2; restart += 1) {
      await h.restart();
      const later = await h.service.recoverInterruptedTurns();
      assert.equal(later.ok, true, JSON.stringify({ later, warnings: h.warnings }));
      assert.equal(later.results.find(result => result.sessionId === "test")?.reason, "nothing-working", JSON.stringify(later));
    }
    assert.equal((await notices()).length, 1, "it is told once");
    assert.equal(events("vibe64.turn_resume.recovery_failed"), failures);
    assert.equal(events("vibe64.turn_resume.recovery_stopped"), 1);
  });
});
