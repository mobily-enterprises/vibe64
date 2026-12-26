import { excludeAgentGuidanceFromPracticeHistory, excludeGenesisManagedCopies, isPracticeProjectRuntime } from "./practiceAgentGuidance.js";
import {
  closeAssistantForChangeover,
  rememberAssistantBeforeChangeover,
  requireCompletedConversationRewind
} from "./assistantChangeover.js";
import { commitAgentGuidanceRefresh } from "./agentGuidanceCommit.js";
import { withMessageSpeaker } from "./sessionCommitIdentityRecord.js";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  GENESIS_BLUEPRINT_PATH,
  genesisProjectContractNeedsAttention,
  genesisProjectFileDiagnostic,
  genesisProjectFileUnreadable,
  inspectGenesisProjectFormat,
  inspectGenesisAgentIntegrations,
  syncGenesisAgentIntegrations,
  syncGenesisSkills,
  withinGenesisDeadline
} from "@local/vibe64-genesis/server";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { vibe64AssistantConversationKey, vibe64AssistantSelectionFromMetadata } from "@local/vibe64-runtime/shared";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { sessionHasActiveAgentRun } from "./serviceSessionRecords.js";

/** @typedef {import("./types.js").ServiceSessionAccess} ServiceSessionAccess */
/** @typedef {import("./types.js").ServiceWorkspacePreparation} ServiceWorkspacePreparation */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").InspectAgentSkills} InspectAgentSkills */
/** @typedef {import("./types.js").SessionAgentManager} SessionAgentManager */

/**
 * What a session's assistant needs before work reaches it: the previous assistant stopped on a
 * changeover, the routing selection prepared, and the agent skills synced inside the agent write.
 * @param {object} dependencies
 * @param {ServiceSessionAccess} dependencies.sessionAccess
 * @param {ServiceWorkspacePreparation} dependencies.workspacePreparation
 * @param {number} [dependencies.genesisTimeoutMs] how long the guidance refresh may hold a message
 * @param {InspectAgentSkills} dependencies.inspectAgentSkills
 * @param {RuntimeLogger} dependencies.logger
 * @param {ProjectService} dependencies.project
 * @param {SessionAgentManager} dependencies.sessionAgent
 */
