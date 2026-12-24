import assert from "node:assert/strict";
import test from "node:test";
import {
  VIBE64_SESSION_STATUS,
  assertRenewalSuccessorLink,
  assertSafeAgentRunId,
  assertSafeBackgroundTaskId,
  assertSafeMetadataName,
  genuineLearningBinding,
  normalizeSessionListOptions,
  normalizeVibe64AgentRunState,
  sessionIsUnfinishedRenewalRecord,
  sessionListMayIncludeArchived,
  sessionStatusMatchesListOptions
} from "@local/vibe64-runtime/server/sessionRecordRules";
import { plainSessionView, sessionHasRenewalHandover } from "@local/vibe64-runtime/server/sessionRuntimeChecks";

const UNSAFE_NAMES = ["../x", "a/b", "a\\b", "", "   ", ".hidden", "-lead", "x".repeat(200)];

test("a metadata name, agent run id or background task id that could become a path is refused with its own code", () => {
  const cases = [
    [assertSafeMetadataName, "vibe64_invalid_metadata_name"],
    [assertSafeAgentRunId, "vibe64_invalid_agent_run_id"],
    [assertSafeBackgroundTaskId, "vibe64_invalid_background_task_id"]
  ];
  for (const [assertSafe, code] of cases) {
    for (const name of UNSAFE_NAMES) {
      assert.throws(() => assertSafe(name), (error) => error.code === code, `${code} for ${JSON.stringify(name)}`);
    }
    assert.equal(assertSafe(" fine-name_1.x "), "fine-name_1.x");
  }
});

test("a session list asks only for a known status group and known statuses", () => {
  assert.throws(
    () => normalizeSessionListOptions({ statusGroup: "everything" }),
    (error) => error.code === "vibe64_invalid_session_list_status_group" && /everything/u.test(error.message)
  );
  assert.throws(() => normalizeSessionListOptions({ statuses: ["nonsense"] }), (error) => error.code === "vibe64_invalid_session_status");
  for (const statusGroup of ["", "all", "open", "archived"]) {
    assert.equal(normalizeSessionListOptions({ statusGroup }).statusGroup, statusGroup);
  }
  assert.deepEqual([...normalizeSessionListOptions({ statuses: ["active", "", "archived"] }).statuses], ["active", "archived"]);
});

test("a session list reads the archive only when its group or statuses can include archived sessions", () => {
  const may = (options) => sessionListMayIncludeArchived(normalizeSessionListOptions(options));
  assert.equal(may({}), true);
  assert.equal(may({ statusGroup: "all" }), true);
  assert.equal(may({ statusGroup: "archived" }), true);
  assert.equal(may({ statusGroup: "open" }), false);
  assert.equal(may({ statuses: ["active"] }), false);
  assert.equal(may({ statuses: ["active", "archived"] }), true);
});

test("a session list never shows a renewal's hidden statuses and filters the rest by group and status", () => {
  const matches = (status, options) => sessionStatusMatchesListOptions(status, normalizeSessionListOptions(options));
  assert.equal(matches(VIBE64_SESSION_STATUS.RENEWAL_PENDING, {}), false);
  assert.equal(matches(VIBE64_SESSION_STATUS.RENEWAL_ACTIVATING, {}), false);
  assert.equal(matches("", {}), true);
  assert.equal(matches(VIBE64_SESSION_STATUS.ARCHIVED, { statusGroup: "open" }), false);
  assert.equal(matches(VIBE64_SESSION_STATUS.ACTIVE, { statusGroup: "archived" }), false);
  assert.equal(matches(VIBE64_SESSION_STATUS.ARCHIVED, { statusGroup: "archived" }), true);
  assert.equal(matches(VIBE64_SESSION_STATUS.BLOCKED, { statuses: ["active"] }), false);
  assert.equal(matches(VIBE64_SESSION_STATUS.BLOCKED, { statuses: ["blocked"] }), true);
});

test("an unknown agent run state is refused and a missing one starts", () => {
  assert.throws(() => normalizeVibe64AgentRunState("bogus"), (error) => error.code === "vibe64_invalid_agent_run_state");
  assert.equal(normalizeVibe64AgentRunState(""), "starting");
});

