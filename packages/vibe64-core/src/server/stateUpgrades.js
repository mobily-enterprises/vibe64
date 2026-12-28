import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { acquireUpgradeLock, readUpgradeLock } from "./stateUpgradeLock.js";
import { convertFormerLedger, ledgerExists, ledgerFolder, makeLedgerFolder, readLedgerSource, refuseUnconvertedLedger, writeLedger } from "./stateUpgradeLedger.js";
import { createStateUpgradePlan, refuseShortSpace } from "./stateUpgradeFiles.js";
import { privateStatePath } from "./privateStores.js";
import codexLoginId from "./stateUpgrades/20260923-codex-login-id.js";
import routingV2 from "./stateUpgrades/20260923-routing-v2.js";
import nativeConversationLifecycle from "./stateUpgrades/20260925-native-conversation-lifecycle.js";
import assistantRoleNames from "./stateUpgrades/20260926-assistant-role-names.js";

import assistantHelper from "./stateUpgrades/20260927-assistant-helper.js";
import nativeProviderReadiness from "./stateUpgrades/20260927-native-provider-readiness.js";
import completedDiscussionPlan from "./stateUpgrades/20260928-completed-discussion-plan.js";
import planHistory from "./stateUpgrades/20260929-plan-history.js";
import autoImplementationContinuation from "./stateUpgrades/20260930-auto-implementation-continuation.js";
import colleagueConversation from "./stateUpgrades/20261002-colleague-conversation.js";
import sessionConversations from "./stateUpgrades/20261002-session-conversations.js";
import conversationNativeJournal from "./stateUpgrades/20261003-conversation-native-journal.js";
import conversationUndoRetirement from "./stateUpgrades/20261003-conversation-undo-retirement.js";
import trainingPreparation from "./stateUpgrades/20261006-training-preparation.js";
import personalAssistantPreferences from "./stateUpgrades/20261006-personal-assistant-preferences.js";
import routingFormatCompatibility from "./stateUpgrades/20261006-routing-format-compatibility.js";

import colleagueConversationHistory from "./stateUpgrades/20261006-colleague-conversation-history.js";

import trainingAssessments from "./stateUpgrades/20261006-training-assessments.js";
import trainingAttemptHistory from "./stateUpgrades/20261007-training-attempt-history.js";
import trainingQuestionAdmission from "./stateUpgrades/20261007-training-question-admission.js";
import personalVoicePolicy from "./stateUpgrades/20261008-personal-voice-policy.js";
import learningPracticeSessions from "./stateUpgrades/20261008-learning-practice-sessions.js";
import learningPracticeHistory from "./stateUpgrades/20261008-learning-practice-history.js";
import planProgress from "./stateUpgrades/20261008-plan-progress.js";

import independentProviderCredentials from "./stateUpgrades/20261009-independent-provider-credentials.js";
import colleagueNativeContinuity from "./stateUpgrades/20261009-colleague-native-continuity.js";
import colleagueCodexCompletedPolicy from "./stateUpgrades/20261010-colleague-codex-completed-policy.js";
import colleagueNativeInstructions from "./stateUpgrades/20261010-colleague-native-instructions.js";

import assistantWorkflow from "./stateUpgrades/20261010-assistant-workflow.js";
import colleagueRetiredOperation from "./stateUpgrades/20261012-colleague-retired-operation-receipt.js";
import colleagueInteractiveContinuity from "./stateUpgrades/20261012-colleague-interactive-continuity.js";
import colleagueContinuityScope from "./stateUpgrades/20261012-colleague-continuity-scope.js";
import conversationDraftIdentity from "./stateUpgrades/20261014-conversation-draft-identity.js";
import connectedProjectBindings from "./stateUpgrades/20261015-connected-project-bindings.js";

import claudeRejectedInput from "./stateUpgrades/20261016-claude-rejected-input.js";
import workspaceResourceIdentity from "./stateUpgrades/20261016-workspace-resource-identity.js";
import goalContinuationIntent from "./stateUpgrades/20261016-goal-continuation-intent.js";
import claudeCommandMessages from "./stateUpgrades/20261016-claude-command-messages.js";

// Published entries are immutable. Append new upgrades in order; never remove one.

import claudePausedGoal from "./stateUpgrades/20261017-claude-paused-goal.js";

