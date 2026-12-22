import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { plannedRestart } from "@local/vibe64-core/server/plannedRestart";
import { PLANNED_RESTART_CANCELLED_NOTE, readBootId } from "@local/vibe64-core/server/plannedRestartNotice";
import { assistantRoutingRequestForDisplay } from "@local/vibe64-runtime/shared/assistantRouting";
import { goalHarness } from "./claudeGoalTestHelpers.js";

// A planned restart keeps the state: a turn still running at the restart is resumed once by the recovery of
// interrupted turns, with the restart's note, as the person it ran for. The notice is information only: a turn it told
// that ended before the restart (as an AI may once it has written where it is) was not stopped by it, so nothing
// resumes it, after the restart or when the restart doesn't happen; the chat hears that it didn't happen. One the
// person stopped stays stopped. The real terminals service, its planned restart reader and its recovery run here
// (claudeGoalTestHelpers.js); only Claude is synthetic, and a steer ends its turn. The reader's own rules are
// plannedRestart.unit.test.js.

// The server started again counts as the restarted one when it starts at or after a minute before the restart time,
// and every server in this process starts at the process's start: the restart time is a minute after it.
const RESTART_AT_MS = Math.round(performance.timeOrigin) + 60_000;
const RESUME_NOTE = "Vibe64: Restarted at";

/** The host gives the notice, and the server reads it now. */
async function giveNotice(h, id) {
  await writeFile(h.noticeFile, JSON.stringify({
    schema: "vibe64.planned-restart.v1",
    id,
    restartAt: new Date(RESTART_AT_MS).toISOString(),
    expiresAt: new Date(RESTART_AT_MS + 3 * 60_000).toISOString(),
    reason: "Platform update",
    bootId: readBootId()
  }));
  await plannedRestart().poll();
  assert.equal(plannedRestart().current()?.id, id, "the notice is in force");
}

/** The host removes the notice before the restart time: the restart was cancelled, and the server reads that now. */
async function cancelNotice(h) {
  await rm(h.noticeFile, { force: true });
  await plannedRestart().poll();
  assert.equal(plannedRestart().current(), null, "the notice is no longer in force");
}

/** The editor stops for the restart, and the host removes the notice as the machine comes back. */
function restartForTheNotice(h) {
  return h.restart({ beforeStart: () => rm(h.noticeFile, { force: true }) });
}

/** Each message Claude was sent, as its text. */
async function messages(h) {
  return (await h.trace()).filter(row => row.frame?.type === "user").map(row => JSON.stringify(row.frame.message.content));
}

const resumes = async h => (await messages(h)).filter(text => text.includes(RESUME_NOTE));
const carryOns = async h => (await messages(h)).filter(text => text.includes(PLANNED_RESTART_CANCELLED_NOTE));
/** The note Main chat keeps for the next message sent to it, or "". */
const waitingNote = async h => String((await h.store.readSession("test")).metadata?.main_chat_note || "");
const request = async h => assistantRoutingRequestForDisplay((await h.store.readSession("test")).metadata);
const finishedChecks = h => h.warnings.filter(record => record?.event === "vibe64.turn_resume.recovery_finished");

/** A Senior request the person sent, working in Main chat. */
async function sendWork(h, messageId) {
  const sent = await h.sendAsPerson({ messageId, message: "Keep working on the report" });
  assert.notEqual(sent.ok, false, JSON.stringify(sent));
  await h.waitFor(async () => await h.turnActive() && (await request(h))?.delivery === "accepted", "Claude works on the request");
}

/** The harness's session, its routing Senior's, on a server that has started its recovery (and so tells its chats). */
async function preparedHarness(t) {
  const h = await goalHarness(t, { plannedRestart: true });
  if (!readBootId()) return null;
  await h.inProject(async () => {
    await h.routeAsSenior();
    assert.equal((await h.service.recoverInterruptedTurns()).ok, true, JSON.stringify(h.warnings));
  });
  return h;
}

test("a turn the notice steered that ended before the restart is not resumed after it: the notice stopped nothing", { timeout: 60_000 }, async t => {
  const h = await preparedHarness(t);
  if (!h) return t.skip("this machine has no boot id, so no planned restart notice is obeyed");
  await h.inProject(async () => {
    await sendWork(h, "before-notice");
    await giveNotice(h, "steered-then-ended");
    // The note reaches the running turn, and the AI ends its turn, as it does once it has written where it is.
    await h.waitFor(async () => (await messages(h)).some(text => text.includes("this workspace restarts at")), "the turn is steered");
    await h.waitFor(() => h.warnings.some(record => record?.event === "vibe64.planned_restart.steered" && record.steered === 1),
      () => JSON.stringify(h.warnings));
    await h.waitFor(async () => !await h.turnActive() && (await request(h))?.status !== "working", "the steered turn ends");

    const ended = await request(h);
    await restartForTheNotice(h);
    const recovery = await h.service.recoverInterruptedTurns();
    assert.equal(recovery.ok, true, JSON.stringify({ recovery, warnings: h.warnings }));
    assert.deepEqual(recovery.results.map(({ chat, reason }) => ({ chat, reason })), [{ chat: undefined, reason: "nothing-working" }],
      JSON.stringify(recovery));
    assert.deepEqual(await resumes(h), [], "nothing is resumed");
    assert.equal(plannedRestart().status().restarted?.sessions, 0, "the banner says no AI picked up: the chat was only told");
    assert.equal(await h.turnActive(), false);
    assert.deepEqual([(await request(h)).status, (await request(h)).messageId], [ended.status, ended.messageId], "the request is as its turn left it");
  });
});