const ATTEMPT_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
function learningBinding(overrides = {}) {
  return {
    schemaVersion: 1,
    learnerId: "learner-1",
    attemptId: ATTEMPT_ID,
    pin: { course: { id: "c" }, topic: { id: "t" }, lesson: { id: "l" } },
    noExercise: false,
    conversationId: "session-1",
    ...overrides
  };
}

test("only a whole, exact lesson binding for this very session counts as a genuine learning binding", () => {
  const genuine = (binding, sessionId = "session-1") => genuineLearningBinding(
    typeof binding === "string" ? binding : JSON.stringify(binding),
    sessionId
  );
  assert.equal(genuine(learningBinding()), true);
  assert.equal(genuine(learningBinding({ extra: 1 })), false, "an extra key");
  const { pin: _pin, ...withoutPin } = learningBinding();
  assert.equal(genuine({ ...withoutPin, other: 1 }), false, "no pin");
  assert.equal(genuine(learningBinding({ conversationId: "session-2" })), false, "another conversation");
  assert.equal(genuine(learningBinding(), "session-2"), false, "another session id");
  assert.equal(genuine(learningBinding({ schemaVersion: 2 })), false);
  assert.equal(genuine(learningBinding({ attemptId: "not-a-uuid" })), false);
  assert.equal(genuine(learningBinding({ noExercise: true })), false, "a no-exercise binding is not a practice binding");
  assert.equal(genuine(learningBinding({ pin: { course: {}, topic: {} } })), false);
  assert.equal(genuine("{not json"), false);
  assert.equal(genuine("[]"), false);
  assert.equal(genuine("null"), false);
});

const HANDOVER_HASH = "a".repeat(64);
function acknowledgedMetadata(overrides = {}) {
  return {
    agent_briefing_delivered: "yes",
    agent_renewal_seed_acknowledged_at: "2026-08-24T01:03:00.000Z",
    agent_renewal_seed_handover_hash: HANDOVER_HASH,
    agent_renewal_seed_operation_id: "operation-1",
    agent_renewal_seed_thread_id: "thread-1",
    agent_renewal_seed_turn_id: "turn-1",
    renewal_id: "renewal-1",
    renewed_from: "source-1",
    ...overrides
  };
}

test("a renewed session has its handover only when the assistant acknowledged every part of it or it was delivered whole", () => {
  const has = (metadata) => sessionHasRenewalHandover({ metadata });
  assert.equal(has(acknowledgedMetadata()), true);
  for (const name of [
    "agent_briefing_delivered",
    "agent_renewal_seed_acknowledged_at",
    "agent_renewal_seed_handover_hash",
    "agent_renewal_seed_operation_id",
    "agent_renewal_seed_thread_id",
    "agent_renewal_seed_turn_id",
    "renewal_id",
    "renewed_from"
  ]) {
    assert.equal(has(acknowledgedMetadata({ [name]: "" })), false, `acknowledged without ${name}`);
  }
  assert.equal(has(acknowledgedMetadata({ agent_briefing_delivered: "no" })), false);
  assert.equal(has(acknowledgedMetadata({ agent_renewal_seed_handover_hash: "z".repeat(64) })), false, "a non-hex hash");
  assert.equal(has(acknowledgedMetadata({ agent_renewal_seed_handover_hash: "a".repeat(63) })), false, "a short hash");

  assert.equal(has({ renewal_handover_delivered_at: "2026-08-24T01:04:00.000Z", renewal_id: "r", renewed_from: "s" }), true);
  assert.equal(has({ renewal_handover_delivered_at: "2026-08-24T01:04:00.000Z", renewed_from: "s" }), false);
  assert.equal(has({ renewal_handover_delivered_at: "2026-08-24T01:04:00.000Z", renewal_id: "r" }), false);
  assert.equal(has({ renewal_id: "r", renewed_from: "s" }), false);
  assert.equal(sessionHasRenewalHandover({}), false);
  assert.equal(sessionHasRenewalHandover({ metadata: "text" }), false);
});