import claudeBlockedGoal from "./stateUpgrades/20261017-claude-blocked-goal.js";

import learningSpaceReset from "./stateUpgrades/20261022-learning-space-reset.js";

import freeModelRetirement from "./stateUpgrades/20261022-free-model-retirement.js";

import ownerTeamAiSetups from "./stateUpgrades/20261023-owner-team-ai-setups.js";
import retiredTourPreference from "./stateUpgrades/20261023-retired-tour-preference.js";
import retiredProjectBootstrap from "./stateUpgrades/20261025-retired-project-bootstrap.js";
import workspaceAssistantNameOnly from "./stateUpgrades/20261025-workspace-assistant-name-only.js";
import codexUnusedCaches from "./stateUpgrades/20261029-codex-unused-caches.js";
import clonedDefaultBranch from "./stateUpgrades/20261030-cloned-default-branch.js";
import temporaryRepairChatsRemoved from "./stateUpgrades/20261104-temporary-repair-chats-removed.js";
import connectedRepositoryCopies from "./stateUpgrades/20261106-connected-repository-copies.js";
import chatFinishingSteps from "./stateUpgrades/20261107-chat-finishing-steps.js";
import archivedClosingChats from "./stateUpgrades/20261110-archived-closing-chats.js";
import workspacePreparedTree from "./stateUpgrades/20261112-workspace-prepared-tree.js";
import workspacePreparedSteps from "./stateUpgrades/20261113-workspace-prepared-steps.js";
import stagingEnvScope from "./stateUpgrades/20261114-staging-env-scope.js";
import stagingFolders from "./stateUpgrades/20261119-staging-folders.js";
import sessionTempFolders from "./stateUpgrades/20261124-session-temp-folders.js";
import chatTranscriptLog from "./stateUpgrades/20261124-chat-transcript-log.js";
import agentRunHistory from "./stateUpgrades/20261125-agent-run-history.js";
import chatHistorySegments from "./stateUpgrades/20261129-chat-history-segments.js";
import chatHistoryRevisions from "./stateUpgrades/20261130-chat-history-revisions.js";
import privateSecretStores from "./stateUpgrades/20261201-private-secret-stores.js";
import formerSecretStoresRemoved from "./stateUpgrades/20261202-former-secret-stores-removed.js";
import archivedLearnTranscripts from "./stateUpgrades/20261203-archived-learn-transcripts.js";
import sessionSecretValues from "./stateUpgrades/20261203-session-secret-values.js";
import publishingPrivateStore from "./stateUpgrades/20261203-publishing-private-store.js";
import trustedSessionRecords from "./stateUpgrades/20261203-trusted-records.js";
import requestsNeverWait from "./stateUpgrades/20261211-requests-never-wait.js";
import planOnFlag from "./stateUpgrades/20261215-plan-on-flag.js";
import sessionRenewalRecords from "./stateUpgrades/20261224-session-renewal-records.js";
import sessionRepositoryRecords from "./stateUpgrades/20261224-session-repository-records.js";
import helperOwners from "./stateUpgrades/20261224-helper-owners.js";
import sessionRepositoryAuthority from "./stateUpgrades/20261224-session-repository-authority.js";
import repositoryWorkflowPrivate from "./stateUpgrades/20261224-repository-workflow-private.js";
import plannedRestartsPrivate from "./stateUpgrades/20261224-planned-restarts-private.js";
import learnerRecordsPrivate from "./stateUpgrades/20261224-learner-records-private.js";
import assistantSettingsPrivate from "./stateUpgrades/20261224-assistant-settings-private.js";
import sessionCreators from "./stateUpgrades/20261224-session-creators.js";
import projectRecordsPrivate from "./stateUpgrades/20261224-project-records-private.js";
import crashRecordsPrivate from "./stateUpgrades/20261224-crash-records-private.js";
import personalProfilePrivate from "./stateUpgrades/20261224-personal-profile-private.js";
import promptHintsPrivate from "./stateUpgrades/20261224-prompt-hints-private.js";
import helperOwnersOtherKinds from "./stateUpgrades/20261225-helper-owners-other-kinds.js";
import colleagueArchivedChats from "./stateUpgrades/20261227-colleague-archived-chats.js";
import passAndCheckRecords from "./stateUpgrades/20261228-pass-and-check-records.js";
import { inTrustedRecordsFormerPlace, inTrustedRecordsPlacesBefore, LATER_RECORD_MOVES } from "./trustedSessionRecords.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

