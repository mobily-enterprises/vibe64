import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { VIBE64_AGENT_HELPER_WORKLOAD_LIMITS, vibe64AgentExecutionProfileAuditSnapshot } from "@local/vibe64-runtime/shared";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import {
  forgetHelperExecution,
  helperCleanupRequest,
  keepHelperExecution,
  keepHelperOwner,
  projectHelperExecutions
} from "./helperExecutions.js";

// One lifecycle for short tool-less assistant helpers (session naming, Save
// commit subjects, prompt hints). Each feature supplies only its prompt and the
// durable record that retains the helper until its native conversation closes:
// record = { read() -> helper | null, write(helper), retire() }.
// prompt(profile) returns the turn's text for the resolved execution profile.
// fail(message, code, reason, details) builds the feature's own error; reason is
// one of cleanup_paths_invalid, cleanup_failed, failed, conversation_missing or
// execution_profile_missing. Every cleanup error carries a cleanup reason; one
// raised before the turn ran is marked beforeTurn, and one raised after a failed
// turn keeps that failure as its cause.

// A turn nobody can cancel gets a signal that never aborts.
const UNCANCELLED = new AbortController().signal;

function executionProfileSnapshot(value) {
  try {
    return vibe64AgentExecutionProfileAuditSnapshot(value);
  } catch {
    return null;
  }
}

function helperRoot(stateRoot, id) {
  return path.join(stateRoot, "assistant-helpers", id);
}

async function cleanupAssistantHelper(options = {}) {
  try {
    await closeAssistantHelper(options);
  } catch (error) {
    if (error?.reason === "cleanup_failed" || error?.reason === "cleanup_paths_invalid") throw error;
    throw options.fail(
      error?.message || "The assistant helper could not be closed. Cleanup will be retried when this session closes.",
      error?.code,
      "cleanup_failed",
      error?.details
    );
  }
}

async function closeAssistantHelper({ agent, fail, prefix, record, stateRoot, vibe64User = null } = {}) {
  const helper = await record.read();
  if (!helper) return;
  const id = normalizeText(helper.scope?.id);
  const root = helperRoot(stateRoot, id);
  if (
    !new RegExp(`^${prefix}_[a-f0-9-]+$`, "u").test(id) ||
    helper.scope.workdir !== path.join(root, "workdir") ||
    helper.scope.runtimeRoot !== path.join(root, "runtime")
  ) {
    throw fail("The saved assistant helper has invalid cleanup paths.", undefined, "cleanup_paths_invalid");
  }
  // The record is a session's to write (a background task's, an artifact's): its cleanup deletes the conversation, with
  // the AI and profile, its turn reported, kept where no session writes, and stops only the execution its turn reported
  // (helperExecutions.js). A helper whose owner was never kept there is the editor's to close by removing its folder
  // alone: its record's conversation and AI are never used.
  const cleanup = await helperCleanupRequest(projectHelperExecutions(stateRoot), id, helper.executionId);
  if (cleanup) {
    const deleted = await agent.deleteEphemeralConversation(helper.scope, cleanup.input, {
      assistantSelection: cleanup.assistantSelection,
      vibe64User
    });
    if (deleted?.ok !== true) {
      throw fail(
        deleted?.error || "The assistant helper could not be closed. Cleanup will be retried when this session closes.",
        deleted?.code,
        "cleanup_failed",
        deleted?.details
      );
    }
  }
  // Retire ownership after native cleanup, before removing the workdir a
  // cleanup retry would need.
  await record.retire();
  await removeTree(root);
  await forgetHelperExecution(projectHelperExecutions(stateRoot), id);
}