test("a plain session view of an archived session names its archive, and any session says where its source is", () => {
  const archived = plainSessionView({
    archived: true,
    archivePath: "/archive/one.tar.gz",
    archiveMetadataPath: "/archive/one.json",
    archivedAt: "2026-08-24T01:04:00.000Z",
    metadata: {},
    sessionId: "session-1",
    status: VIBE64_SESSION_STATUS.ARCHIVED
  });
  assert.equal(archived.archived, true);
  assert.equal(archived.archivePath, "/archive/one.tar.gz");
  assert.equal(archived.archiveMetadataPath, "/archive/one.json");
  assert.equal(archived.status, "archived");
  assert.equal(archived.sourceReady, false);
  assert.equal(archived.companion.id, "genesis");
  assert.equal(archived.purpose, undefined);

  const open = plainSessionView({ metadata: {}, sessionId: "session-2" });
  assert.equal(open.archived, undefined);
  assert.equal(open.status, "active");
  assert.equal(open.revision, 1);
});

test("a plain session view of a learning session names its binding, and one whose binding does not match its scope is refused", () => {
  const binding = learningBinding({ conversationId: "session-1" });
  const metadata = { learning_session: JSON.stringify(binding) };
  const { conversationId: _conversationId, schemaVersion: _schemaVersion, ...learningScope } = binding;
  const learning = plainSessionView({ metadata, sessionId: "session-1", stateRoot: "/state" }, { learningScope });
  assert.equal(learning.purpose, "learning");
  assert.equal(learning.companion.id, "learning");
  assert.equal(learning.learning.attemptId, ATTEMPT_ID);

  assert.throws(
    () => plainSessionView({ metadata, sessionId: "session-1" }, { learningScope: { ...learningScope, learnerId: "someone-else" } }),
    (error) => error.code === "vibe64_learning_session_scope_mismatch"
  );
  assert.throws(
    () => plainSessionView({ metadata, sessionId: "session-1" }),
    (error) => error.code === "vibe64_learning_session_scope_mismatch"
  );
});

test("a renewal record is unfinished only while its status, ids and markers say a renewal is still under way", () => {
  const unfinished = (session) => sessionIsUnfinishedRenewalRecord(session);
  assert.equal(unfinished({ status: "renewal_pending", metadata: { renewal_id: "r1", renewed_from: "s1" } }), true);
  assert.equal(unfinished({ status: "renewal_pending", metadata: { renewal_id: "r1" } }), false);
  assert.equal(unfinished({ status: "renewal_pending", metadata: { renewal_id: "r1", renewed_from: "s1", renewal_finalized_at: "x" } }), false);
  assert.equal(unfinished({ status: "renewal_pending", metadata: { renewed_from: "s1" } }), false);
  assert.equal(unfinished({ status: "renewal_quiesced", metadata: { renewal_quiesced_id: "r1", renewal_quiesced_at: "x" } }), true);
  assert.equal(unfinished({ status: "renewal_quiesced", metadata: { renewal_quiesced_id: "r1" } }), false);
  assert.equal(unfinished({ status: "archived", metadata: { renewal_id: "r1", renewed_to: "s2" } }), true);
  assert.equal(unfinished({ status: "archived", metadata: { renewal_id: "r1" } }), false);
  assert.equal(unfinished({ status: "active", metadata: { renewal_id: "r1", renewed_from: "s1" } }), true);
  assert.equal(unfinished({ status: "active", metadata: { renewal_id: "r1", renewed_from: "s1", renewed_to: "s2" } }), false);
  assert.equal(unfinished({ status: "active", metadata: {} }), false);
  assert.equal(unfinished({}), false);
});

test("a renewal successor must carry the renewal's id and the source it renewed", () => {
  const link = { renewalId: "r1", sourceSessionId: "s1", successorSessionId: "s2" };
  assert.doesNotThrow(() => assertRenewalSuccessorLink({ renewal_id: "r1", renewed_from: "s1" }, link));
  for (const metadata of [{ renewal_id: "r2", renewed_from: "s1" }, { renewal_id: "r1", renewed_from: "s9" }, {}]) {
    assert.throws(
      () => assertRenewalSuccessorLink(metadata, link),
      (error) => error.code === "vibe64_session_renewal_link_mismatch" && error.message.includes("r1") && error.message.includes("s2")
    );
  }
});
