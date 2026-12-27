import assert from "node:assert/strict";
import test from "node:test";
import { fixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { createFakeGenesisPassRun } from "./fakeGenesisPassRun.js";
import { heldMessageWaiting } from "../../packages/vibe64-sessions/src/server/heldMessageRecords.js";
import { finish } from "../fixtures/assistantPlanFlow.js";
import { passZapClaimed, readZapRecord } from "../../packages/vibe64-terminals/src/server/passConversationZap.js";
import { NO_SERVER_RUN } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { conversationSizeWarning, zapHandover } from "../../packages/vibe64-terminals/src/shared/conversationZap.js";

// F50 (26 Dec 2026): a UX pass on a user project stopped with "this AI conversation reached 2 GB… press Zap context" and
// sat idle for an hour until a person pressed Zap context and wrote a brief to carry it on. A session whose pass run is
// open is zapped by Vibe64 itself at a turn's end (from 75% of the limit since F96, so a pass's next step never goes into the full
// conversation), and the fresh conversation gets one brief as the pass's next request, carrying the open run on.

const GB = 1024 ** 3;
const PASS_REQUEST = { messageId: "pass-1", message: "UX pass the whole app.", genesisTask: "ux-pass", submissionKind: "send" };
const CONVERSATION = "0f6c2a8e-aaaa-4bbb-8ccc-ddddeeeeffff";
const end = (state, runState = "completed") => ({ payload: { agentRun: { active: false, state: runState, providerTurnId: state.turnId } } });
// The briefs Vibe64 sent, by the line the chat shows for each (a later turn of the same request quotes the brief too).
const briefs = (f) => f.sends.filter((send) => /^Carry on .+ in a fresh conversation: this one reached /u.test(send.input.displayMessage || ""));

/**
 * A Senior chat whose UX pass request runs in a Codex conversation of `bytes`, with a routing that measures it, zaps it
 * as Zap context does (`zaps`, each answering a fresh conversation unless `zapFails` says why not), and sees a person's
 * message waiting at the size gate when `waiting.value` is set.
 */
async function passFixture(t, { bytes, serverRun, zapFails = "", source = false, files = ["src/a.js", "src/b.js"] } = {}) {
  const genesis = createFakeGenesisPassRun({ files, titles: { "ux-pass": "UX pass" } });
  const f = await fixture(t, { mode: "senior" }, { readyPlan: false, passRun: genesis, source, ...(serverRun ? { serverRun } : {}) });
  if (source) genesis.head = await f.source.head();
  Object.assign(f.metadata, {
    codex_conversation_id: CONVERSATION,
    codex_conversation_workdir: "/source/main",
    agent_identity_provider: "codex",
    agent_identity_conversation_id: CONVERSATION
  });
  const size = { bytes };
  const zaps = [];
  const measured = [];
  const waiting = { value: false };
  // While set, a zap never answers: its editor stops (a crash, a restart) before the brief.
  const hang = { value: false };
  const conversationLimit = {
    measure: async (binding, options) => { measured.push({ binding, options }); return size.bytes; },
    messageWaiting: async () => waiting.value,
    zap: async (sessionId, input, options) => {
      zaps.push({ sessionId, input, vibe64User: options.vibe64User });
      if (zapFails) return { ok: false, error: zapFails };
      if (hang.value) return new Promise(() => {});
      // As Zap context saves it: a replacement ready for the next message, which starts a fresh conversation.
      f.metadata.assistant_changeover = JSON.stringify({ replacement: { status: "ready", engineId: "codex", operationId: input.operationId, handover: zapHandover() } });
      return { ok: true, zapped: true };
    }
  };
  f.service = f.restart({ conversationLimit });
  await f.service.send("session-1", PASS_REQUEST, f.context);
  return { f, genesis, size, zaps, measured, waiting, hang, conversationLimit, store: f.context.runtime.store };
}

const notices = (f) => [...f.notices.values()].map((turn) => turn.system.text);

test("a pass stopped at 2 GB is zapped at its turn's end and carried on with exactly one brief, no person's message", async (t) => {
  const { f, zaps, measured, store } = await passFixture(t, { bytes: 2 * GB });
  const { passRun: run, submittedBy } = f.state();
  // The size watch stopped the turn at the limit; nothing is zapped while it still runs.
  await f.service.stop("session-1", f.context);
  assert.equal(zaps.length, 0, "never zapped during the turn");
  await f.service.afterTurn("session-1", end(f.state(), "interrupted"), f.context);

  assert.equal(zaps.length, 1, "zapped once, at the turn's end");
  assert.deepEqual(zaps[0].vibe64User, submittedBy, "as the person whose request the turn ran");
  assert.equal(measured.at(-1).binding.conversationId, CONVERSATION);
  assert.equal(f.sends.length, 2, "one brief after the pass's own first prompt");
  assert.equal(briefs(f).length, 1);
  const brief = briefs(f)[0].input;
  assert.equal(brief.genesisTask, "ux-pass", "the brief renders the pass's own Genesis task, its procedure");
  assert.match(brief.message, /This AI conversation reached 2\.0 GB, so Vibe64 zapped it and this is a fresh one/u);
  assert.match(brief.message, /Carry UX pass's open run on from where it got; never start another run\. Continue UX pass: step 2 of 6 \(vibe64-helper pass status\)\./u);
  assert.match(brief.message, /vibe64-helper pass status:\nThe UX pass pass over every file, Step 2 of 6: Read\.\nLedger: 2 files, ticked 0, unread 2, left out 0\.\nUnread: src\/a\.js, src\/b\.js/u,
    "the pass's status, as vibe64-helper pass status prints it");
  assert.match(brief.message, /What the last turn was doing: Add the agreed required-field rule\./u, "the AI's last words, with no outcome reported");
  assert.match(brief.message, /This request runs a Genesis pass, with no plan: its run's steps are Genesis's/u, "the pass request's standing note");
  // The brief is the pass's next request, carrying the same run on, as the person it follows.
  const state = f.state();
  assert.notEqual(state.messageId, "pass-1");
  assert.deepEqual([state.task, state.passRun, state.planInvolved, state.workPlan], ["ux-pass", run, false, null]);
  assert.deepEqual(state.submittedBy, submittedBy);
  assert.ok(notices(f).includes("This AI conversation reached 2.0 GB, so Vibe64 zapped it and carries UX pass on in a fresh conversation. " +
    "The old one is saved, compressed, in Project files → Project Backups for 14 days. Vibe64 renews a pass's conversation by itself " +
    "between its steps from 1.5 GB, before the 2 GB limit stops a turn."), notices(f).join("\n"));
  assert.equal((await readZapRecord(store, "session-1")).status, "carried");

  // The brief's own turn ends in the fresh conversation, still measured at the limit until its next message starts one:
  // the crossing already zapped is never zapped again.
  delete f.metadata.assistant_changeover;
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(zaps.length, 1, "one zap per crossing");
  assert.equal(briefs(f).length, 1, "one brief per crossing");
});

test("past 90% of the limit a pass's next step goes to a fresh conversation, between turns, with the last turn's report", async (t) => {
  const { f, zaps } = await passFixture(t, { bytes: 1.85 * GB });
  await reportOutcome(f, "continue", { explanation: "Read src/a.js; the empty state of Projects needs a first-use line." });
  assert.equal(zaps.length, 0, "never zapped during the turn");
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(zaps.length, 1);
  assert.equal(f.sends.length, 2, "the brief goes in place of the next step, never as well as it");
  const brief = briefs(f)[0]?.input.message || "";
  assert.match(brief, /reached 1\.8 GB/u);
  assert.match(brief, /What the last turn was doing: Read src\/a\.js; the empty state of Projects needs a first-use line\./u);
  assert.doesNotMatch(f.sends.at(-1).input.message, /Continue the authorised work from its current state/u);
});

// F71 (27 Dec 2026): a whole-app UX pass zapped at 2 GB was carried on "as written": its brief quoted the pass's status
// word for word, and with its many findings the request passed Genesis's limit (genesis-compiler's requestText: the
// trimmed request's UTF-8 bytes over 64 KiB is PROMPT_REQUEST_INVALID), so the fresh conversation never got the pass's
// procedure.
const GENESIS_REQUEST_BYTES = 64 * 1024;

test("a whole-app pass's brief stays within Genesis's request limit, its status bounded with where to read the rest", async (t) => {
  const files = Array.from({ length: 6000 }, (_, i) => `src/features/area-${i % 40}/components/screens/ScreenNumber${i}Panel.vue`);
  const { f, genesis } = await passFixture(t, { bytes: 2 * GB, files });
  const why = "it is a generated screen the pass's owner regenerates from its schema, so a fix here would be overwritten; " +
    "the schema it comes from is on the ledger and its findings cover what this screen shows ".repeat(2);
  await genesis.leaveOut(f.context, { files: files.slice(0, 60), reason: why, by: "agent" });
  const summary = (n) => `Screen ${n}: the empty state says nothing of what the person can do first, the primary action sits below ` +
    "the fold at 360 px, the error after a failed save names no field and the Cancel button discards a filled form without " +
    "asking; each is fixed in the screen and its shared form, with the words people read checked against the Blueprint's terms.";
  for (let n = 1; n <= 120; n += 1) {
    await genesis.fixAdd(f.context, { summary: summary(n), tests: [`tests/client/screen${n}Empty.vitest.js`, `tests/e2e/screen${n}.spec.ts`] });
    if (n % 3 === 0) await genesis.fixDismiss(f.context, { n, reason: `${why}(finding ${n})` });
  }
  await f.service.stop("session-1", f.context);
  await f.service.afterTurn("session-1", end(f.state(), "interrupted"), f.context);

  const brief = briefs(f)[0]?.input;
  assert.ok(brief, "the pass is carried on");
  assert.equal(brief.genesisTask, "ux-pass");
  const bytes = Buffer.byteLength(brief.message.trim(), "utf8");
  assert.ok(bytes <= GENESIS_REQUEST_BYTES, `the request Genesis composes the pass's prompt from is ${bytes} bytes`);
  assert.match(brief.message, /vibe64-helper pass status:\nThe UX pass pass over every file, Step 2 of 6: Read\.\nLedger: 6000 files, ticked 0, unread 5940, left out 0, left out by the AI and waiting for the person 60\./u,
    "the status's run and ledger lines, always");
  assert.match(brief.message, /\nWaiting for the person: src\/features\/area-0\/components\/screens\/ScreenNumber0Panel\.vue \(it is a generated/u,
    "the files waiting for the person, which the AI tells them of");
  assert.match(brief.message, /\nThese wait for the person: the pass can't finish until they Leave out or Add each/u);
  assert.match(brief.message, /\nFinding 1 \(open\): Screen 1:/u, "open findings before settled ones");
  assert.doesNotMatch(brief.message, /Finding 3 \(dismissed\)/u);
  assert.match(brief.message, /\(The status is cut to fit here: \d+ lines left out, long lines shortened\. Run vibe64-helper pass status for the whole of it\.\)/u,
    "the rest is read with the command, never lost");
  assert.match(brief.message, /What the last turn was doing: /u);
});

// F96 (27 Dec 2026): a Data pass's conversation, its transcript and its helpers', grew about 10 MB a minute while its
// reviewers ran and reached 1.9 GB inside one long step: from 90% of the limit (1.8 GB) a step boundary came too late,
// and the 2 GB stop cuts a step off mid-way. Vibe64 renews a pass's conversation from 75% (1.5 GB), at the boundary
// between two steps, where no turn runs, and never during a step; the chat names the size it measured and the limits.
test("from 75% of the limit a pass is renewed between two steps, never during one, and its next step starts there", async (t) => {
  const { f, genesis, size, zaps } = await passFixture(t, { bytes: 1.4 * GB, source: true });
  await reportOutcome(f, "continue", { explanation: "Read src/a.js; its query reads every row." });
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(zaps.length, 0, "below 1.5 GB the pass's next step goes into the same conversation");
  assert.equal(f.sends.length, 2);

  // The conversation crosses 1.5 GB while the step runs: nothing is renewed during it.
  size.bytes = 1.6 * GB;
  await genesis.tick(f.context, { files: ["src/a.js", "src/b.js"], by: "host:vibe64" });
  await reportOutcome(f, "complete", { explanation: "Every file read, no finding open." });
  assert.equal(zaps.length, 0, "never renewed mid-step");
  assert.equal(f.sends.length, 2);
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: f.state().followup?.messageId || f.state().messageId, text: PASS_REQUEST.message },
    assistant: { text: "Every file read, no finding open." }, messages: [{ role: "assistant", text: "Every file read, no finding open." }] }];
  // The step's turn ends: at that boundary the conversation is renewed, and the run's next step, its Review and Deslop,
  // starts from the fresh conversation's brief.
  await f.service.afterTurn("session-1", end(f.state()), f.context);
  assert.equal(zaps.length, 1, "renewed at the step boundary");
  assert.equal(f.sends.length, 3, "one brief, never the next step into the old conversation");
  const brief = briefs(f)[0].input;
  assert.equal(brief.genesisTask, "ux-pass");
  assert.match(brief.message, /This AI conversation reached 1\.6 GB, so Vibe64 zapped it and this is a fresh one/u);
  assert.match(brief.message, /vibe64-helper pass status:\nThe UX pass pass over every file/u, "the pass's own status");
  assert.match(brief.message, /Next step: .*Vibe64 runs its Review and Deslop of the run's own changes/u);
  assert.ok(notices(f).includes("This AI conversation reached 1.6 GB, so Vibe64 zapped it and carries UX pass on in a fresh conversation. " +
    "The old one is saved, compressed, in Project files → Project Backups for 14 days. Vibe64 renews a pass's conversation by itself " +
    "between its steps from 1.5 GB, before the 2 GB limit stops a turn."), notices(f).join("\n"));

  freshConversation(f, "fresh-1");
  size.bytes = 0.1 * GB;
  await finish(f, "complete");
  assert.equal(zaps.length, 1);
  assert.match(f.sends.at(-1).input.message, /UX pass's Review and Deslop: the run read every file/u, "the next step, in the fresh conversation");
});

test("the chat's size warning names the size measured, the 2 GB limit and the size a pass is renewed from", () => {
  assert.equal(conversationSizeWarning(1.6 * GB), "This session's AI conversation is 1.6 GB. At 2 GB you'll need to press " +
    "**Zap context** to go on. Zap context starts a fresh AI conversation (your chat and files stay) and saves the old one, " +
    "compressed, in Project files → Project Backups for 14 days. Vibe64 renews a pass's conversation by itself between its " +
    "steps from 1.5 GB, before the 2 GB limit stops a turn.");
});

test("below 75% a pass goes on as before, and with no pass run open nothing is zapped at the limit", async (t) => {
  const below = await passFixture(t, { bytes: 1.4 * GB });
  await reportOutcome(below.f, "continue");
  await below.f.service.afterTurn("session-1", end(below.f.state()), below.f.context);
  assert.equal(below.zaps.length, 0);
  assert.equal(below.f.sends.length, 2, "the pass's ordinary next step");
  assert.match(below.f.sends.at(-1).input.message, /Continue the authorised work from its current state/u);

  const ended = await passFixture(t, { bytes: 2 * GB });
  await ended.genesis.abandon(ended.f.context, { pass: "ux-pass", reason: "The person ended it." });
  await ended.f.service.stop("session-1", ended.f.context);
  await ended.f.service.afterTurn("session-1", end(ended.f.state(), "interrupted"), ended.f.context);
  assert.equal(ended.zaps.length, 0, "no pass run open: the chat keeps its Zap context message for the person");
  assert.equal(ended.f.sends.length, 1);
  assert.equal(await readZapRecord(ended.store, "session-1"), null);
});

test("a zap that fails sends nothing and says why beside the Zap context message, once", async (t) => {
  const { f, zaps, store } = await passFixture(t, { bytes: 2 * GB, zapFails: "Finish the native goal before replacing its conversation." });
  await f.service.stop("session-1", f.context);
  await f.service.afterTurn("session-1", end(f.state(), "interrupted"), f.context);
  assert.equal(zaps.length, 1);
  assert.equal(f.sends.length, 1, "no brief");
  assert.ok(notices(f).includes("Vibe64 couldn't zap this AI conversation by itself to carry the pass on: Finish the native goal before " +
    "replacing its conversation. Press **Zap context** to continue in a fresh conversation."), notices(f).join("\n"));
  const record = await readZapRecord(store, "session-1");
  assert.deepEqual([record.status, record.error], ["failed", "Finish the native goal before replacing its conversation"]);
  await f.service.afterTurn("session-1", end(f.state(), "interrupted"), f.context);
  assert.equal(zaps.length, 1, "the person's Zap context is needed now: Vibe64 doesn't try again for this conversation");
});

test("a person's message waiting at the size gate carries the pass on itself: the zap goes, no brief", async (t) => {
  const { f, zaps, waiting, store } = await passFixture(t, { bytes: 2 * GB });
  waiting.value = true;
  await f.service.stop("session-1", f.context);
  await f.service.afterTurn("session-1", end(f.state(), "interrupted"), f.context);
  assert.equal(zaps.length, 1, "the zap lets their message go");
  assert.equal(briefs(f).length, 0, "no second carry-on beside theirs");
  assert.equal((await readZapRecord(store, "session-1")).status, "person");
});

test("no double zap across a restart or a second editor: the claim is in the session's store", async (t) => {
  // This editor's run is "run-now"; "run-other" is another editor still running; "run-before" ended with a restart.
  const serverRun = { ...NO_SERVER_RUN, id: "run-now", isRunning: async (id) => id === "run-other" };
  const { f, zaps, store, conversationLimit } = await passFixture(t, { bytes: 2 * GB, serverRun });
  await f.service.stop("session-1", f.context);
  await f.service.afterTurn("session-1", end(f.state(), "interrupted"), f.context);
  assert.equal(zaps.length, 1);
  const zapped = await readZapRecord(store, "session-1");

  // The next editor, after a restart, finds the conversation still at the limit (its replacement not yet started): it
  // reads the store's claim, and zaps nothing.
  delete f.metadata.assistant_changeover;
  const restarted = f.restart({ conversationLimit, serverRun: { ...serverRun, id: "run-after" } });
  // The brief's turn, stopped at the limit again before its replacement started.
  await restarted.stop("session-1", f.context);
  await restarted.afterTurn("session-1", end(f.state(), "interrupted"), f.context);
  assert.equal(zaps.length, 1, "no second zap after the restart");
  assert.equal(briefs(f).length, 1, "no second brief");

  // A claim another editor still holds is left to it; one whose editor ended before its brief is taken over with the
  // same operation id, which only finishes that zap.
  f.metadata.pass_conversation_zap = JSON.stringify({ ...zapped, status: "zapping", serverRunId: "run-other" });
  await restarted.afterTurn("session-1", end(f.state(), "interrupted"), f.context);
  assert.equal(zaps.length, 1, "another editor's claim is its own");
  f.metadata.pass_conversation_zap = JSON.stringify({ ...zapped, status: "zapping", serverRunId: "run-before" });
  await restarted.afterTurn("session-1", end(f.state(), "interrupted"), f.context);
  assert.equal(zaps.length, 2);
  assert.equal(zaps[1].input.operationId, zapped.operationId, "the same zap, finished");
});

test("a held message still waiting, whichever editor holds it, is a person's message waiting; one long settled is not", async () => {
  const entries = [];
  const store = { readMetadataValue: async () => JSON.stringify({ schemaVersion: 1, entries }) };
  assert.equal(await heldMessageWaiting(store, "session-1"), false);
  entries.push({ messageId: "sent-1", status: "not-sent", at: new Date().toISOString(), error: "Vibe64 restarted." });
  assert.equal(await heldMessageWaiting(store, "session-1"), false, "a message that ended unsent waits for nothing");
  entries.push({ messageId: "old-1", status: "waiting", at: new Date(Date.now() - 25 * 60 * 60_000).toISOString() });
  assert.equal(await heldMessageWaiting(store, "session-1"), false, "a record older than its records keep");
  entries.push({ messageId: "go-on-1", status: "waiting", at: new Date().toISOString() });
  assert.equal(await heldMessageWaiting(store, "session-1"), true);
});

/** The fresh conversation the brief's delivery started, as the AI's engine records it: a new id, the zap's replacement used. */
function freshConversation(f, conversationId) {
  delete f.metadata.assistant_changeover;
  Object.assign(f.metadata, { codex_conversation_id: conversationId, agent_identity_conversation_id: conversationId });
}

/** Waits, bounded, for what the routing does after its lock. */
async function until(condition, what) {
  for (let tries = 0; tries < 500; tries += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for ${what}.`);
}

test("a restart between the zap's claim and its brief, the session idle, is resumed at startup with exactly one brief", async (t) => {
  // The editor before is "run-before", which the restart ended; the one after it is "run-after".
  const before = { ...NO_SERVER_RUN, id: "run-before", isRunning: async () => false };
  const { f, zaps, hang, store, conversationLimit } = await passFixture(t, { bytes: 2 * GB, serverRun: before });
  hang.value = true;
  await f.service.stop("session-1", f.context);
  // The turn's end claims the zap and starts it; the editor stops before the zap answers, so no brief went.
  void f.service.afterTurn("session-1", end(f.state(), "interrupted"), f.context);
  await until(() => zaps.length === 1, "the zap to start");
  const claimed = await readZapRecord(store, "session-1");
  assert.deepEqual([claimed.status, claimed.serverRunId], ["zapping", "run-before"]);
  assert.equal(passZapClaimed({ metadata: f.metadata }), true, "startup recovery visits the session for its claim");
  assert.equal(briefs(f).length, 0);

  // Startup recovery reconciles the idle chat: the claim is taken over and its zap finished, the same operation.
  hang.value = false;
  const after = f.restart({ conversationLimit, serverRun: { ...NO_SERVER_RUN, id: "run-after", isRunning: async (id) => id === "run-after" } });
  await after.reconcile("session-1", f.context);
  assert.equal(zaps.length, 2);
  assert.equal(zaps[1].input.operationId, claimed.operationId, "the same zap, finished, never a second one");
  assert.equal(briefs(f).length, 1, "exactly one brief");
  assert.equal((await readZapRecord(store, "session-1")).status, "carried");
  assert.equal(passZapClaimed({ metadata: f.metadata }), false);
  await after.reconcile("session-1", f.context);
  assert.equal(zaps.length, 2);
  assert.equal(briefs(f).length, 1, "a later reconcile sends nothing more");
});

test("past 90% a pass's Review and Deslop, and its final check, are held back: the zap and one brief carry the pass on", async (t) => {
  const { f, genesis, size, zaps } = await passFixture(t, { bytes: 1.85 * GB, source: true });
  const steps = () => genesis.calls.filter(([name]) => name === "step").map(([, input]) => input.step);
  await genesis.tick(f.context, { files: ["src/a.js", "src/b.js"], by: "host:vibe64" });
  // The AI reports the run finished: Vibe64 writes fixed, and the Review and Deslop would be its next turn.
  await finish(f, "complete");
  assert.deepEqual(steps(), ["fixed"]);
  assert.equal(zaps.length, 1, "zapped instead");
  assert.equal(f.sends.length, 2, "the Review and Deslop isn't sent into the full conversation; one brief is");
  assert.doesNotMatch(f.sends.at(-1).input.message, /UX pass's Review and Deslop: the run read every file/u);
  assert.match(briefs(f)[0].input.message, /Next step: the run's report of itself finished went through, and Vibe64 runs its Review and Deslop of the run's own changes, as Vibe64's own turn once you report complete\./u);
  assert.equal(f.state().stage, "implementation");

  // In the fresh conversation the brief's turn reports complete, and the review goes there.
  freshConversation(f, "fresh-1");
  size.bytes = 0.1 * GB;
  await finish(f, "complete");
  assert.equal(f.sends.length, 3);
  assert.match(f.sends.at(-1).input.message, /UX pass's Review and Deslop: the run read every file/u);
  assert.equal(f.state().planReview, true);

  // The review reaches 90% too: reviewed is written, and the final check is held back the same way.
  size.bytes = 1.85 * GB;
  await finish(f, "complete");
  assert.deepEqual(steps(), ["fixed", "reviewed"]);
  assert.equal(zaps.length, 2);
  assert.equal(f.sends.length, 4);
  assert.match(briefs(f)[1].input.message, /Next step: .*Vibe64 runs its final check once you report complete\./u);
  assert.ok(!steps().includes("verified"), "no final check ran before the brief");
  freshConversation(f, "fresh-2");
  size.bytes = 0.1 * GB;
  await finish(f, "complete");
  assert.ok(steps().includes("verified"), "the final check runs once the brief's turn reports complete");
  assert.equal(zaps.length, 2);
});