/**
 * An upgrade retired on 28 Dec 2026 with the old pass and plan-check data it converted, which nothing reads any more
 * (the owner: no readers of old data). Its id keeps its place, which every ledger that holds it names; pending, it
 * changes nothing, and 20261228-pass-and-check-records brings what this release reads up to date.
 * @param {string} id
 */
const retiredUpgrade = (id) => Object.freeze({
  id,
  async run({ report }) {
    report("info", `${id} was retired on 28 Dec 2026: it changes nothing.`);
  }
});
const afterPlanPasses = retiredUpgrade("20261114-after-plan-passes");
const passesInPlans = retiredUpgrade("20261123-passes-in-plans");
const planReviewOnly = retiredUpgrade("20261205-plan-review-only");
const passLedgers = retiredUpgrade("20261224-pass-ledgers");
const passLedgersPrivate = retiredUpgrade("20261225-pass-ledgers-private");
const passRuns = retiredUpgrade("20261226-pass-runs");

const upgrades = [
  codexLoginId,
  routingV2,
  nativeConversationLifecycle,
  assistantRoleNames,
  assistantHelper,
  nativeProviderReadiness,
  completedDiscussionPlan,
  planHistory,
  autoImplementationContinuation,
  colleagueConversation,
  sessionConversations,
  conversationNativeJournal,
  conversationUndoRetirement,
  trainingPreparation,
  personalAssistantPreferences,
  routingFormatCompatibility,
  colleagueConversationHistory,
  trainingAssessments,
  trainingAttemptHistory,
  trainingQuestionAdmission,
  personalVoicePolicy,
  learningPracticeSessions,
  learningPracticeHistory,
  planProgress,
  colleagueCodexCompletedPolicy,
  colleagueNativeContinuity,
  colleagueNativeInstructions,
  assistantWorkflow,
  independentProviderCredentials,
  colleagueRetiredOperation,
  colleagueInteractiveContinuity,
  colleagueContinuityScope,
  conversationDraftIdentity,
  connectedProjectBindings,
  claudeRejectedInput,
  workspaceResourceIdentity,
  goalContinuationIntent,
  claudeCommandMessages,
  claudePausedGoal,
  claudeBlockedGoal,
  learningSpaceReset,
  freeModelRetirement,
  ownerTeamAiSetups,
  retiredTourPreference,
  retiredProjectBootstrap,
  workspaceAssistantNameOnly,
  codexUnusedCaches,
  clonedDefaultBranch,
  temporaryRepairChatsRemoved,
  connectedRepositoryCopies,
  chatFinishingSteps,
  archivedClosingChats,
  workspacePreparedTree,
  workspacePreparedSteps,
  afterPlanPasses,
  stagingEnvScope,
  stagingFolders,
  passesInPlans,
  sessionTempFolders,
  chatTranscriptLog,
  agentRunHistory,
  chatHistorySegments,
  chatHistoryRevisions,
  privateSecretStores,
  formerSecretStoresRemoved,
  archivedLearnTranscripts,
  sessionSecretValues,
  publishingPrivateStore,
  trustedSessionRecords,
  planReviewOnly,
  requestsNeverWait,
  planOnFlag,
  passLedgers,
  sessionRenewalRecords,
  sessionRepositoryRecords,
  helperOwners,
  sessionRepositoryAuthority,
  repositoryWorkflowPrivate,
  plannedRestartsPrivate,
  learnerRecordsPrivate,
  assistantSettingsPrivate,
  sessionCreators,
  projectRecordsPrivate,
  crashRecordsPrivate,
  personalProfilePrivate,
  promptHintsPrivate,
  helperOwnersOtherKinds,
  passLedgersPrivate,
  passRuns,
  colleagueArchivedChats,
  passAndCheckRecords
];

