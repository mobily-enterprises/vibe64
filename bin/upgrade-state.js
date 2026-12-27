#!/usr/bin/env node
import { parseArgs } from "node:util";
import { recordStateUpgradeBaseline, runStateUpgrades } from "@local/vibe64-core/server/stateUpgrades";
import { upgradeAssistantRouting } from "@local/vibe64-accounts/server/assistantRoutingUpgrade";
import { upgradeAssistantHelpers } from "@local/vibe64-accounts/server/assistantHelperUpgrade";
import { upgradeAssistantRoles } from "@local/vibe64-accounts/server/assistantRoleUpgrade";
import { upgradeCompletedDiscussionPlan } from "@local/vibe64-terminals/server/completedDiscussionPlanUpgrade";
import { upgradeAssistantPlans } from "@local/vibe64-terminals/server/assistantPlanUpgrade";
import { upgradeColleagueConversations, upgradeColleagueConversationRuntime, upgradeColleagueConversationHistory, upgradeColleagueNativeContinuity, upgradeColleagueCodexCompletedPolicy, upgradeColleagueNativeInstructions, repairColleagueRetiredOperation, upgradeColleagueHistoricalInteractiveContinuity, retireColleagueLearningWatches, retireColleagueFreeModel, moveColleagueArchivedChats } from "@local/vibe64-colleague/server/conversationUpgrade";
import { upgradeSessionConversations, inspectConversationUndoRetirement } from "@local/vibe64-runtime/server/conversationStorageUpgrade";
import { upgradeLearningPracticeHistory } from "@local/vibe64-training/server/practiceHistoryUpgrade";
import { resetLearningForLearningSpace } from "@local/vibe64-training/server/learningSpaceResetUpgrade";
import { resolveVibe64ManagedSourceRoot } from "@local/vibe64-core/server/studioRoots";
import { upgradePlanProgress, upgradeAssistantWorkflow } from "@local/vibe64-terminals/server/assistantPlanProgressUpgrade";

import { upgradeClaudeCommandMessages } from "@local/vibe64-terminals/server/assistantClaudeCommandUpgrade";
import { upgradeClaudeRejectedInput } from "@local/vibe64-terminals/server/assistantClaudeDeliveryUpgrade";

import { upgradeIndependentProviderCredentials } from "@local/vibe64-accounts/server/providerCredentialsUpgrade";
import { retireFreeModelRouting } from "@local/vibe64-accounts/server/freeModelRetirementUpgrade";
import { upgradeTeamSetupRouting } from "@local/vibe64-accounts/server/teamSetupRoutingUpgrade";
import { upgradeTeamSetupSessions } from "@local/vibe64-terminals/server/teamSetupSessionUpgrade";
import { removeUnusedCodexCaches } from "@local/vibe64-core/server/codexCacheUpgrade";
import { removeSessionClonedDefaultBranches } from "@local/vibe64-terminals/server/clonedDefaultBranchUpgrade";
import { removeTemporaryRepairChats } from "@local/vibe64-terminals/server/temporaryRepairChatsUpgrade";
import { retireArchivedClosingChats } from "@local/vibe64-terminals/server/archivedClosingChatsUpgrade";
import { removeConnectedSessionLinks } from "@local/vibe64-runtime/server/connectedRepositoryCopiesUpgrade";
import { removeOldSessionTempFolders } from "@local/vibe64-runtime/server/sessionTempFolderUpgrade";
import { moveSessionSecretValues } from "@local/vibe64-runtime/server/sessionSecretsUpgrade";
import { upgradeChatHistoryRevisions, upgradeChatHistorySegments, upgradeChatTranscriptLogs } from "@local/vibe64-runtime/server/chatTranscriptLogUpgrade";
import { upgradeAgentRunHistory } from "@local/vibe64-runtime/server/agentRunHistoryUpgrade";
import { upgradeChatFinishingSteps } from "@local/vibe64-terminals/server/chatFinishingStepsUpgrade";
import { upgradeAfterPlanPasses } from "@local/vibe64-terminals/server/afterPlanPassesUpgrade";
import { upgradePassesInPlans } from "@local/vibe64-terminals/server/passesInPlansUpgrade";
import { upgradePlanReviewOnly } from "@local/vibe64-terminals/server/planReviewOnlyUpgrade";
import { upgradeRequestsNeverWait } from "@local/vibe64-terminals/server/requestsNeverWaitUpgrade";
import { upgradePlanOnFlag } from "@local/vibe64-terminals/server/planOnFlagUpgrade";
import { upgradePassLedgerMove } from "@local/vibe64-terminals/server/passLedgerMoveUpgrade";
import { upgradePassRuns } from "@local/vibe64-terminals/server/passRunUpgrade";

