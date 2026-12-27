import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { configureEditor } from "./editorOwnerContext.js";
import { createSessionsService as createService, withMainChatOperations } from "./vibe64SessionsTestHelpers.js";
import {
  ACTION_APPROVE_MAIN_CHAT_APPROVAL,
  ACTION_DECLINE_MAIN_CHAT_APPROVAL,
  ACTION_EDIT_MAIN_CHAT_APPROVAL,
  ACTION_READ_MAIN_CHAT_APPROVALS,
  ACTION_SEND_AGENT_MESSAGE,
  ACTION_WITHDRAW_MAIN_CHAT_APPROVAL,
  createSessionActions
} from "../../packages/vibe64-sessions/src/server/sessionActions.js";
import {
  __testables,
  countWaitingMainChatApprovals
} from "../../packages/vibe64-sessions/src/server/mainChatApprovals.js";
import { registerWorkspaceTeamReader } from "../../packages/vibe64-core/src/server/workspaceTeam.js";
import { runWithPracticeProjectContext } from "../../packages/vibe64-core/src/server/practiceContext.js";

const { MAIN_CHAT_APPROVALS_METADATA } = __testables;

// Only named, never created: configuring the editor touches no disk.
const EDITOR_ROOTS = path.join(os.tmpdir(), "vibe64-main-chat-approvals-editor");
const owner = Object.freeze({ username: "tony", role: "owner", preferredName: "Tony" });
const ana = Object.freeze({ username: "ana", role: "member", preferredName: "Ana" });
const bob = Object.freeze({ username: "bob", role: "member", preferredName: "Bob" });

function harness({ turnActive = false, deliver = async () => ({ ok: true, delivered: true }), preparation = null } = {}) {
  const metadata = new Map();
  let queue = Promise.resolve();
  const store = {
    mutateSession(_sessionId, operation) {
      const run = queue.then(() => operation());
      queue = run.catch(() => {});
      return run;
    },
    async readMetadataValue(_sessionId, name) { return metadata.get(name) || ""; },
    async writeMetadataValue(_sessionId, name, value) { metadata.set(name, value); }
  };
  const runtime = { store, async getSession(sessionId) { return { sessionId, metadata: Object.fromEntries(metadata) }; }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    getSessionChange(sessionId) { return this.getSession(sessionId); } };
  const sent = [];
  const sessionEvents = [];
  const projectEvents = [];
  const service = createService({
    project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    async publishSessionChanged(sessionId, event) { sessionEvents.push(event.reason); },
    async publishProjectChanged(value, options) { projectEvents.push(options.reason); },
    terminals: {
      async agentSessionState() { return { turn: { active: turnActive } }; },
      async sendAgentMessage(sessionId, input, options) {
        sent.push({ sessionId, input, options });
        return deliver(input, options);
      },
      ...(preparation ? {
        waitForWorkspaceSetup: () => preparation.running ? preparation.done.promise : null,
        workspaceSetupIsRunning: () => preparation.running
      } : {})
    }
  });
  const entries = () => JSON.parse(metadata.get(MAIN_CHAT_APPROVALS_METADATA) || "{\"entries\":[]}").entries;
  return { service, sent, sessionEvents, projectEvents, entries, metadata };
}

test.before(() => registerWorkspaceTeamReader(async () => ({ available: true, ownerName: "Tony", memberCount: 2 })));