/** A valid ISO time, as the ledger records one. */
function ledgerTime(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/**
 * The ledger's record of an upgrade an apply has begun and not finished: { id, begunAt }, never with a completedAt.
 * Every release before 1 Dec 2026's fence refuses it (their check wants a completedAt on every entry), so none starts
 * on state an apply has begun changing; this release runs that upgrade again.
 */
function begunEntry(entry) {
  return entry !== null && typeof entry === "object" && !Object.hasOwn(entry, "completedAt") &&
    typeof entry.id === "string" && ledgerTime(entry.begunAt);
}

/**
 * The ledger (stateUpgradeLedger.js), checked against this registry; empty for state without one, unless one an editor
 * before 1 Dec 2026 left in upgrades/ is waiting to be converted, which is refused. applied holds the completed
 * upgrades, in order; begun the one an apply recorded as begun and did not finish (the next in order), or null.
 * @param {string} systemRoot
 * @returns {Promise<{ version: 1, applied: Array<{ id: string, completedAt: string }>, begun: { id: string, begunAt: string } | null }>}
 */
async function readLedger(systemRoot) {
  const read = await readLedgerSource(systemRoot);
  if (!read) {
    await refuseUnconvertedLedger(systemRoot);
    return { version: 1, applied: [], begun: null };
  }
  let ledger;
  try {
    ledger = JSON.parse(read.text);
  } catch {
    throw new Error(`State upgrade ledger is not valid JSON (${ledgerFile(systemRoot)}); inspect it before retrying, or restore it from a backup.`);
  }
  const entries = Array.isArray(ledger?.applied) ? ledger.applied : null;
  const begun = entries && begunEntry(entries.at(-1)) ? entries.at(-1) : null;
  const applied = begun ? entries.slice(0, -1) : entries;
  if (ledger?.version !== 1 || !applied || applied.length + (begun ? 1 : 0) > upgrades.length ||
      applied.some((entry, index) => entry?.id !== upgrades[index]?.id || !ledgerTime(entry?.completedAt) ||
        Object.hasOwn(entry, "begunAt")) ||
      (begun && begun.id !== upgrades[applied.length].id)) {
    throw new Error("State upgrade ledger has unsupported, unordered, or newer history; refusing to upgrade or downgrade " +
      `(${ledgerFile(systemRoot)}). This state was probably written by a newer release: run that release, or restore the ledger from a backup.`);
  }
  return { version: 1, applied: [...applied], begun: begun ? { id: begun.id, begunAt: begun.begunAt } : null };
}

/** The ledger's file, as the refusals about it name it. */
function ledgerFile(systemRoot) {
  return path.join(ledgerFolder(systemRoot), "applied.json");
}

/** Writes the ledger readLedger read, with its begun entry, if any, last. */
function writeLedgerOf(systemRoot, { applied, begun }) {
  return writeLedger(systemRoot, { version: 1, applied: begun ? [...applied, begun] : applied });
}

/**
 * Where each upgrade keeps its backups, upgrades/backups/<id> in the editor's private state (privateStores.js): they
 * copy state that may hold secrets, which no session, agent or Preview reads there.
 * @param {string} systemRoot
 */
function upgradeBackupsRoot(systemRoot) {
  return privateStatePath(systemRoot, "upgrades", "backups");
}

/**
 * Where an upgrade before the stores' move keeps its backups on state the move has not reached: upgrades/backups below
 * the state root, as when it was published (20261110-archived-closing-chats reads another's beside its own). The move
 * takes the whole folder into the private state in one rename.
 * @param {string} systemRoot
 */
function formerUpgradeBackupsRoot(systemRoot) {
  return path.join(systemRoot, "upgrades", "backups");
}

function requireSystemRoot(systemRoot) {
  if (typeof systemRoot !== "string" || !path.isAbsolute(systemRoot) || path.resolve(systemRoot) === path.parse(systemRoot).root) {
    throw new Error("State upgrades require an absolute, non-root Vibe64 system directory.");
  }
}

function upgradeLockHeldError() {
  return new Error("State upgrade lock exists, and the process it names is still running or cannot be checked (an older " +
    "release's lock names none). Check for a running upgrade; remove a stale lock only after confirming it has stopped.");
}

/**
 * One apply.lock, beside the ledger in the private state, excludes ordinary
 * upgrades, explicit repairs, baselines and backup retention. It names its
 * process, and one whose process is provably gone (an earlier boot's, or a
 * killed one's) is taken over (stateUpgradeLock.js). busy() answers for a held
 * lock; without it, that is an error.
 */
async function withUpgradeLock(ledgerRoot, operation, options = {}) {
  const { busy = null } = options;
  const lockPath = path.join(ledgerRoot, "apply.lock");
  const release = await acquireUpgradeLock(lockPath);
  if (!release) {
    if (busy) return busy();
    throw upgradeLockHeldError();
  }
  try {
    return await operation(lockPath);
  } finally {
    await release();
  }
}


/**
 * Any non-directory entry (file, link, socket) is existing state; a tree of
 * empty directories, as host provisioning prepares, is still fresh.
 */
async function containsState(directory, ignoredPath) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entryPath === ignoredPath) continue;
    if (!entry.isDirectory() || await containsState(entryPath, ignoredPath)) return true;
  }
  return false;
}

