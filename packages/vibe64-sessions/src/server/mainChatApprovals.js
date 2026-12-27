import crypto from "node:crypto";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { actsAsWorkspaceOwner } from "@local/vibe64-core/server/actionContext";
import { readActiveSessionMetadataValues } from "@local/vibe64-runtime/server/sessionStore";
import { readWorkspaceTeam } from "@local/vibe64-core/server/workspaceTeam";
import { currentProjectRequestContext, currentRequestIsPracticeProject } from "@local/vibe64-core/server/projectRequestContext";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";

/** @typedef {import("@local/vibe64-project/server/types").PublishProjectChanged} PublishProjectChanged */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@local/vibe64-core/server/types").PublishSessionChanged} PublishSessionChanged */
/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */

// A team member's main-chat messages wait here, in the chat's own state, until
// the workspace owner approves, edits or declines them. Main chat runs on the
// owner's setup, so an approved message is sent as the owner's. A lesson is the
// exception: a learner's own practice project runs on the team setup unqueued.
const MAIN_CHAT_APPROVALS_METADATA = "main_chat_approvals";
const WAITING_PER_SENDER = 5;
const KEPT_ENTRIES = 200;
const NOTE_MAX_LENGTH = 500;
// The longest message Main chat takes: its send route reads a body of at most 1 MiB (the server's request limit). A
// queued message and each edit of one are held to the same, so the queue's kept entries, decided ones too, are bounded.
const MESSAGE_MAX_BYTES = 1024 * 1024;
// Leaves room for the delivery id, which conversations limit to 128 word characters.
const ENTRY_ID_PATTERN = /^[A-Za-z0-9_-]{8,100}$/u;

function failure(message, code, statusCode) {
  return new AppError(statusCode, message, { code });
}

/** Refuses a message longer than Main chat takes, saying what to do. */
function requireMessageFits(text) {
  if (Buffer.byteLength(String(text || "")) > MESSAGE_MAX_BYTES) {
    throw failure(
      "This message is longer than Main chat takes (1 MB). Shorten it, or split it into several messages, and send it again.",
      "vibe64_main_chat_approval_message_too_long",
      400
    );
  }
}

function person(vibe64User = null) {
  const id = normalizeText(vibe64User?.username || vibe64User?.id);
  if (!id) return null;
  return {
    id,
    username: normalizeText(vibe64User.username) || id,
    displayName: normalizeText(vibe64User.preferredName) || normalizeText(vibe64User.displayName) || id
  };
}

function parseApprovals(raw = "") {
  if (!normalizeText(raw)) return { schemaVersion: 1, entries: [] };
  const value = JSON.parse(raw);
  if (value?.schemaVersion !== 1 || !Array.isArray(value.entries)) {
    // An unreadable queue is a server fault, so its message stays hidden from HTTP callers.
    throw new Error("This chat's approval queue is unreadable.");
  }
  return value;
}

/**
 * Keeps the newest entries, dropping the oldest decided ones first.
 */
function prune(entries) {
  let excess = entries.length - KEPT_ENTRIES;
  return entries.filter((entry) => excess <= 0 || ["waiting", "sending"].includes(entry.status) || (excess -= 1, false));
}

/**
 * The waiting count of every open session of one project, read straight from
 * its session state so project lists never start a project runtime.
 */
async function countWaitingMainChatApprovals({ projectRuntimeRoot = "" } = {}) {
  if (!projectRuntimeRoot) return 0;
  const queues = await readActiveSessionMetadataValues({ projectRuntimeRoot, name: MAIN_CHAT_APPROVALS_METADATA });
  let waiting = 0;
  for (const { value: raw } of queues) {
    try {
      waiting += parseApprovals(raw).entries.filter((entry) => entry.status === "waiting").length;
    } catch {
      // One unreadable queue must not hide the project's other sessions.
    }
  }
  return waiting;
}

/**
 * @param {object} dependencies
 * @param {ProjectService} dependencies.project
 * @param {TerminalsService} dependencies.terminals
 * @param {(sessionId: string, input: object, options?: object) => Promise<object>} dependencies.deliver
 * @param {PublishSessionChanged} dependencies.publishSessionChanged
 * @param {PublishProjectChanged} dependencies.publishProjectChanged
 */