test("a turn the person stopped during the notice is not resumed after the restart", { timeout: 60_000 }, async t => {
  const h = await preparedHarness(t);
  if (!h) return t.skip("this machine has no boot id, so no planned restart notice is obeyed");
  await h.inProject(async () => {
    await giveNotice(h, "stopped-by-person");
    // A turn that starts in the window is led by the note, then the person stops it.
    await sendWork(h, "in-window");
    assert.ok((await messages(h)).some(text => text.includes("this workspace restarts at") && text.includes("Keep working on the report")),
      "the note leads the turn");
    await h.service.interruptAgentTurn("test", {}, h.options);
    await h.waitFor(async () => !await h.turnActive() && (await request(h))?.stopped === true, "the person's Stop ends the turn");

    await restartForTheNotice(h);
    const recovery = await h.service.recoverInterruptedTurns();
    assert.equal(recovery.ok, true, JSON.stringify({ recovery, warnings: h.warnings }));
    assert.deepEqual(finishedChecks(h).at(-1).skipped,
      [{ projectSlug: "claude-goal-restart", sessionId: "test", reason: "nothing-working" }], JSON.stringify(recovery));
    assert.deepEqual(await resumes(h), [], "nothing is resumed");
    assert.equal((await request(h)).stopped, true);
  });
});

test("a turn the notice led that was still running at the restart is resumed once, with the restart's note", { timeout: 60_000 }, async t => {
  const h = await preparedHarness(t);
  if (!h) return t.skip("this machine has no boot id, so no planned restart notice is obeyed");
  await h.inProject(async () => {
    await giveNotice(h, "running-at-restart");
    await sendWork(h, "in-window");
    await restartForTheNotice(h);
    const recovery = await h.service.recoverInterruptedTurns();
    assert.equal(recovery.ok, true, JSON.stringify({ recovery, warnings: h.warnings }));
    assert.equal(recovery.results.find(result => result.chat === "main")?.reconciled, true, JSON.stringify(recovery));
    await h.waitFor(async () => (await resumes(h)).length === 1, async () => JSON.stringify({ messages: await messages(h), warnings: h.warnings }));
    await h.waitFor(() => h.turnActive(), "Claude works on the resumed turn");
    const [resumed] = await resumes(h);
    assert.match(resumed, /Vibe64: Restarted at \d\d:\d\d UTC\. This was stopped: your turn\. Continue from your notes\./u);
    assert.equal((await request(h)).submittedBy?.username, h.actor.username, "as the person it ran for");
    assert.equal(plannedRestart().status().restarted?.sessions, 1, "the banner counts the session that picked up");
    // The recovery runs once per server: asked again, it does nothing more.
    await h.service.recoverInterruptedTurns();
    assert.equal((await resumes(h)).length, 1, "the turn is resumed once");
  });
});

// A told AI may still end its turn before the restart, as it did on 7 Dec 2026. When the restart then doesn't happen
// (the host cancels it, or it comes after the notice ran out), nothing was stopped, so nothing carries on: the chat
// hears that the restart didn't happen with its next message, as a chat the person stopped does.
test("a steered turn that ended before a restart that didn't happen is told so, and not carried on", { timeout: 60_000 }, async t => {
  const h = await preparedHarness(t);
  if (!h) return t.skip("this machine has no boot id, so no planned restart notice is obeyed");
  await h.inProject(async () => {
    await sendWork(h, "before-notice");
    await giveNotice(h, "steered-then-cancelled");
    await h.waitFor(() => h.warnings.some(record => record?.event === "vibe64.planned_restart.steered" && record.steered === 1),
      () => JSON.stringify(h.warnings));
    await h.waitFor(async () => !await h.turnActive() && (await request(h))?.status !== "working", "the steered turn ends");

    const ended = await request(h);
    await cancelNotice(h);
    await h.waitFor(async () => (await waitingNote(h)).includes(PLANNED_RESTART_CANCELLED_NOTE),
      async () => JSON.stringify({ waitingNote: await waitingNote(h), warnings: h.warnings }));
    assert.deepEqual(await carryOns(h), [], "nothing is sent");
    assert.equal(await h.turnActive(), false);
    assert.equal((await request(h)).status, ended.status, "the request is as its turn left it");
  });
});

test("a turn the person stopped is not carried on when the restart doesn't happen: the note waits for their next message", { timeout: 60_000 }, async t => {
  const h = await preparedHarness(t);
  if (!h) return t.skip("this machine has no boot id, so no planned restart notice is obeyed");
  await h.inProject(async () => {
    await giveNotice(h, "stopped-then-cancelled");
    // A turn that starts in the window is led by the note, then the person stops it.
    await sendWork(h, "in-window");
    await h.service.interruptAgentTurn("test", {}, h.options);
    await h.waitFor(async () => !await h.turnActive() && (await request(h))?.stopped === true, "the person's Stop ends the turn");

    await cancelNotice(h);
    await h.waitFor(async () => (await waitingNote(h)).includes(PLANNED_RESTART_CANCELLED_NOTE),
      async () => JSON.stringify({ waitingNote: await waitingNote(h), warnings: h.warnings }));
    assert.deepEqual(await carryOns(h), [], "nothing is sent");
    assert.equal(await h.turnActive(), false);
    assert.equal((await request(h)).stopped, true);
  });
});