const BASELINE_LEDGER_EXISTS = "state_upgrade_ledger_exists";
const BASELINE_STATE_WITHOUT_LEDGER = "state_upgrade_state_without_ledger";

/**
 * A brand-new installation is created in the current format, so it records
 * every upgrade this release knows as complete without running them. Only an
 * empty state root qualifies: replaying history against current data fails,
 * and recording history over unknown older data would skip needed upgrades.
 */
async function recordStateUpgradeBaseline({ systemRoot, report = (level, message) => console.log(`[${level}] ${message}`) } = {}) {
  requireSystemRoot(systemRoot);
  const refuseUnlessFresh = async ignoredPath => {
    if (await ledgerExists(systemRoot)) {
      throw Object.assign(
        new Error("State upgrade ledger already exists; a baseline is only for a new installation. Use --check/--apply."),
        { code: BASELINE_LEDGER_EXISTS }
      );
    }
    await refuseUnconvertedLedger(systemRoot);
    if (await containsState(systemRoot, ignoredPath)) {
      throw Object.assign(
        new Error(`Vibe64 state without a state upgrade ledger in ${systemRoot}: inspect it before recording history. ` +
        "Its data may already be current, so replaying every upgrade may fail; a baseline would skip upgrades it may still need."),
        { code: BASELINE_STATE_WITHOUT_LEDGER }
      );
    }
  };
  await refuseUnlessFresh();
  const ledgerRoot = await makeLedgerFolder(systemRoot);
  return withUpgradeLock(ledgerRoot, async lockPath => {
    await refuseUnlessFresh(lockPath);
    const completedAt = new Date().toISOString();
    await writeLedger(systemRoot, { version: 1, applied: upgrades.map(upgrade => ({ id: upgrade.id, completedAt })) });
    report("info", `Recorded ${upgrades.length} state upgrade(s) as the baseline of a new installation.`);
    return { recorded: upgrades.map(upgrade => upgrade.id) };
  });
}

/**
 * The composition root supplies the feature-owned migration operations
 * (upgradeAssistantRouting, upgradeLearningPracticeHistory, ...) as the other
 * options; each upgrade reads the ones it needs. Core must not depend back on
 * Accounts or Runtime.
 */