test("a member's main-chat message is queued; the owner's and internal sends go straight through", async () => {
  const { service, sent, sessionEvents, projectEvents, entries } = harness({ turnActive: true });
  const queued = await service.sendAgentMessage("s1", { message: " Add dark mode ", messageId: "message-0001", vibe64User: ana });
  assert.deepEqual(queued, { ok: true, queued: true, approvalId: "message-0001", status: "waiting", sessionId: "s1" });
  assert.equal(sent.length, 0);
  const [entry] = entries();
  assert.deepEqual({ ...entry, createdAt: "", updatedAt: "" }, {
    id: "message-0001", sender: { id: "ana", username: "ana", displayName: "Ana" }, text: "Add dark mode",
    steer: true, status: "waiting", revision: 1, createdAt: "", updatedAt: "", error: ""
  });
  assert.deepEqual(sessionEvents, ["main-chat-approval-queued"]);
  assert.deepEqual(projectEvents, ["main-chat-approvals"]);

  // A retried request with the same identity does not queue twice.
  await service.sendAgentMessage("s1", { message: "Add dark mode", messageId: "message-0001", vibe64User: ana });
  assert.equal(entries().length, 1);

  await service.sendAgentMessage("s1", { message: "Owner message", messageId: "m-owner", vibe64User: owner });
  await service.sendAgentMessage("s1", { message: "Local message", messageId: "m-local" });
  assert.deepEqual(sent.map(({ input }) => input.message), ["Owner message", "Local message"]);
  assert.equal(entries().length, 1);
});

test("a member's own lesson goes straight to main chat on the team AI; the read says so", async () => {
  const { service, sent, entries } = harness();
  const lesson = { slug: `training-${"a".repeat(32)}`, vibe64User: ana };
  await runWithPracticeProjectContext("lesson-test", lesson, async () => {
    await service.sendAgentMessage("s1", { message: "Add a title", messageId: "lesson-0001", messageSource: "lesson", vibe64User: ana });
    const read = await service.readMainChatApprovals("s1", { vibe64User: ana });
    assert.deepEqual([read.owner, read.practice], [false, true]);
  });
  assert.deepEqual(sent.map(({ input, options }) => [input.message, options.vibe64User.username]), [["Add a title", "ana"]]);
  assert.equal(entries().length, 0);
  assert.equal((await service.readMainChatApprovals("s1", { vibe64User: ana })).practice, false);
  await service.sendAgentMessage("s1", { message: "Outside a lesson", vibe64User: ana });
  assert.equal(entries().length, 1, "an ordinary project still queues");
});

test("queued messages are text only and limited to five waiting per sender", async () => {
  const { service, entries } = harness();
  await assert.rejects(service.sendAgentMessage("s1", { message: "See this", attachmentIds: ["a"], vibe64User: ana }),
    /text only/u);
  for (let index = 0; index < 5; index += 1) {
    await service.sendAgentMessage("s1", { message: `Request ${index}`, vibe64User: ana });
  }
  await assert.rejects(service.sendAgentMessage("s1", { message: "One more", vibe64User: ana }),
    { statusCode: 409, message: "You have 5 messages waiting. Wait for Tony to review them, or withdraw one." });
  await service.sendAgentMessage("s1", { message: "Bob's own", vibe64User: bob });
  const first = entries()[0];
  await service.withdrawMainChatApproval("s1", first.id, { expectedRevision: 1, vibe64User: ana });
  await service.sendAgentMessage("s1", { message: "Now it fits", vibe64User: ana });
  assert.equal(entries().filter((entry) => entry.status === "waiting").length, 6);
});

// The queue keeps up to 200 entries in the session's metadata, decided ones with their text, and rewrites the whole
// value on every change: a queued message is held to the longest Main chat takes (1 MiB, its send route's body limit).
test("a queued message, and each edit of it, is held to Main chat's own 1 MB limit, refused with what to do", async () => {
  const { service, sent, entries } = harness();
  const tooLong = "x".repeat(1024 * 1024 + 1);
  const refused = { statusCode: 400, code: "vibe64_main_chat_approval_message_too_long", message: /longer than Main chat takes \(1 MB\)\. Shorten it/u };
  await assert.rejects(service.sendAgentMessage("s1", { message: tooLong, messageId: "message-long", vibe64User: ana }), refused);
  assert.equal(entries().length, 0);
  const fits = "y".repeat(1024 * 1024);
  await service.sendAgentMessage("s1", { message: fits, messageId: "message-fits", vibe64User: ana });
  await assert.rejects(service.editMainChatApproval("s1", "message-fits", { text: tooLong, expectedRevision: 1, vibe64User: ana }),
    refused);
  await assert.rejects(service.approveMainChatApproval("s1", "message-fits",
    { expectedRevision: 1, text: tooLong, vibe64User: owner }, {}), refused);
  assert.deepEqual(entries().map(({ text, status, revision }) => [text.length, status, revision]), [[fits.length, "waiting", 1]]);
  assert.equal(sent.length, 0);
});