function createServiceAssistantPreparation({
  env = {},
  sessionAccess,
  workspacePreparation,
  genesisTimeoutMs,
  inspectAgentSkills,
  logger,
  project,
  sessionAgent
}) {
  /**
   * Called inside the selection writer's existing session lock. Closing a
   * controller stops observation/execution, never deletes native history.
   */
  async function prepareAssistantChangeover(sessionId, context) {
    requireCompletedConversationRewind(context.session);
    const engineId = vibe64AssistantSelectionFromMetadata(context.session.metadata).engineId;
    const metadata = context.session.metadata;
    if (engineId === "codex" && metadata.agent_identity_provider === "codex" && metadata.agent_identity_conversation_id) {
      const modelProviderId = metadata.agent_identity_model_provider || "openai";
      const prefix = modelProviderId === "openai" ? "codex" : `codex_${modelProviderId}`;
      await context.runtime.store.writeMetadataValue(sessionId, `${prefix}_conversation_id`, metadata.agent_identity_conversation_id);
      await context.runtime.store.writeMetadataValue(sessionId, `${prefix}_conversation_workdir`, metadata.agent_identity_workdir);
      // Resuming a Codex thread can resume an active native goal. Pause it
      // before that resume so only the user's next Send starts work.
      await context.runtime.store.writeMetadataValue(sessionId, "codex_changeover_pause_goal", "yes");
    }
    const closed = await closeAssistantForChangeover(sessionAgent, sessionId, context);
    if (closed?.ok === false) return closed;
    const selection = vibe64AssistantSelectionFromMetadata(context.session.metadata);
    await rememberAssistantBeforeChangeover(context, vibe64AssistantConversationKey(selection));
    logOperationalEvent(logger, "info", {
      event: "vibe64.assistant_changeover.previous_stopped",
      component: "vibe64.agent_message",
      sessionId,
      engineId
    }, "Previous assistant stopped; its conversation is retained.");
    return { ok: true };
  }

  async function prepareRoutingSelection(sessionId, selection, context) {
    const previous = vibe64AssistantSelectionFromMetadata(context.session.metadata);
    if (previous.engineId !== selection.engineId) {
      const result = await prepareAssistantChangeover(sessionId, context);
      if (result?.ok === false) throw Object.assign(new Error(result.error || "The previous assistant could not stop."), result);
    }
    const preparation = sessionAgent.prepareSelection(sessionId, selection, context);
    if (preparation) await preparation;
  }

  /**
   * Commits what the refresh changed in files Git tracks (commitAgentGuidanceRefresh): Vibe64 decided to write them,
   * so no uncommitted change is left for the person's passes and checks to refuse. One that cannot be committed stays
   * as the refresh left it, and the message still goes.
   */
  async function commitRefresh(sessionId, projectRoot, changedFiles) {
    try {
      const { committed, skipped } = await commitAgentGuidanceRefresh(projectRoot, changedFiles);
      if (skipped) {
        logOperationalEvent(logger, "info", {
          component: "vibe64.agent_skills",
          event: "vibe64.agent_skills.refresh_commit_skipped",
          reason: skipped,
          sessionId
        }, "The refreshed agent guidance stays uncommitted: the session source cannot take a commit now.");
      } else if (committed.length) {
        logOperationalEvent(logger, "info", {
          component: "vibe64.agent_skills",
          event: "vibe64.agent_skills.refresh_committed",
          files: committed.length,
          sessionId
        }, "The refreshed agent guidance was committed.");
      }
    } catch (error) {
      logOperationalEvent(logger, "warn", {
        code: error?.code || error?.name,
        component: "vibe64.agent_skills",
        error: String(error?.message || error),
        event: "vibe64.agent_skills.refresh_commit_failed",
        sessionId
      }, "The refreshed agent guidance could not be committed; it stays uncommitted.");
    }
  }

  /**
   * Refreshes the project's agent skills and integrations when Genesis reports them missing or outdated. Genesis
   * reports the copies Git ignores (its own, a local cache) apart, as `ignored`, so stale ones are refreshed too.
   * What it changes in tracked files is committed at once, inside the same project source lock.
   */
  async function refreshAgentGuidance(sessionId, projectRoot) {
    const inspection = await inspectAgentSkills({ projectRoot });
    const guidance = await inspectGenesisAgentIntegrations({ projectRoot });
    const refreshSkills = ["missing", "outdated"].includes(inspection.status) || inspection.ignored === "stale";
    if (!refreshSkills && guidance.status === "current") return;
    const result = await project.runProjectSourceExclusive(
      async () => {
        const skills = refreshSkills ? await syncGenesisSkills({ projectRoot }) : { changedFiles: [] };
        const integrations = await syncGenesisAgentIntegrations({ projectRoot });
        const changedFiles = [...integrations.changedFiles, ...skills.changedFiles];
        await commitRefresh(sessionId, projectRoot, changedFiles);
        return { changedFiles };
      },
      { operation: "sync-agent-skills" }
    );
    if (result.changedFiles.length > 0) {
      await sessionAccess.publishTerminalSessionChanged("agentTerminal", sessionId, "agent-skills-updated", {
        changedFiles: result.changedFiles
      });
    }
  }

  /**
   * Shows the person a chat notice once per conversation and problem.
   * @returns {Promise<boolean>} whether this is the first notice of the problem
   */
  async function noticeOnce(sessionId, context, { reason, diagnostic, text }) {
    const conversationId = context.routingConversationId;
    const turn = await context.runtime.store.writeConversationSystemMessage(conversationId ? { sessionId, conversationId } : sessionId, {
      messageId: `${reason}:${createHash("sha256").update(diagnostic).digest("hex").slice(0, 32)}`,
      text
    });
    if (!turn) return false;
    await sessionAccess.publishTerminalSessionChanged("agentTerminal", sessionId, reason, {
      conversationLogPatch: { type: "upsert-turn", turn },
      ...(conversationId ? { conversationId } : {})
    });
    return true;
  }

  /**
   * Tells the person that their message went although a project file cannot be read. The AI reads
   * the same Genesis diagnostic in its session context.
   */
  function noticeUnreadableProjectFile(sessionId, context, error) {
    const diagnostic = genesisProjectFileDiagnostic(error);
    return noticeOnce(sessionId, context, {
      diagnostic,
      reason: "project-file-unreadable",
      text: `A project file cannot be read: ${diagnostic} Your message was still sent, and the AI is told about it so it can fix the file.`
    });
  }

  /**
   * The session's installed packages lack an Agent Skill its Stack selects (a technology skill a
   * project-installed Stack package supplies; Genesis's own skills always come with Vibe64), so nothing in the
   * project needs fixing. Preparing the workspace reinstalls the packages the session pins; a session
   * behind its project keeps older pins until Update this session. The person is told once and the
   * workspace setup is marked required once: repeating either on each message would not help.
   */
  async function handleAgentSkillUnavailable(sessionId, context, error) {
    const diagnostic = String(error.message || "").trim();
    const noticed = await noticeOnce(sessionId, context, {
      diagnostic,
      reason: "agent-skill-unavailable",
      text: `This session's installed packages lack an Agent Skill its Stack selects: ${diagnostic} ` +
        "Your message was still sent, with the skills the project already has. Prepare workspace reinstalls " +
        "the packages; if this session is behind its project, Update this session first to take the project's newer ones."
    });
    if (noticed) {
      await workspacePreparation.invalidateWorkspaceSetup(context, {
        diagnostic: `${diagnostic} Run workspace preparation to restore the project's declared dependencies. Chat remains available.`
      });
    }
    logOperationalEvent(logger, "warn", {
      code: error.code,
      component: "vibe64.agent_skills",
      event: "vibe64.agent_skills.preparation_required",
      sessionId
    }, "Project skill refresh requires workspace preparation.");
  }

  async function prepareAgentSkillsInsideAgentWrite(sessionId, context) {
    await sessionAgent.requireAssistantAccess(sessionId, context);
    if (sessionHasActiveAgentRun(context.session)) return;
    const projectRoot = sessionSourcePath(context.session);
    if (!projectRoot || !existsSync(path.join(projectRoot, GENESIS_BLUEPRINT_PATH))) return;
    const temporary = await sessionAgent.hasActiveTemporaryConversation(sessionId, {}, context);
    if (temporary.active) return;
    // Preparing the AI's guidance never stops or holds the message it is prepared for.
    try {
      await withinGenesisDeadline(async () => {
        const format = await inspectGenesisProjectFormat({ projectRoot });
        if (format.status !== "current") return;
        if (isPracticeProjectRuntime(context.runtime)) await excludeAgentGuidanceFromPracticeHistory(projectRoot);
        else await excludeGenesisManagedCopies(projectRoot);
        // Its commit names the message's person, the session's speaker from this message on.
        const message = { env, session: context.session, vibe64User: context.vibe64User };
        await withMessageSpeaker(message, () => refreshAgentGuidance(sessionId, projectRoot));
      }, genesisTimeoutMs);
    } catch (error) {
      if (genesisProjectContractNeedsAttention(error)) {
        logOperationalEvent(logger, "warn", {
          code: error.code,
          component: "vibe64.agent_skills",
          event: "vibe64.agent_skills.refresh_deferred",
          sessionId
        }, "Project contracts need repair or a project decision; skill refresh deferred so chat remains available.");
        return;
      }
      if (error?.code === "AGENT_SKILL_UNAVAILABLE") {
        await handleAgentSkillUnavailable(sessionId, context, error);
        return;
      }
      if (genesisProjectFileUnreadable(error)) {
        logOperationalEvent(logger, "warn", {
          code: error.code || error.name,
          component: "vibe64.agent_skills",
          event: "vibe64.agent_skills.project_file_unreadable",
          sessionId
        }, "A project file cannot be read; skill refresh deferred and the message sent.");
        await noticeUnreadableProjectFile(sessionId, context, error);
        return;
      }
      logOperationalEvent(logger, "warn", {
        code: error?.code || error?.name,
        component: "vibe64.agent_skills",
        error: String(error?.message || error),
        event: "vibe64.agent_skills.preparation_failed",
        sessionId
      }, "Preparing the project's agent guidance failed; the message is sent without the refresh.");
    }
  }

  return Object.freeze({
    prepareAgentSkillsInsideAgentWrite,
    prepareAssistantChangeover,
    prepareRoutingSelection
  });
}

export {
  createServiceAssistantPreparation
};