async function runStateUpgrades({
  systemRoot,
  projectsRoot,
  managedSourceRoot,
  apply = false,
  repairRetiredOperation = false,
  repairInteractiveContinuity = false,
  report = (level, message) => console.log(`[${level}] ${message}`),
  ...operations
}) {
  requireSystemRoot(systemRoot);
  const backupsRoot = upgradeBackupsRoot(systemRoot);
  const ledgerRoot = ledgerFolder(systemRoot);
  const upgradeState = async () => {
    // Missing history normally means a legacy installation that predates the
    // ledger. State created by a current release without its baseline is not
    // one, and replaying old upgrades against it fails; say so with the error.
    const ledgerMissingHint = await ledgerExists(systemRoot) ? "" :
      " This installation has no state upgrade ledger. If a release that already included these upgrades created its state (for example, provisioning that skipped the baseline), its data is current: inspect it and record that history deliberately as docs/state-upgrades.md describes instead of replaying the upgrades.";
    const ledger = await readLedger(systemRoot);
    if (!apply) {
      // A check only reads the lock. It refuses one its apply refuses whatever runs (withUpgradeLock), and names one a
      // running process holds, normal while the release before still runs, which the apply takes over once that
      // process has stopped, and refuses otherwise, before its first change.
      const lock = await readUpgradeLock(path.join(ledgerRoot, "apply.lock"));
      if (lock?.state === "unparseable") throw upgradeLockHeldError();
      if (lock?.state === "live") {
        report("info", `apply.lock is held by a running process (pid ${lock.pid}); the apply takes it over once that ` +
          "process has stopped, and refuses it otherwise.");
      }
    }
    const pending = upgrades.slice(ledger.applied.length);
    const pendingUpgrades = pending.map(upgrade => upgrade.id);
    report("info", `${pending.length} pending state upgrade(s).`);
    if (ledger.begun) {
      report("info", `${ledger.begun.id} began in an earlier apply that stopped part way; this release runs it again, and no ` +
        "earlier release starts on this state.");
    }
    // An apply's check and apply of one upgrade share its plan: an upgrade that names its inputs publishes what its
    // check prepared when nothing it read has changed since (stateUpgradeFiles.js), instead of reading it all again.
    const plans = new Map(apply ? pending.map(upgrade => [upgrade.id, createStateUpgradePlan()]) : []);
    // What each pending upgrade's check says its apply writes into its backups and stages (refuseShortSpace).
    const upgradeWrites = [];
    // An upgrade before the stores' move keeps its backups where its time kept them until the move has run.
    const movedAt = upgrades.indexOf(privateSecretStores);
    const backupsFor = upgrade => upgrades.indexOf(upgrade) < movedAt &&
      !ledger.applied.some(entry => entry.id === privateSecretStores.id) ? formerUpgradeBackupsRoot(systemRoot) : backupsRoot;
    // An upgrade before the session trusted records' move finds them in each session's own folder, where its time kept
    // them (trustedSessionRecords.js), as the session store keeps them while it runs.
    // So does one before a later move of trusted records find that move's records where its time kept them.
    const recordsMovedAt = upgrades.indexOf(trustedSessionRecords);
    const laterMovesAfter = upgrade => LATER_RECORD_MOVES
      .filter(move => upgrades.findIndex(candidate => candidate.id === move.id) > upgrades.indexOf(upgrade)).map(move => move.id);
    const inItsTime = (upgrade, operation) => {
      const inLaterPlaces = () => inTrustedRecordsPlacesBefore(laterMovesAfter(upgrade), operation);
      return upgrades.indexOf(upgrade) < recordsMovedAt ? inTrustedRecordsFormerPlace(inLaterPlaces) : inLaterPlaces();
    };
    const run = (upgrade, write, backupSuffix = "") => inItsTime(upgrade, () => upgrade.run({
      ...operations,
      systemRoot,
      projectsRoot,
      managedSourceRoot,
      apply: write,
      // Each upgrade's check leaves what an earlier upgrade converts to that upgrade only while it is among these, still
      // to run in this apply, and otherwise refuses it as its apply does, before the first change.
      pendingUpgrades,
      // This upgrade's begun time once the ledger records it begun (a rerun's check and apply, or this apply), else null:
      // where its backups resume (stateUpgradeRunBackupRoots).
      begunAt: ledger.begun?.id === upgrade.id ? ledger.begun.begunAt : null,
      upgradeWrites,
      backupRoot: path.join(backupsFor(upgrade), upgrade.id, backupSuffix),
      ...(plans.has(upgrade.id) && !backupSuffix ? { plan: plans.get(upgrade.id) } : {}),
      report: (level, message) => report(level, `${upgrade.id}: ${message}`)
    })).catch(error => {
      throw new Error(`${upgrade.id}: ${error.message}${ledgerMissingHint}`, { cause: error });
    });
    if (repairRetiredOperation || repairInteractiveContinuity) {
      if (repairRetiredOperation && repairInteractiveContinuity) throw new Error("Choose one explicit Colleague repair at a time.");
      // Both repairs read Colleague's transcripts (and the interactive one the AI keys) below the state root, where they
      // were until the stores' move took them into the editor's private state; once the ledger records the move, begun
      // or done, that place holds only what a session wrote there.
      if (ledger.begun?.id === privateSecretStores.id || ledger.applied.some(entry => entry.id === privateSecretStores.id)) {
        throw new Error(`An explicit Colleague repair reads Colleague's transcripts where they were before ` +
          `${privateSecretStores.id}, which this state's ledger records; it would read only what a session wrote there. ` +
          "Refusing: no repair runs on state whose stores moved.");
      }
      report(
        "warning",
        "Explicit Colleague repair only; the ordered upgrade ledger is unchanged. Stop all writers before apply, then run ordinary candidate check/apply."
      );
      await run(
        repairInteractiveContinuity ? colleagueInteractiveContinuity : colleagueRetiredOperation,
        apply,
        "before-continuity-bootstrap"
      );
      return { pending: pendingUpgrades, applied: [] };
    }
    try {
      // Check all pending work before the first mutation. Apply re-reads each input, unless its upgrade's check kept
      // what it prepared and nothing it read has changed since.
      for (const upgrade of pending) await run(upgrade, false);
      await refuseShortSpace(upgradeWrites);
      if (!apply) return { pending: pendingUpgrades, applied: [] };
      const applied = [];
      for (const upgrade of pending) {
        // Recorded as begun before its first change: from here on no earlier release starts on this state, and a
        // stopped apply leaves it for the next apply of this release, which runs it again.
        if (ledger.begun?.id !== upgrade.id) {
          ledger.begun = { id: upgrade.id, begunAt: new Date().toISOString() };
          await writeLedgerOf(systemRoot, ledger);
        }
        await run(upgrade, true);
        await plans.get(upgrade.id).discard();
        ledger.applied.push({ id: upgrade.id, completedAt: new Date().toISOString() });
        ledger.begun = null;
        await writeLedgerOf(systemRoot, ledger);
        applied.push(upgrade.id);
        report("info", `${upgrade.id}: completed and recorded.`);
      }
      return { pending: [], applied };
    } finally {
      for (const plan of plans.values()) await plan.discard();
    }
  };
  if (!apply) return upgradeState();
  await makeLedgerFolder(systemRoot);
  // With every writer stopped, a ledger an editor before 1 Dec 2026 left in upgrades/ moves in first, which a local
  // installation's operator may meet before its editor's start has converted it. The backups' folder moves with the
  // other stores, in 20261201-private-secret-stores; until then the upgrades before it keep their backups below the
  // state root, as when they were published.
  return withUpgradeLock(ledgerRoot, async () => {
    if (await convertFormerLedger(systemRoot) === "moved") report("info", "Moved the state upgrade ledger into the editor's private state.");
    if (await storesMoved(systemRoot)) await mkdir(backupsRoot, { recursive: true, mode: 0o700 });
    return upgradeState();
  });
}

