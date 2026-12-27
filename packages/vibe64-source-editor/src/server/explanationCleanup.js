
import { currentProjectScopeKey } from "@local/vibe64-core/server/projectRequestContext";

import {
  sourceEditorAgentOperationOptions,
  sourceEditorExecutionProfileRequest,
  sourceEditorExecutionProfileSnapshot
} from "./explanationProfile.js";
import {
  deleteSourceEditorExplanationAgentThread,
  mutateSourceEditorExplanationCleanupRecords,
  normalizeSourceEditorExplanation,
  readSourceEditorExplanationCleanupRecord,
  readSourceEditorExplanationRecord,
  removeSourceEditorExplanationCleanupRecord,
  removeSourceEditorHelper,
  shouldCleanupSourceEditorExplanationRecord,
  sourceEditorCleanupActiveIds,
  sourceEditorExplanationMemoryKey,
  sourceEditorExplanationOwnedBy,
  sourceEditorHelperRoot,
  writeSourceEditorExplanation
} from "./explanationRecords.js";
import { sourceEditorExplanationWithMessage, withSourceEditorExplanationFreshness } from "./explanationStream.js";
import { isRecord, toText } from "@jskit-ai/kernel/shared/support/normalize";
import { sourceEditorError } from "./sourceFiles.js";

// Stopping, cleaning up and deleting source explanations, with the helper
// threads they used.

/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */
/** @typedef {import("./explanationRecords.js").SourceEditorExplanationChats} SourceEditorExplanationChats */

/**
 * @param {object} [context]
 * @param {string} [explanationId]
 * @param {object} [options]
 * @param {SourceEditorExplanationChats} options.explanationChats
 * @param {TerminalsService} options.terminals
 */
async function stopSourceEditorExplanation(context = {}, explanationId = "", {
  explanationChats,
  explanationTurns,
  terminals
} = {}) {
  const key = sourceEditorExplanationMemoryKey(context, explanationId);
  const pendingTurn = explanationTurns.get(key);
  if (pendingTurn) {
    const current = explanationChats.get(key);
    if (current) {
      explanationChats.set(key, { ...current, status: "stopping" });
    }
    pendingTurn.controller.abort();
    await pendingTurn.promise.catch((error) => {
      if (error?.name !== "AbortError") throw error;
    });
  }
  if (pendingTurn && !explanationChats.has(key)) {
    return normalizeSourceEditorExplanation({ id: explanationId, status: "stopped" });
  }
  let explanation = await readSourceEditorExplanationRecord(context, explanationId, { explanationChats });
  const assistantMessageId = explanation.messages.findLast((entry) => entry.role === "assistant")?.id;
  const cleanupRecord = await readSourceEditorExplanationCleanupRecord(context, explanationId);
  const threadId = toText(explanation.agentThreadId);
  const turnId = toText(explanation.agentTurnId);
  if (!pendingTurn && threadId && turnId && cleanupRecord?.helper) {
    // Its execution id is the one the helper's turn reported, or none, and its conversation, AI and profile its kept
    // owner's (readSourceEditorExplanationCleanupRecord): a helper with no kept owner has no conversation to stop, and
    // the record's own conversation and AI are never used.
    const helper = cleanupRecord.helper;
    sourceEditorHelperRoot(context, helper);
    const stopped = helper.conversationId ? await terminals.stopEphemeralAgentConversation(helper.scope, {
      conversationId: helper.conversationId,
      runId: helper.runId,
      cleanupExecutionId: helper.executionId,
      executionProfile: helper.executionProfile
    }, { assistantSelection: helper.selection, vibe64User: context.vibe64User }) : { ok: true };
    if (stopped?.ok !== true) {
      throw sourceEditorError(
        stopped?.error || "The source explanation could not be stopped.",
        stopped?.code || "vibe64_source_explanation_agent_interrupt_unconfirmed"
      );
    }
  } else if (!pendingTurn && threadId && turnId) {
    const result = await terminals.interruptDetachedAgentChatTurn(context.sessionId, {
      executionProfile: sourceEditorExecutionProfileSnapshot(explanation.executionProfile) ||
        sourceEditorExecutionProfileRequest(),
      threadId,
      turnId
    }, sourceEditorAgentOperationOptions(context, {}, {
      providerId: explanation.executionProfile?.providerId
    }));
    if (result?.ok !== true) {
      throw sourceEditorError(
        result?.error || "The agent service did not confirm that this source explanation was stopped.",
        result?.code || "vibe64_source_explanation_agent_interrupt_unconfirmed",
        isRecord(result) ? result : { interruptResult: result ?? null },
        result?.statusCode || 502
      );
    }
  }
  // Do not yield between checking the current request and publishing its stopped state.
  const current = explanationChats.get(
    sourceEditorExplanationMemoryKey(context, explanationId)
  );
  const lastAssistant = current?.messages.findLast((entry) => entry.role === "assistant");
  if (!current || current.agentThreadId !== threadId || current.agentTurnId !== turnId ||
      lastAssistant?.id !== assistantMessageId) {
    return withSourceEditorExplanationFreshness(context, await readSourceEditorExplanationRecord(context, explanationId, {
      explanationChats
    }));
  }
  explanation = current;
  if (lastAssistant?.id) {
    explanation = sourceEditorExplanationWithMessage(explanation, lastAssistant.id, {
      status: "stopped",
      text: lastAssistant.text || "Stopped."
    });
  }
  return withSourceEditorExplanationFreshness(context, await writeSourceEditorExplanation(context, {
    ...explanation,
    error: "",
    status: "stopped"
  }, {
    explanationChats
  }));
}