async function runAssistantHelperTurn({
  agent,
  fail,
  outputSchema,
  prefix,
  profile,
  // How long the whole turn may take: its workload's time limit.
  deadlineMs = VIBE64_AGENT_HELPER_WORKLOAD_LIMITS[profile.workloadId].timeoutMs,
  prompt,
  promptLabel,
  record,
  resolveIdentity,
  signal = UNCANCELLED,
  stableContext,
  stateRoot,
  vibe64User = null
} = {}) {
  const cleanup = () => cleanupAssistantHelper({ agent, fail, prefix, record, stateRoot, vibe64User });
  // The record retains a failed cleanup across restarts. Close its exact
  // native conversation before starting another helper.
  try {
    await cleanup();
  } catch (error) {
    error.beforeTurn = true;
    throw error;
  }
  const { connectionIdentity, selection } = await resolveIdentity();
  const id = `${prefix}_${randomUUID()}`;
  const root = helperRoot(stateRoot, id);
  const helper = {
    scope: {
      id,
      environment: {},
      runtimeRoot: path.join(root, "runtime"),
      workdir: path.join(root, "workdir"),
      stableContext
    },
    selection,
    connectionIdentity,
    conversationId: "",
    runId: "",
    executionId: ""
  };
  const kept = projectHelperExecutions(stateRoot);
  // The helper's owner is kept before its record is written, and again with each fact its turn reports.
  const keepOwner = () => keepHelperOwner(kept, id, {
    conversationId: helper.conversationId,
    selection,
    executionProfile: helper.executionProfile ?? null
  });
  const retain = () => record.write(helper);
  // The whole turn keeps to its workload's time limit, its process's start included: the limit is not one more wait
  // after a start and before a stop that take their own time.
  const turnSignal = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
  const options = {
    assistantSelection: selection,
    vibe64User,
    expectedConnectionIdentity: connectionIdentity,
    signal: turnSignal,
    async onEvent(event = {}) {
      if (event.type === "thread" || event.type === "turn") {
        if (normalizeText(event.threadId)) {
          helper.conversationId = normalizeText(event.threadId);
          await keepOwner();
        }
        if (event.type === "turn") helper.runId = normalizeText(event.turnId);
      } else if (event.type === "helper-execution") {
        helper.executionId = normalizeText(event.executionId);
        if (helper.executionId) await keepHelperExecution(kept, id, helper.executionId);
      } else {
        return;
      }
      await retain();
    }
  };
  let result;
  let resolvedProfile = null;
  let failure;
  try {
    await keepOwner();
    await retain();
    await mkdir(helper.scope.workdir, { recursive: true });
    await mkdir(helper.scope.runtimeRoot, { recursive: true });
    turnSignal.throwIfAborted();
    const executionProfile = await agent.resolveEphemeralExecutionProfile(helper.scope, profile, options);
    resolvedProfile = vibe64AgentExecutionProfileAuditSnapshot(executionProfile);
    helper.executionProfile = resolvedProfile;
    await keepOwner();
    await retain();
    turnSignal.throwIfAborted();
    result = await agent.runEphemeralChatTurn(helper.scope, {
      executionProfile,
      outputSchema,
      prompt: prompt(resolvedProfile),
      promptLabel
    }, options);
    if (result?.ok !== true) {
      throw fail(result?.error || "The assistant helper did not finish.", result?.code, "failed");
    }
    if (!helper.conversationId) {
      throw fail("The assistant helper did not identify its native conversation.", undefined, "conversation_missing");
    }
  } catch (error) {
    failure = error;
  }
  try {
    await cleanup();
  } catch (error) {
    if (failure && error !== failure) error.cause = failure;
    failure = error;
  }
  if (failure) throw failure;
  // The helper must report running on exactly the profile it was given.
  const executionProfile = executionProfileSnapshot(result.executionProfile);
  if (
    !executionProfile ||
    executionProfile.profileId !== profile.profileId ||
    executionProfile.workloadId !== profile.workloadId ||
    JSON.stringify(executionProfile) !== JSON.stringify(resolvedProfile)
  ) {
    throw fail("The assistant helper did not provide a verified execution profile.", undefined, "execution_profile_missing");
  }
  return { executionProfile, text: result.text };
}

/**
 * The record a session background task keeps for its helper.
 */
function backgroundTaskHelperRecord(agentContext = {}, taskId = "") {
  const { runtime, session } = agentContext;
  const sessionId = session.sessionId;
  const write = (assistantHelper, kind) => runtime.store.writeBackgroundTaskEvent(sessionId, taskId, {
    event: { kind },
    patch: { assistantHelper }
  });
  return {
    async read() {
      const task = agentContext.renewalCleanup
        ? (await runtime.store.readSessionForRenewal(sessionId)).backgroundTasks.find(({ id }) => id === taskId)
        : await runtime.store.readBackgroundTask(sessionId, taskId);
      return task?.assistantHelper || null;
    },
    write: (helper) => write(helper, "naming-helper"),
    async retire() {
      const clear = () => write(null, "naming-helper-closed");
      if (agentContext.renewalCleanup) await runtime.store.mutateSessionForRenewal(sessionId, clear);
      else await clear();
    }
  };
}

function cleanupBackgroundTaskHelper({ agent, agentContext = {}, fail, prefix, taskId } = {}) {
  return cleanupAssistantHelper({
    agent,
    fail,
    prefix,
    record: backgroundTaskHelperRecord(agentContext, taskId),
    stateRoot: agentContext.runtime.stateRoot,
    vibe64User: agentContext.vibe64User
  });
}

function runBackgroundTaskHelperTurn({ agent, agentContext = {}, fail, prefix, profile, taskId, ...turn } = {}) {
  return runAssistantHelperTurn({
    ...turn,
    agent,
    fail,
    prefix,
    profile,
    record: backgroundTaskHelperRecord(agentContext, taskId),
    async resolveIdentity() {
      const decision = await agent.resolveAssistantPurpose({ purpose: profile.workloadId }, agentContext);
      if (!decision.available) throw fail(decision.message, decision.reasonCode, "failed");
      return { connectionIdentity: decision.connectionIdentity, selection: decision.effectiveSelection };
    },
    stateRoot: agentContext.runtime.stateRoot,
    vibe64User: agentContext.vibe64User
  });
}

export {
  cleanupAssistantHelper,
  cleanupBackgroundTaskHelper,
  runAssistantHelperTurn,
  runBackgroundTaskHelperTurn
};