/** Whether the ledger records 20261201-private-secret-stores: the stores were copied into the private state once. */
async function storesMoved(systemRoot) {
  return (await readLedger(systemRoot)).applied.some(entry => entry.id === privateSecretStores.id);
}

/**
 * The editor's start moves the stores an editor before 1 Dec 2026 kept where every session reads (privateStores.js)
 * into its private state, as the upgrade command's 20261201-private-secret-stores does and recorded in the ledger as the
 * command records it (begun before its first change, completed after), so a local installation whose operator has not
 * run the command yet reads them from its first start. Only state whose ledger records every upgrade before that one
 * and not that one (or records it begun): an earlier pending upgrade still changes the stores in the old place, so such
 * state is left to the command, which applies them in order; and once the ledger records it, the stores moved, and a
 * file that turns up in the old place since (a session can write there) is never taken in. State taken in from
 * elsewhere (a restore, a moved state root, a dev machine's) brings its own ledger, and the command applies what it
 * lacks. Returns "converted", "pending" (left to the command), "moved" (recorded already) or "none" (no ledger: a new
 * installation, whose baseline follows, or state the command must inspect first).
 * @param {{ systemRoot: string, report?: (level: string, message: string) => void }} options
 */
async function convertFormerStoresAtStart({ systemRoot, report = () => {} }) {
  requireSystemRoot(systemRoot);
  if (!await ledgerExists(systemRoot)) return "none";
  // Never beside a running apply: its upgrades come first.
  return withUpgradeLock(ledgerFolder(systemRoot), async () => {
    const ledger = await readLedger(systemRoot);
    const before = upgrades.indexOf(privateSecretStores);
    if (ledger.applied.length > before) return "moved";
    if (ledger.applied.length < before) return "pending";
    const options = { systemRoot, report, backupRoot: path.join(upgradeBackupsRoot(systemRoot), privateSecretStores.id) };
    // Its check refuses before anything changes; then it is recorded begun, applied, and recorded completed.
    await privateSecretStores.run({ ...options, apply: false });
    if (!ledger.begun) {
      ledger.begun = { id: privateSecretStores.id, begunAt: new Date().toISOString() };
      await writeLedgerOf(systemRoot, ledger);
    }
    await privateSecretStores.run({ ...options, apply: true });
    ledger.applied.push({ id: privateSecretStores.id, completedAt: new Date().toISOString() });
    ledger.begun = null;
    await writeLedgerOf(systemRoot, ledger);
    return "converted";
  }, { busy: () => "pending" });
}