test("only the sender edits or withdraws a waiting message, at its current revision", async () => {
  const { service, entries, sessionEvents } = harness();
  await service.sendAgentMessage("s1", { message: "First words", messageId: "message-0002", vibe64User: ana });
  await assert.rejects(service.editMainChatApproval("s1", "message-0002", { text: "Bob's words", expectedRevision: 1, vibe64User: bob }),
    { statusCode: 403, message: "Only Ana can change this message." });
  await assert.rejects(service.withdrawMainChatApproval("s1", "message-0002", { expectedRevision: 1, vibe64User: owner }),
    { statusCode: 403 });
  await service.editMainChatApproval("s1", "message-0002", { text: "Better words", expectedRevision: 1, vibe64User: ana });
  assert.equal(entries()[0].text, "Better words");
  assert.equal(entries()[0].revision, 2);
  await assert.rejects(service.withdrawMainChatApproval("s1", "message-0002", { expectedRevision: 1, vibe64User: ana }),
    { statusCode: 409, message: "Ana changed this message. Review it again." });
  await service.withdrawMainChatApproval("s1", "message-0002", { expectedRevision: 2, vibe64User: ana });
  assert.equal(entries()[0].status, "withdrawn");
  await assert.rejects(service.editMainChatApproval("s1", "message-0002", { text: "Late", expectedRevision: 2, vibe64User: ana }),
    { statusCode: 409, message: "This message was already withdrawn." });
  assert.deepEqual(sessionEvents.slice(1), ["main-chat-approval-updated", "main-chat-approval-withdrawn"]);
});

test("only the owner declines, with an optional note", async () => {
  const { service, entries, sessionEvents } = harness();
  await service.sendAgentMessage("s1", { message: "Deploy it", messageId: "message-0003", vibe64User: ana });
  await assert.rejects(service.declineMainChatApproval("s1", "message-0003", { expectedRevision: 1, vibe64User: bob }),
    { statusCode: 403, message: "Only the workspace owner can approve messages." });
  await service.declineMainChatApproval("s1", "message-0003", { expectedRevision: 1, note: "Not now, I'm deploying.", vibe64User: owner });
  const [entry] = entries();
  assert.equal(entry.status, "declined");
  assert.equal(entry.note, "Not now, I'm deploying.");
  assert.deepEqual(entry.decidedBy, { id: "tony", username: "tony", displayName: "Tony" });
  assert.equal(sessionEvents.at(-1), "main-chat-approval-declined");
  await assert.rejects(service.approveMainChatApproval("s1", "message-0003", { expectedRevision: 1, vibe64User: owner }, {}),
    { statusCode: 409, message: "This message was already declined." });
});

test("approval sends the message as the owner with its sender, keeping an edited original", async () => {
  const { service, sent, entries, sessionEvents } = harness();
  await service.sendAgentMessage("s1", { message: "Add a toggel", messageId: "message-0004", vibe64User: ana });
  await assert.rejects(service.approveMainChatApproval("s1", "message-0004", { expectedRevision: 1, vibe64User: ana }, {}),
    { statusCode: 403 });
  const browserAuthority = { sessionId: "s1", actorId: "tony" };
  const result = await service.approveMainChatApproval("s1", "message-0004",
    { expectedRevision: 1, text: "Add a toggle", vibe64User: owner }, { browserAuthority });
  assert.equal(result.ok, true);
  assert.equal(result.status, "sent");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].input.message, "Add a toggle");
  assert.equal(sent[0].input.messageId, "approval_message-0004_2", "an edited text is its own delivery");
  assert.match(sent[0].input.messageId, /^[\w-]{1,128}$/u, "conversations accept only word-character message ids");
  assert.equal(sent[0].input.vibe64User, owner);
  assert.equal(sent[0].options.vibe64User, owner);
  assert.equal(sent[0].options.browserAuthority, browserAuthority);
  assert.deepEqual(sent[0].input.turnMetadata, {
    sender: { id: "ana", displayName: "Ana", approvalId: "message-0004", approvedBy: "Tony" }
  });
  const [entry] = entries();
  assert.equal(entry.status, "sent");
  assert.equal(entry.text, "Add a toggle");
  assert.equal(entry.originalText, "Add a toggel");
  assert.deepEqual(sessionEvents.slice(1), ["main-chat-approval-approved", "session-agent-message-accepted", "main-chat-approval-sent"]);
});

