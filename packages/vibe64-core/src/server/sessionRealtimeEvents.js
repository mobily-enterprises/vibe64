import { currentProjectRequestContext } from "./projectRequestContext.js";
import { normalizePlainObject as record } from "./serverResponses.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEvents} RuntimeEvents */

const VIBE64_OUTPUTS_CLIENT_REFRESH_PAYLOAD = Object.freeze({
  clientRefresh: Object.freeze({ includeOutputs: true })
});

// A session change reaches the browser pages that show it: its full payload
// goes to the pages viewing the session, and a small summary to the pages that
// have its project open (session lists, repository status, notices). A page
// joins those rooms by watching the project or one of its sessions
// (vibe64-sessions' projectWatch.js), so nothing reaches a page that shows
// neither.
const VIBE64_SESSION_CHANGED_EVENT = "vibe64.session.changed";
const VIBE64_SESSION_SUMMARY_CHANGED_EVENT = "vibe64.session.summary.changed";

function vibe64ProjectSessionsRoom(projectSlug) {
  return `vibe64:project:${projectSlug}:sessions`;
}

function vibe64SessionViewersRoom(projectSlug, sessionId) {
  return `vibe64:project:${projectSlug}:session:${sessionId}`;
}

// clientRefresh names the client reads a session change invalidates: the
// session's detail, its list entry, its AI access and its outputs. A change
// invalidates detail, list and access unless it says otherwise (clients treat
// a missing flag as true); outputs are refreshed only on request. Streaming and
// turn-activity changes carry their own presentation in the payload, so their
// reasons narrow the reads here; an emitter's explicit flags take precedence.
const CLIENT_REFRESH_READS = Object.freeze(["includeAccess", "includeDetail", "includeList", "includeOutputs"]);
const PRESENTATION_ONLY = Object.freeze({
  includeAccess: false,
  includeDetail: false,
  includeList: false
});
const ACCESS_ONLY = Object.freeze({ includeDetail: false, includeList: false });
const NOT_LIST = Object.freeze({ includeList: false });
const NOT_ACCESS = Object.freeze({ includeAccess: false });
const LIST_ONLY = Object.freeze({ includeAccess: false, includeDetail: false, includeList: true });
// Live presentation of a session's work: streamed text, each completed
// assistant block, progress, output targets and a page the AI opens in its
// Preview. They invalidate no client read: a block reaches the session's viewers
// through their conversation subscription, and the turn's end and its checkpoint
// read the session.
const PRESENTATION_REASONS = Object.freeze([
  "ai-task-changed",
  "assistant-response-bundle",
  "claude-stream-message",
  "codex-app-server-commentary",
  "codex-app-server-live-progress",
  "codex-app-server-message-delivered",
  "codex-app-server-ready",
  "codex-app-server-reasoning-summary",
  "codex-app-server-running",
  "codex-app-server-terminal-assistant-message",
  "codex-app-server-terminal-user-message",
  "codex-app-server-turn-claimed",
  "codex-app-server-turn-finalizing",
  "codex-app-server-turn-state",
  // A Codex turn's background items, which its change carries as the turn's state does.
  "codex-background-items",
  "opencode-server-assistant-message",
  "opencode-server-message-delivered",
  "opencode-server-progress",
  "opencode-server-reasoning",
  "output-target-closed",
  "output-target-ready",
  "output-target-started",
  "output-target-stopped",
  "preview-open-requested",
  // A plan lives in the session's plans folder, which only the chat's plan view
  // reads, on this reason and with the payload's notice. The session record
  // changes at most by after_plan_base, which no page reads.
  "work-plan-changed"
]);
// A plan's usage changed (Codex's account notifications, Claude's rate limit
// events, a turn's start and end): only the chat's plan usage display shows it,
// and it reads its own usage on these reasons. No session read or list holds it.
const PLAN_USAGE_REASONS = Object.freeze(["agent-plan-usage", "claude-plan-usage", "codex-plan-usage"]);
// Streamed work, plan usage, a delivered Claude message (which refreshes its
// viewers' detail) and routing's saves change nothing a project page shows: only
// the session's viewers receive them, and project pages get no summary of them.
// The main chat shows its routing request from the session's metadata, which its
// viewers' detail reads; a routed delivery switches the session's assistant
// between routing's saves without an event of its own, and AI access follows the
// selected assistant, so routing's saves read access too.
const VIEWER_ONLY_REASONS = new Set([
  ...PRESENTATION_REASONS,
  ...PLAN_USAGE_REASONS,
  "assistant-routing-changed",
  "claude-stream-message-delivered"
]);
const CLIENT_REFRESH_BY_REASON = new Map([
  ...[...PRESENTATION_REASONS, ...PLAN_USAGE_REASONS].map((reason) => [reason, PRESENTATION_ONLY]),
  ["session-repository-check-failed", PRESENTATION_ONLY],
  // An update check's result reaches the session's repository status in its
  // payload. Its emitter reads the detail again when the check moved the
  // session's base, which the session's information shows.
  ["session-repository-checked", PRESENTATION_ONLY],
  // A turn's start writes only its agent run, which the payload carries for the
  // viewers' detail and the project pages' list; a running turn steers, so AI
  // access is read again.
  ...[
    "claude-stream-turn-active",
    "codex-app-server-turn-active",
    "codex-app-server-turn-idle",
    "opencode-server-turn-active",
    "opencode-server-turn-idle"
  ].map((reason) => [reason, ACCESS_ONLY]),
  // Claude checkpoints its turn just before it writes the run idle, so its end is
  // the last read of the finished turn's detail and renewal; the list holds no
  // agent run and follows the summary's turn activity.
  ...["agent-terminal-closed", "assistant-routing-changed", "claude-stream-turn-idle", "codex-app-server-blocked",
    "codex-app-server-failed"]
    .map((reason) => [reason, NOT_LIST]),
  // A turn's checkpoint records its commit as a background task, which AI access
  // does not read; each engine's turn end reads access itself.
  ...[
    "claude-stream-message-delivered",
    "opencode-credential-failure",
    "opencode-provider-failure",
    "session-turn-checkpoint-updated"
  ].map((reason) => [reason, NOT_ACCESS]),
  // The plan's state changed (it entered Checking, stopped, or ended: Done, archived or replaced). The session list
  // shows whether a session's plan is Checking, so its project pages read the list again; the plan view reads the plan
  // on work-plan-changed, and a running check's part updates publish only that.
  ["plan-state-changed", LIST_ONLY]
]);