try {
  const { values } = parseArgs({ options: {
    "system-root": { type: "string" },
    "projects-root": { type: "string" },
    check: { type: "boolean" },
    apply: { type: "boolean" },
    baseline: { type: "boolean" },
    "repair-colleague-retired-operation": { type: "boolean" },
    "repair-colleague-interactive-continuity": { type: "boolean" }
  } });
  const actions = [values.check, values.apply, values.baseline].filter(Boolean).length;
  const repair = values["repair-colleague-retired-operation"] || values["repair-colleague-interactive-continuity"];
  if (actions !== 1 || (values.baseline && repair)) {
    throw new Error("Usage: node bin/upgrade-state.js --system-root=/absolute/state/path [--projects-root=/absolute/catalogue/projects] (--check | --apply | --baseline) [--repair-colleague-retired-operation | --repair-colleague-interactive-continuity]. Stop all writers before --apply. --baseline records this release's upgrades as complete only for a new, empty state directory.");
  }
  const report = (level, message) => {
    const line = `[vibe64-upgrade] ${level.toUpperCase()}: ${message}`;
    if (level === "warning") console.error(line);
    else console.log(line);
  };
  if (values.baseline) {
    await recordStateUpgradeBaseline({ systemRoot: values["system-root"], report });
  } else await runStateUpgrades({
    systemRoot: values["system-root"],
    // Catalogue sessions live in their catalogue namespace; local ones under the
    // managed source root, resolved as runtime resolves it.
    ...(values["projects-root"] ? { projectsRoot: values["projects-root"] } : { managedSourceRoot: resolveVibe64ManagedSourceRoot() }),
    apply: Boolean(values.apply),
    repairRetiredOperation: Boolean(values["repair-colleague-retired-operation"]),
    repairInteractiveContinuity: Boolean(values["repair-colleague-interactive-continuity"]),
    upgradeAssistantRouting,
    upgradeAssistantRoles,
    upgradeAssistantHelpers,
    upgradeCompletedDiscussionPlan,
    upgradeAssistantPlans,
    upgradeColleagueConversations,
    upgradeSessionConversations,
    upgradeColleagueConversationRuntime,
    upgradeColleagueConversationHistory,
    upgradeColleagueNativeContinuity,
    upgradeColleagueCodexCompletedPolicy,
    upgradeColleagueNativeInstructions,
    repairColleagueRetiredOperation,
    upgradeColleagueHistoricalInteractiveContinuity,
    inspectConversationUndoRetirement,
    upgradeLearningPracticeHistory,
    resetLearningForLearningSpace,
    retireColleagueLearningWatches,
    retireFreeModelRouting,
    retireColleagueFreeModel,
    upgradeTeamSetupSessions,
    upgradeTeamSetupRouting,
    upgradePlanProgress,
    upgradeAssistantWorkflow,
    upgradeClaudeRejectedInput,
    upgradeClaudeCommandMessages,
    upgradeIndependentProviderCredentials,
    env: process.env,
    removeUnusedCodexCaches,
    removeSessionClonedDefaultBranches,
    removeTemporaryRepairChats,
    removeConnectedSessionLinks,
    upgradeChatFinishingSteps,
    upgradeAfterPlanPasses,
    upgradePassesInPlans,
    upgradePlanReviewOnly,
    upgradeRequestsNeverWait,
    upgradePlanOnFlag,
    upgradePassLedgerMove,
    upgradePassRuns,
    moveColleagueArchivedChats,
    removeOldSessionTempFolders,
    moveSessionSecretValues,
    upgradeChatTranscriptLogs,
    upgradeAgentRunHistory,
    upgradeChatHistorySegments,
    upgradeChatHistoryRevisions,
    retireArchivedClosingChats,
    report
  });
} catch (error) {
  console.error(`[vibe64-upgrade] ERROR: ${error.message}`);
  process.exitCode = 1;
}