test("a failed approval returns to waiting with its error and retries with the same delivery identity", async () => {
  let attempt = 0;
  const { service, sent, entries, metadata } = harness({ deliver: async () => (attempt += 1) === 1
    ? { ok: false, error: "The assistant started another turn. Review it before sending." } : { ok: true } });
  await service.sendAgentMessage("s1", { message: "Fix the header", messageId: "message-0005", vibe64User: ana });
  const failed = await service.approveMainChatApproval("s1", "message-0005", { expectedRevision: 1, vibe64User: owner }, {});
  assert.equal(failed.ok, false);
  assert.equal(entries()[0].status, "waiting");
  assert.equal(entries()[0].error, "The assistant started another turn. Review it before sending.");

  // A send interrupted after approval leaves the entry sending; the owner can
  // approve it again unchanged, but not edit it.
  const stuck = JSON.parse(metadata.get(MAIN_CHAT_APPROVALS_METADATA));
  stuck.entries[0].status = "sending";
  metadata.set(MAIN_CHAT_APPROVALS_METADATA, JSON.stringify(stuck));
  await assert.rejects(service.approveMainChatApproval("s1", "message-0005", { expectedRevision: 1, text: "Fix the footer", vibe64User: owner }, {}),
    { statusCode: 409, code: "vibe64_main_chat_approval_sending" });
  assert.equal(entries()[0].text, "Fix the header");
  assert.equal((await service.approveMainChatApproval("s1", "message-0005", { expectedRevision: 1, vibe64User: owner }, {})).ok, true);
  assert.deepEqual(sent.map(({ input }) => input.messageId), ["approval_message-0005_1", "approval_message-0005_1"]);
  assert.equal(entries()[0].status, "sent");
  assert.equal(entries()[0].error, "");
});

// On 24 Nov 2026 a message sent while the workspace was being prepared after a restart waited inside its request for
// that preparation and showed "Request failed with status 504."; Approve sends through the same path.
test("an approval while the workspace is prepared answers at once, sending, and delivers once when it ends", async () => {
  const preparation = { running: true, done: Promise.withResolvers() };
  const { service, sent, entries } = harness({ preparation });
  try {
    await service.sendAgentMessage("s1", { message: "Fix the header", messageId: "message-0006", vibe64User: ana });
    let timer;
    const answered = await Promise.race([
      service.approveMainChatApproval("s1", "message-0006", { expectedRevision: 1, vibe64User: owner }, {}),
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error("the approval waited for the preparation")), 5_000); })
    ]).finally(() => clearTimeout(timer));
    assert.equal(answered.ok, true);
    assert.equal(answered.status, "sending");
    assert.equal(answered.waitingFor, "workspace-preparation");
    assert.equal(sent.length, 0);
    assert.equal(entries()[0].status, "sending");
    // Approve again while it waits: the same delivery, never a second.
    assert.equal((await service.approveMainChatApproval("s1", "message-0006", { expectedRevision: 1, vibe64User: owner }, {})).status, "sending");
    // An edit while it is sending is still refused.
    await assert.rejects(service.approveMainChatApproval("s1", "message-0006", { expectedRevision: 1, text: "Fix the footer", vibe64User: owner }, {}),
      { statusCode: 409, code: "vibe64_main_chat_approval_sending" });
    preparation.running = false;
    preparation.done.resolve({ status: "succeeded" });
    for (const deadline = Date.now() + 5_000; entries()[0].status !== "sent" && Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(entries()[0].status, "sent");
    assert.deepEqual(sent.map(({ input }) => input.messageId), ["approval_message-0006_1"]);
  } finally {
    preparation.running = false;
    preparation.done.resolve({ status: "succeeded" });
  }
});