/**
 * Retention belongs to the registry, not the immutable historical scripts.
 * Only a known, completed upgrade's regular backup tree is eligible. The same
 * apply.lock excludes ordinary upgrades and explicit repair invocations.
 */
async function maintainStateUpgradeBackups({ systemRoot, dryRun = false, now = Date.now(), signal } = {}) {
  if (!path.isAbsolute(systemRoot || "") || path.resolve(systemRoot) === path.parse(systemRoot).root) {
    throw new Error("Backup retention requires an absolute, non-root Vibe64 system directory.");
  }
  const result = { status: "success", reclaimedBytes: 0, eligibleBytes: 0, retainedBytes: 0, issues: [] };
  const root = upgradeBackupsRoot(systemRoot);
  try {
    if (!(await lstat(root)).isDirectory() || await realpath(root) !== root) {
      return { ...result, status: "partial", issues: [{ code: "upgrade_backup_path_unverified" }] };
    }
  } catch (error) {
    if (error.code === "ENOENT") return result;
    throw error;
  }
  const busy = () => ({ ...result, status: "busy", issues: [{ code: "upgrade_backup_busy" }] });
  const maintain = async () => {
    const ledger = await readLedger(systemRoot);
    const completed = new Map(ledger.applied.map(entry => [entry.id, Date.parse(entry.completedAt)]));
    const cutoff = Number(now) - 14 * 86400000;
    if (!Number.isFinite(cutoff)) throw new Error("Invalid backup maintenance time.");
    for (const name of await readdir(root)) {
      signal?.throwIfAborted();
      const target = path.join(root, name);
      const completedAt = completed.get(name);
      if (completedAt === undefined) {
        result.issues.push({ code: "upgrade_backup_completion_unverified" });
        continue;
      }
      let bytes = 0, newest = completedAt, entries = 0;
      const identities = [];
      async function inspect(file) {
        signal?.throwIfAborted();
        if (++entries > 100_000) throw new Error("upgrade_backup_scan_limit");
        const info = await lstat(file);
        if (info.uid !== process.getuid() || info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()) ||
            (info.isFile() && info.nlink !== 1)) throw new Error("upgrade_backup_path_unverified");
        if (await realpath(file) !== file) throw new Error("upgrade_backup_path_unverified");
        newest = Math.max(newest, info.mtimeMs, info.ctimeMs);
        identities.push([file, info]);
        if (info.isFile()) bytes += info.blocks * 512;
        else for (const child of await readdir(file)) await inspect(path.join(file, child));
      }
      try {
        await inspect(target);
        if (newest > cutoff) {
          result.retainedBytes += bytes;
          continue;
        }
        for (const [file, original] of identities) {
          signal?.throwIfAborted();
          const current = await lstat(file);
          if (current.ino !== original.ino || current.dev !== original.dev || current.mtimeMs !== original.mtimeMs ||
              current.ctimeMs !== original.ctimeMs) throw new Error("upgrade_backup_changed");
        }
        result.eligibleBytes += bytes;
        if (dryRun) {
          result.retainedBytes += bytes;
        } else {
          await removeTree(target, { force: false });
          result.reclaimedBytes += bytes;
        }
      } catch (error) {
        signal?.throwIfAborted();
        result.retainedBytes += bytes;
        result.issues.push({ code: error.message.startsWith("upgrade_backup_") ? error.message : "upgrade_backup_inspection_failed" });
      }
    }
    if (result.issues.length) result.status = "partial";
    return result;
  };
  if (!dryRun) return withUpgradeLock(await makeLedgerFolder(systemRoot), maintain, { busy });
  // A dry run only reports: it never takes the lock, but respects one held.
  try {
    await lstat(path.join(ledgerFolder(systemRoot), "apply.lock"));
    return busy();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return maintain();
}

export {
  BASELINE_LEDGER_EXISTS, BASELINE_STATE_WITHOUT_LEDGER, convertFormerLedger, convertFormerStoresAtStart, maintainStateUpgradeBackups,
  recordStateUpgradeBaseline, runStateUpgrades, upgradeBackupsRoot
};