function normalizedClientRefresh(value = {}) {
  const source = record(value);
  return Object.fromEntries(CLIENT_REFRESH_READS
    .filter((read) => typeof source[read] === "boolean")
    .map((read) => [read, source[read]]));
}

function sessionRealtimePayload(sessionId, { session: sessionValue, originId, projectSlug, reason, payload }) {
  const source = record(sessionValue);
  const nestedSession = record(source.session);
  const session = Object.keys(nestedSession).length > 0 ? nestedSession : source;
  const id = String(source.sessionId || source.id || nestedSession.sessionId || nestedSession.id || "").trim()
    || sessionId;
  const origin = String(source.originId || record(source.input).originId || "").trim()
    || String(originId || "").trim();
  const revision = Number(session.revision);
  const status = String(session.status || "").trim();
  const sessionRefresh = normalizedClientRefresh(source.clientRefresh);
  const additionalPayload = record(payload);
  const additionalRefresh = normalizedClientRefresh(additionalPayload.clientRefresh);
  // A conversation's live text and transcript reach its viewers through their
  // conversation subscription, never through the session change.
  const {
    clientRefresh: _clientRefresh,
    conversationLogPatch: _conversationLogPatch,
    conversationStream: _conversationStream,
    ...additionalFields
  } = additionalPayload;
  void _clientRefresh;
  void _conversationStream;
  // Which saved turn the change wrote, never its text: a row written outside the engine's own output (a steered
  // message's reply, a message to another project, a zap or routing notice) reaches no conversation subscription, so
  // an open chat reads its saved turns again by this (11 Dec 2026: such rows showed only after a reload).
  const changedTurnId = _conversationLogPatch?.type === "upsert-turn" ? String(_conversationLogPatch.turn?.turnId || "").trim() : "";
  const context = currentProjectRequestContext();
  const clientRefresh = {
    ...CLIENT_REFRESH_BY_REASON.get(String(reason || "").trim()),
    ...sessionRefresh,
    ...additionalRefresh
  };
  return {
    sessionId: id,
    ...(Number.isSafeInteger(revision) && revision >= 0 ? { revision } : {}),
    ...(status ? { status } : {}),
    ...additionalFields,
    // A publisher that knows its session's project names it; work that runs
    // outside any request has no context to supply it.
    projectSlug: String(projectSlug || context?.slug || session.projectSlug || additionalFields.projectSlug || "").trim(),
    ...(Object.keys(clientRefresh).length > 0 ? { clientRefresh } : {}),
    ...(changedTurnId ? { conversationTurnChanged: changedTurnId } : {}),
    ...(origin ? { originId: origin } : {}),
    ...(reason ? { reason } : {})
  };
}