test("everyone with access reads the queue with their own viewer facts", async () => {
  const { service } = harness();
  await service.sendAgentMessage("s1", { message: "Hello", vibe64User: ana });
  const asBob = await service.readMainChatApprovals("s1", { vibe64User: bob });
  assert.equal(asBob.owner, false);
  assert.deepEqual(asBob.viewer, { id: "bob", username: "bob", displayName: "Bob" });
  assert.equal(asBob.ownerName, "Tony");
  assert.equal(asBob.entries.length, 1);
  configureEditor(EDITOR_ROOTS, { standalone: true });
  assert.equal((await service.readMainChatApprovals("s1", {})).owner, true, "the standalone editor's one person owns it");
  configureEditor(EDITOR_ROOTS, { standalone: false });
  assert.equal((await service.readMainChatApprovals("s1", {})).owner, false, "on a host with people, no person is nobody");
});

test("on a host with people, a caller with no signed-in person neither approves nor declines", async () => {
  configureEditor(EDITOR_ROOTS, { standalone: false });
  const { service, entries, sent } = harness();
  await service.sendAgentMessage("s1", { message: "Delete the database", messageId: "message-0009", vibe64User: ana });
  await assert.rejects(service.approveMainChatApproval("s1", "message-0009", { expectedRevision: 1 }, {}),
    { statusCode: 403, code: "vibe64_main_chat_approval_owner_only" });
  await assert.rejects(service.declineMainChatApproval("s1", "message-0009", { expectedRevision: 1 }),
    { statusCode: 403, code: "vibe64_main_chat_approval_owner_only" });
  assert.equal(entries()[0].status, "waiting");
  assert.equal(sent.length, 0);
});

test("approval operations are people's actions, not assistant tools", () => {
  const actions = createSessionActions({ sessions: withMainChatOperations({}) });
  for (const id of [ACTION_READ_MAIN_CHAT_APPROVALS, ACTION_EDIT_MAIN_CHAT_APPROVAL, ACTION_WITHDRAW_MAIN_CHAT_APPROVAL,
    ACTION_APPROVE_MAIN_CHAT_APPROVAL, ACTION_DECLINE_MAIN_CHAT_APPROVAL]) {
    const definition = actions.find((action) => action.id === id);
    assert.ok(definition, id);
    assert.equal(definition.extensions.assistant.exclude, true, id);
  }
  const send = actions.find((action) => action.id === ACTION_SEND_AGENT_MESSAGE);
  assert.match(send.extensions.assistant.description, /queues the message for the owner's approval/u);
});

test("project lists count the waiting messages of every open session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-approvals-"));
  try {
    const writeRaw = async (sessionId, text) => {
      const directory = path.join(root, "sessions", "active", sessionId, "metadata");
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, MAIN_CHAT_APPROVALS_METADATA), text);
    };
    const write = (sessionId, statuses) =>
      writeRaw(sessionId, JSON.stringify({ schemaVersion: 1, entries: statuses.map((status) => ({ status })) }));
    assert.equal(await countWaitingMainChatApprovals({ projectRuntimeRoot: root }), 0);
    await write("a", ["waiting", "sent", "waiting"]);
    await write("b", ["declined", "waiting"]);
    await mkdir(path.join(root, "sessions", "active", "c"), { recursive: true });
    assert.equal(await countWaitingMainChatApprovals({ projectRuntimeRoot: root }), 3);
    // One unreadable queue (not JSON, or another schema) leaves the other sessions' counts intact.
    await writeRaw("d", "not json");
    await writeRaw("e", JSON.stringify({ schemaVersion: 2, entries: [{ status: "waiting" }] }));
    assert.equal(await countWaitingMainChatApprovals({ projectRuntimeRoot: root }), 3);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