/**
 * @param {object} [context]
 * @param {object} [input]
 * @param {object} [options]
 * @param {SourceEditorExplanationChats} options.explanationChats
 * @param {TerminalsService} options.terminals
 */
async function cleanupSourceEditorExplanations(context = {}, input = {}, {
  all = false,
  explanationChats,
  explanationOwners = new Map(),
  explanationTurns,
  terminals
} = {}) {
  const activeIds = sourceEditorCleanupActiveIds(input.activeExplanationIds);
  const originId = toText(input.originId);
  const cleaned = [];
  const cleanedHelpers = [];
  const failures = [];
  const nowMs = Date.now();

  const tasks = [...explanationTurns.values()].filter((task) => task.sessionId === context.sessionId &&
    task.projectScope === currentProjectScopeKey() && (all || shouldCleanupSourceEditorExplanationRecord(task, {
    activeIds,
    nowMs,
    originId
  })));
  for (const task of tasks) task.controller.abort();
  await Promise.allSettled(tasks.map((task) => task.promise));

  const remaining = await mutateSourceEditorExplanationCleanupRecords(context, async (records) => {
    const nextRecords = [];
    for (const record of records) {
      if (!all && !shouldCleanupSourceEditorExplanationRecord(record, {
        activeIds,
        nowMs,
        originId
      })) {
        nextRecords.push(record);
        continue;
      }

      try {
        const key = sourceEditorExplanationMemoryKey(context, record.id);
        const agentCleanup = await deleteSourceEditorExplanationAgentThread(context, record, {
          terminals
        });
        explanationChats.delete(key);
        if (record.helper) cleanedHelpers.push(record.helper);
        cleaned.push({
          id: record.id,
          status: toText(agentCleanup?.status || "deleted"),
          threadId: record.agentThreadId
        });
      } catch (error) {
        failures.push({
          code: toText(error?.code || "vibe64_source_explanation_cleanup_failed"),
          error: toText(error?.message || "Source explanation cleanup failed."),
          id: record.id,
          threadId: record.agentThreadId
        });
        nextRecords.push(record);
      }
    }
    return nextRecords;
  });

  for (const helper of cleanedHelpers) await removeSourceEditorHelper(context, helper);
  forgetSourceEditorExplanationsInMemory(context, {
    activeIds,
    all,
    explanationChats,
    explanationOwners,
    keptIds: new Set(remaining.map((record) => record.id)),
    nowMs,
    originId,
    runningKeys: new Set([...explanationTurns].filter(([, task]) => !tasks.includes(task)).map(([key]) => key))
  });
  return {
    activeIds: [...activeIds],
    cleaned,
    failureCount: failures.length,
    failures,
    remainingCount: remaining.length
  };
}

/**
 * Forgets the caller's explanations of this session kept only in memory (answered from the cache, or whose helper is
 * already gone, so no ledger record names them) by the rule the ledger's records follow: its page asks, it is 30
 * minutes old and not active, or the session closes. One still running, or still named by a kept record, stays.
 */
function forgetSourceEditorExplanationsInMemory(context, {
  activeIds,
  all,
  explanationChats,
  explanationOwners,
  keptIds,
  nowMs,
  originId,
  runningKeys
}) {
  const sessionPrefix = `${currentProjectScopeKey()}\0${toText(context.sessionId)}:`;
  for (const [key, record] of [...explanationChats]) {
    if (!key.startsWith(sessionPrefix) || runningKeys.has(key)) continue;
    const id = key.slice(sessionPrefix.length);
    if (keptIds.has(id)) continue;
    if (explanationOwners.has(key) && !sourceEditorExplanationOwnedBy(context, explanationOwners.get(key))) continue;
    if (all || shouldCleanupSourceEditorExplanationRecord({
      createdAt: record.createdAt,
      id,
      originId: record.ownerOriginId,
      updatedAt: record.updatedAt
    }, { activeIds, nowMs, originId })) {
      explanationChats.delete(key);
    }
  }
}

/**
 * @param {object} [context]
 * @param {string} [explanationId]
 * @param {object} [options]
 * @param {SourceEditorExplanationChats} options.explanationChats
 * @param {TerminalsService} options.terminals
 */
async function deleteSourceEditorExplanation(context = {}, explanationId = "", {
  explanationChats,
  explanationTurns,
  terminals
} = {}) {
  const key = sourceEditorExplanationMemoryKey(context, explanationId);
  const pendingTurn = explanationTurns.get(key);
  pendingTurn?.controller.abort();
  await pendingTurn?.promise.catch(() => null);
  const explanation = await readSourceEditorExplanationCleanupRecord(context, explanationId) || explanationChats.get(key);
  if (!explanation) {
    return {
      agentCleanup: {
        ok: true,
        status: "notFound"
      },
      deleted: false
    };
  }
  const agentCleanup = await deleteSourceEditorExplanationAgentThread(context, explanation, {
    terminals
  });
  explanationChats.delete(key);
  await removeSourceEditorExplanationCleanupRecord(context, explanationId);
  return {
    agentCleanup,
    deleted: true
  };
}

export {
  cleanupSourceEditorExplanations,
  deleteSourceEditorExplanation,
  stopSourceEditorExplanation
};