// What a project page needs about a change in one of its sessions: the
// session's identity and state, the reads it invalidates, whether its agent
// turn runs, the source paths a turn's checkpoint changed, and the small
// notices project pages show. Nothing a session's viewers render, such as
// streamed text or turn details, is summarized.
const SUMMARY_NOTICE_FIELDS = Object.freeze([
  "approvalId",
  "approvalSender",
  "canonicalCommit",
  "repositoryUpdateCheck",
  "repositoryUpdateCheckError",
  "turnChangedPaths"
]);

function sessionSummaryPayload(full) {
  const turn = record(record(full.agentSession).turn);
  const run = record(full.agentRun);
  return {
    sessionId: full.sessionId,
    ...Object.fromEntries(["revision", "status", ...SUMMARY_NOTICE_FIELDS, "projectSlug", "clientRefresh", "originId", "reason"]
      .filter((field) => full[field] !== undefined)
      .map((field) => [field, full[field]])),
    ...(Object.keys(turn).length > 0 ? { agentSession: { turn: { active: turn.active === true } } } : {}),
    ...(Object.keys(run).length > 0 ? { agentRun: { active: run.active === true } } : {})
  };
}

/**
 * @param {object} options
 * @param {RuntimeEvents} options.events
 */
function createSessionChangedPublisher({ events }) {
  return async function publishSessionChanged(sessionIdValue = "", options = {}) {
    const {
      operation = "updated",
      originId: eventOriginId = "",
      payload = null,
      projectSlug: sessionProjectSlug = "",
      reason = "",
      session = null
    } = options;
    const id = String(sessionIdValue || "").trim();
    const reasonId = String(reason || "").trim();
    // A streamed delta carries only the conversation's live text, which its
    // subscribers receive natively: no page or listener reads it as a change.
    if (!id || reasonId === "assistant-stream") {
      return null;
    }
    const fullPayload = Object.freeze(sessionRealtimePayload(id, {
      session,
      originId: eventOriginId,
      projectSlug: sessionProjectSlug,
      reason,
      payload
    }));
    const projectSlug = fullPayload.projectSlug;
    const change = {
      source: "vibe64",
      entity: "session",
      operation: String(operation || "updated").trim() || "updated",
      entityId: id,
      scope: Object.freeze({
        kind: "global",
        id: null
      }),
      occurredAt: new Date().toISOString()
    };
    // A change outside any project has no page to reach.
    const published = await events.publish(Object.freeze({
      ...change,
      type: "entity.changed",
      realtime: Object.freeze({
        audience: projectSlug ? { room: vibe64SessionViewersRoom(projectSlug, fullPayload.sessionId) } : "none",
        event: VIBE64_SESSION_CHANGED_EVENT,
        payload: fullPayload
      })
    }));
    if (projectSlug && !VIEWER_ONLY_REASONS.has(reasonId)) {
      // The summary is a second delivery of the same change, not a domain
      // change of its own: listeners of session changes match "entity.changed".
      await events.publish(Object.freeze({
        ...change,
        type: "entity.summary",
        realtime: Object.freeze({
          audience: { room: vibe64ProjectSessionsRoom(projectSlug) },
          event: VIBE64_SESSION_SUMMARY_CHANGED_EVENT,
          payload: Object.freeze(sessionSummaryPayload(fullPayload))
        })
      }));
    }
    return published;
  };
}

export {
  createSessionChangedPublisher,
  vibe64ProjectSessionsRoom,
  vibe64SessionViewersRoom,
  VIBE64_OUTPUTS_CLIENT_REFRESH_PAYLOAD
};