function createMainChatApprovals({
  project,
  terminals,
  deliver,
  publishSessionChanged,
  publishProjectChanged
}) {
  async function change(sessionId, reason, operation, payload = null) {
    const runtime = await project.createRuntimeWithoutSource();
    const result = await runtime.store.mutateSession(sessionId, async () => {
      const approvals = parseApprovals(await runtime.store.readMetadataValue(sessionId, MAIN_CHAT_APPROVALS_METADATA));
      const value = await operation(approvals);
      approvals.entries = prune(approvals.entries);
      await runtime.store.writeMetadataValue(sessionId, MAIN_CHAT_APPROVALS_METADATA, JSON.stringify(approvals));
      return value;
    });
    const session = await runtime.getSessionWithoutSource(sessionId);
    await publishSessionChanged(sessionId, { reason, session, ...(payload ? { payload } : {}) });
    await publishProjectChanged({ projectSlug: normalizeText(currentProjectRequestContext()?.slug) }, { reason: "main-chat-approvals" });
    return result;
  }

  function entryFor(approvals, approvalId) {
    const entry = approvals.entries.find((item) => item.id === approvalId);
    if (!entry) throw failure("This message is no longer in the approval queue.", "vibe64_main_chat_approval_not_found", 404);
    return entry;
  }

  function requireState(entry, states, expectedRevision) {
    if (!states.includes(entry.status)) {
      throw failure(entry.status === "sending" ? "This message is being sent."
        : `This message was already ${entry.status}.`, "vibe64_main_chat_approval_decided", 409);
    }
    if (expectedRevision !== entry.revision) {
      throw failure(
        `${entry.sender.displayName} changed this message. Review it again.`,
        "vibe64_main_chat_approval_changed",
        409
      );
    }
  }

  function requireSender(entry, vibe64User) {
    if (person(vibe64User)?.id !== entry.sender.id) {
      throw failure(`Only ${entry.sender.displayName} can change this message.`, "vibe64_main_chat_approval_sender_only", 403);
    }
  }

  function requireOwner(vibe64User) {
    if (!actsAsWorkspaceOwner(vibe64User)) {
      throw failure("Only the workspace owner can approve messages.", "vibe64_main_chat_approval_owner_only", 403);
    }
  }

  function decided(entry, vibe64User, status) {
    const now = new Date().toISOString();
    Object.assign(entry, {
      status,
      updatedAt: now,
      decidedAt: now,
      decidedBy: person(vibe64User) || { id: "owner", displayName: "Owner" }
    });
  }

  async function read(sessionId, options = {}) {
    const { vibe64User = null } = options;
    const runtime = await project.createRuntimeWithoutSource();
    const approvals = parseApprovals(await runtime.store.readMetadataValue(sessionId, MAIN_CHAT_APPROVALS_METADATA));
    const team = await readWorkspaceTeam();
    return {
      ok: true,
      sessionId,
      owner: actsAsWorkspaceOwner(vibe64User),
      practice: currentRequestIsPracticeProject(),
      viewer: person(vibe64User),
      ownerName: team.ownerName,
      entries: approvals.entries
    };
  }

  async function enqueue(sessionId, { message, messageId = "", attachmentIds = [] }, { vibe64User }) {
    if (attachmentIds.length) {
      throw failure(
        "Messages for approval are text only. Remove the attachments and send again.",
        "vibe64_main_chat_approval_text_only",
        400
      );
    }
    requireMessageFits(message);
    const sender = person(vibe64User);
    const id = ENTRY_ID_PATTERN.test(messageId) ? messageId : crypto.randomUUID();
    const team = await readWorkspaceTeam();
    const runtime = await project.createRuntimeWithoutSource();
    const session = await runtime.getSessionWithoutSource(sessionId);
    const steer = (await terminals.agentSessionState(sessionId, { runtime, session }))?.turn?.active === true;
    return change(sessionId, "main-chat-approval-queued", (approvals) => {
      const existing = approvals.entries.find((entry) => entry.id === id);
      if (existing?.sender.id === sender.id && existing.text === message) {
        return { ok: true, queued: true, approvalId: id, status: existing.status };
      }
      if (existing) throw failure("Send this message again as a new message.", "vibe64_main_chat_approval_exists", 409);
      if (approvals.entries.filter((entry) => entry.status === "waiting" && entry.sender.id === sender.id).length >= WAITING_PER_SENDER) {
        throw failure(
          `You have ${WAITING_PER_SENDER} messages waiting. Wait for ${team.ownerName || "the owner"} to review them, or withdraw one.`,
          "vibe64_main_chat_approval_limit",
          409
        );
      }
      const now = new Date().toISOString();
      approvals.entries.push({
        id,
        sender,
        text: message,
        steer,
        status: "waiting",
        revision: 1,
        createdAt: now,
        updatedAt: now,
        error: ""
      });
      return { ok: true, queued: true, approvalId: id, status: "waiting" };
    }, { approvalId: id, approvalSender: sender.displayName });
  }

  async function edit(sessionId, approvalId, { text: nextText, expectedRevision }, { vibe64User }) {
    if (!normalizeText(nextText)) throw failure("Write a message, or withdraw it.", "vibe64_agent_message_input_required", 400);
    requireMessageFits(nextText);
    return change(sessionId, "main-chat-approval-updated", (approvals) => {
      const entry = entryFor(approvals, approvalId);
      requireSender(entry, vibe64User);
      requireState(entry, ["waiting"], expectedRevision);
      Object.assign(entry, { text: normalizeText(nextText), revision: entry.revision + 1, updatedAt: new Date().toISOString(), error: "" });
      return { ok: true, entry };
    });
  }

  async function withdraw(sessionId, approvalId, { expectedRevision }, { vibe64User }) {
    return change(sessionId, "main-chat-approval-withdrawn", (approvals) => {
      const entry = entryFor(approvals, approvalId);
      requireSender(entry, vibe64User);
      requireState(entry, ["waiting"], expectedRevision);
      decided(entry, vibe64User, "withdrawn");
      return { ok: true, entry };
    });
  }

  async function decline(sessionId, approvalId, { expectedRevision, note = "" }, { vibe64User }) {
    requireOwner(vibe64User);
    if (normalizeText(note).length > NOTE_MAX_LENGTH) {
      throw failure(`Keep the note under ${NOTE_MAX_LENGTH} characters.`, "vibe64_main_chat_approval_note_invalid", 400);
    }
    return change(sessionId, "main-chat-approval-declined", (approvals) => {
      const entry = entryFor(approvals, approvalId);
      requireState(entry, ["waiting"], expectedRevision);
      decided(entry, vibe64User, "declined");
      entry.note = normalizeText(note);
      return { ok: true, entry };
    });
  }

  /**
   * Approval hands the message to the owner's ordinary send. Its delivery
   * id is stable per revision: approving a message already sending retries
   * the stored text, and an edited text is a new delivery. `hold` runs that
   * delivery (and records its outcome) for its delivery id, and may answer
   * before it ends, as a send waiting for the workspace preparation does: the
   * approval is then answered as sending, and records sent, or waiting with
   * its error, when the delivery ends.
   */
  async function approve(sessionId, approvalId, { expectedRevision, text: editedText }, {
    vibe64User, browserAuthority = null, hold = (_messageId, run) => run({})
  }) {
    requireOwner(vibe64User);
    requireMessageFits(editedText);
    const entry = await change(sessionId, "main-chat-approval-approved", (approvals) => {
      const current = entryFor(approvals, approvalId);
      requireState(current, ["waiting", "sending"], expectedRevision);
      const edited = normalizeText(editedText) && normalizeText(editedText) !== current.text;
      if (edited && current.status === "sending") {
        throw failure("This message is being sent. Approve it again to retry it unchanged.", "vibe64_main_chat_approval_sending", 409);
      }
      if (edited) {
        current.originalText ||= current.text;
        current.text = normalizeText(editedText);
        current.revision += 1;
      }
      decided(current, vibe64User, "sending");
      current.error = "";
      return { ...current };
    });
    const messageId = `approval_${entry.id}_${entry.revision}`;
    const answer = await hold(messageId, controls => deliverApproved(sessionId, approvalId, entry, messageId, {
      vibe64User, browserAuthority, controls
    }));
    if (answer?.status === "queued" && answer.delivered === false) {
      return { ok: true, delivered: false, approvalId, status: "sending", messageId, waitingFor: answer.waitingFor };
    }
    return answer;
  }

  async function deliverApproved(sessionId, approvalId, entry, messageId, { vibe64User, browserAuthority, controls }) {
    let result;
    try {
      result = await deliver(sessionId, {
        message: entry.text,
        messageId,
        vibe64User,
        turnMetadata: {
          sender: {
            id: entry.sender.id,
            displayName: entry.sender.displayName,
            approvalId: entry.id,
            approvedBy: entry.decidedBy.displayName
          }
        }
      }, { ...(browserAuthority ? { browserAuthority } : {}), ...controls });
    } catch (error) {
      result = { ok: false, error: error.message, code: error.code };
    }
    const sent = result?.ok !== false;
    await change(sessionId, sent ? "main-chat-approval-sent" : "main-chat-approval-updated", (approvals) => {
      const current = entryFor(approvals, approvalId);
      Object.assign(current, {
        status: sent ? "sent" : "waiting",
        updatedAt: new Date().toISOString(),
        error: sent ? "" : normalizeText(result?.error) || "The message could not be sent."
      });
    });
    return sent ? { ...result, ok: true, approvalId, status: "sent" }
      : { ...result, ok: false, approvalId, status: "waiting" };
  }

  return Object.freeze({
    read,
    enqueue,
    edit,
    withdraw,
    decline,
    approve
  });
}

const __testables = Object.freeze({ MAIN_CHAT_APPROVALS_METADATA });

export { countWaitingMainChatApprovals, createMainChatApprovals, __testables };
