import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { authenticatedVibe64User } from "@local/vibe64-core/server/actionContext";
import { VIBE64_AGENT_HELPER_WORKLOAD_LIMITS, vibe64AgentExecutionProfileAuditSnapshot } from "@local/vibe64-runtime/shared";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import {
  forgetHelperExecution,
  helperCleanupRequest,
  keepHelperExecution,
  keepHelperOwner
} from "./helperExecutions.js";

/** @typedef {import("./types.js").TerminalsService} TerminalsService */

const DEFAULT_HELPER_TIMEOUT_MS = 120000;

/**
 * The original Colleague retained Helper lifetime. The parent supplies its own
 * private root, durable receipt and scope prefix (Colleague's summaries keep
 * "summary"); native execution remains with Terminals.
 * @param {object} dependencies
 * @param {TerminalsService} dependencies.terminals
 * @param {string} dependencies.root the parent's private folder for its Helper
 * @param {object} dependencies.receipt the parent's durable record of its Helper, with read() and write()
 * @param {string} [dependencies.scopePrefix]
 * @param {string} [dependencies.executionRoot] where the Helper's turns keep the execution each reported, which its
 *   cleanup alone stops (helperExecutions.js): a folder no session writes, for a receipt a session can write; root when
 *   none is named
 */
function createRetainedConversationHelper({
  terminals,
  root,
  receipt,
  scopePrefix = "summary",
  executionRoot = root
}) {
  if (!path.isAbsolute(root || "") || !path.isAbsolute(executionRoot || "") || !/^[a-z][a-z0-9]{0,31}$/u.test(scopePrefix)) {
    throw new TypeError("A retained Helper requires its original parent root and scope prefix.");
  }
  const scopePattern = new RegExp(`^${scopePrefix}_[a-f0-9-]+$`, "u");
  /**
   * The receipt keeps a Helper whose close is unconfirmed, so it is retried
   * before the next run. Its error names this parent's Helper and keeps the
   * native owner's reason and code.
   */
  function cleanupFailure(reason = "", cause = null) {
    const detail = String(reason || "").trim().slice(0, 512).replace(/[.\s]+$/u, "");
    const error = new AppError(409, `The ${scopePrefix} Helper could not be closed${detail ? `: ${detail}` : ""}. ` +
      `Retry before starting another ${scopePrefix}.`, {
      code: "vibe64_retained_helper_cleanup_failed",
      params: { scope: scopePrefix, reason: detail }
    });
    if (cause) error.cause = cause;
    return error;
  }
  async function cleanup(context) {
    const helper = await receipt.read();
    if (!helper) return;
    const helperRoot = path.join(root, helper.scope.id);
    if (!scopePattern.test(helper.scope.id) || helper.scope.workdir !== path.join(helperRoot, "workdir") ||
        helper.scope.runtimeRoot !== path.join(helperRoot, "runtime")) {
      throw cleanupFailure(
        `its saved ${scopePrefix} receipt has invalid cleanup paths`
      );
    }
    // The receipt may be one a session can write (a learner's review): it deletes only the conversation, with the AI
    // and profile, its turn reported, and stops only the execution it reported, each kept in executionRoot. One whose
    // owner was never kept there makes no native call.
    const cleanup = await helperCleanupRequest(executionRoot, helper.scope.id, helper.executionId);
    const result = cleanup ? await terminals.deleteEphemeralAgentConversation(helper.scope, cleanup.input, {
      assistantSelection: cleanup.assistantSelection,
      vibe64User: authenticatedVibe64User(context)
    }) : { ok: true };
    if (result?.ok !== true) {
      throw cleanupFailure(
        result?.error,
        Object.assign(new Error(result?.error || "Its close was not confirmed."), { code: result?.code })
      );
    }
    await receipt.write(null);
    await removeTree(helperRoot);
    await forgetHelperExecution(executionRoot, helper.scope.id);
  }

  async function requireHelper(context, workloadId) {
    const decision = await terminals.resolveAssistantPurpose({ purpose: workloadId }, { vibe64User: authenticatedVibe64User(context) });
    if (!decision.available) {
      const reason = decision.message ? String(decision.message).slice(0, 512) : "";
      throw new AppError(409, `${reason ? `${reason} ` : ""}Review Models, then try again.`, {
        code: "vibe64_colleague_helper_unavailable",
        params: { reason }
      });
    }
    return decision;
  }

  async function runHelper(context, { workloadId, stableContext, outputSchema, promptLabel, data, signal }) {
    const user = authenticatedVibe64User(context);
    await cleanup(context);
    let responseText, failure;
    try {
      signal.throwIfAborted();
      const decision = await requireHelper(context, workloadId);
      const id = `${scopePrefix}_${randomUUID()}`;
      const helperRoot = path.join(root, id);
      const helper = {
        scope: {
          id,
          workdir: path.join(helperRoot, "workdir"),
          runtimeRoot: path.join(helperRoot, "runtime"),
          environment: {},
          stableContext
        },
        selection: decision.effectiveSelection,
        connectionIdentity: decision.connectionIdentity,
        conversationId: "",
        runId: "",
        executionId: ""
      };
      // Its owner is kept before its receipt is written, and again with each fact its turn reports.
      const retain = async () => {
        await keepHelperOwner(executionRoot, id, {
          conversationId: helper.conversationId,
          selection: helper.selection,
          executionProfile: helper.executionProfile ?? null
        });
        await receipt.write(helper);
      };
      await retain();
      const options = {
        assistantSelection: helper.selection,
        vibe64User: user,
        expectedConnectionIdentity: helper.connectionIdentity,
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(VIBE64_AGENT_HELPER_WORKLOAD_LIMITS[workloadId]?.timeoutMs || DEFAULT_HELPER_TIMEOUT_MS)
        ]),
        async onEvent(event) {
          if (event.type === "thread") helper.conversationId = String(event.threadId || "");
          else if (event.type === "turn") helper.runId = String(event.turnId || "");
          else if (event.type === "helper-execution") helper.executionId = String(event.executionId || "");
          else return;
          if (event.type === "helper-execution" && helper.executionId) {
            await keepHelperExecution(executionRoot, id, helper.executionId);
          }
          await retain();
        }
      };
      await mkdir(helper.scope.workdir, { recursive: true, mode: 0o700 });
      await mkdir(helper.scope.runtimeRoot, { recursive: true, mode: 0o700 });
      const executionProfile = await terminals.resolveEphemeralAgentExecutionProfile(helper.scope, {
        profileId: "helper",
        workloadId
      }, options);
      helper.executionProfile = vibe64AgentExecutionProfileAuditSnapshot(executionProfile);
      await retain();
      const response = await terminals.runEphemeralAgentChatTurn(helper.scope, {
        executionProfile,
        outputSchema,
        promptLabel,
        prompt: JSON.stringify(data)
      }, options);
      if (response?.ok !== true || ["starting", "inProgress", "failed", "interrupted", "cancelled"].includes(response.status)) {
        const ended = { cancelled: "was cancelled", failed: "failed", interrupted: "was interrupted" }[response?.status] || "did not finish";
        throw new AppError(409, response?.error || `The Helper ${ended}. Try again.`, {
          code: response?.code || "vibe64_retained_helper_unfinished"
        });
      }
      responseText = response.text;
    } catch (error) {
      failure = error;
    }
    // A failed run keeps its own reason; its cleanup failure is the cause.
    try {
      await cleanup(context);
    } catch (error) {
      if (failure) failure.cause ??= error; else failure = error;
    }
    if (failure) throw failure;
    return responseText;
  }

  return Object.freeze({
    cleanup,
    runHelper
  });
}

export { createRetainedConversationHelper };
