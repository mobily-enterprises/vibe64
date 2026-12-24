import path from "node:path";
import { createWatchSources } from "./watchSources.js";
import { createWatchReading } from "./watchReading.js";
import { sessionSaveWatchSource } from "./sessionSaveWatch.js";
import { createColleagueServiceState } from "./colleagueServiceState.js";
import { createColleagueRecords } from "./colleagueRecords.js";
import { createColleagueThreads } from "./colleagueThreads.js";
import { createColleagueConversations } from "./colleagueConversations.js";
import { createColleagueTurnInputs } from "./colleagueTurnInputs.js";
import { createColleagueWorker } from "./colleagueWorker.js";
import { createColleagueWatches } from "./colleagueWatches.js";
import { createColleagueHistory } from "./colleagueHistory.js";
import { createColleagueFocusAndNavigation } from "./focusAndNavigation.js";
import { createColleagueBrowserConversations } from "./browserConversations.js";
import { createColleagueTurns } from "./colleagueTurns.js";
import { COLLEAGUE_NATIVE_GRACE_MS, COLLEAGUE_NATIVE_SEED_MESSAGES } from "./protocol.js";

/** @typedef {import("@jskit-ai/kernel/server/types").ActionCatalogue} ActionCatalogue */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEvents} RuntimeEvents */
/** @typedef {import("@local/vibe64-accounts/server/types").AccountsService} AccountsService */
/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */
/** @typedef {import("./types.js").ColleagueNameResolver} ColleagueNameResolver */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */

/**
 * One Colleague service: its concerns share one service state and are built
 * once, each from the concerns it calls.
 * @param {object} dependencies
 * @param {ActionCatalogue} dependencies.actions
 * @param {AccountsService} dependencies.accounts
 * @param {TerminalsService} dependencies.terminals
 * @param {string} dependencies.systemRoot
 * @param {RuntimeEvents} dependencies.events
 * @param {ColleagueNameResolver} dependencies.resolveName
 * @param {number} [dependencies.watchPollMs]
 * @param {number} [dependencies.watchDebounceMs]
 * @param {number} [dependencies.nativeSeedMessages] how many recent messages a fresh native conversation's seed quotes
 * @param {number} [dependencies.nativeGraceMs] how long a native turn waits for its final answer and a failure's detail once it reports it is over (tests pass a short one)
 * @param {RuntimeLogger} dependencies.logger
 */
function createColleagueService({
  actions,
  accounts,
  terminals,
  systemRoot,
  events,
  resolveName,
  watchPollMs = 30000,
  watchDebounceMs = 250,
  nativeSeedMessages = COLLEAGUE_NATIVE_SEED_MESSAGES,
  nativeGraceMs = COLLEAGUE_NATIVE_GRACE_MS,
  logger
}) {
  if (!path.isAbsolute(systemRoot || "")) throw new TypeError("Colleague needs the private application system root.");
  const serviceState = createColleagueServiceState();
  const records = createColleagueRecords({
    actions,
    terminals,
    events,
    serviceState,
    logger
  });
  const threads = createColleagueThreads({
    systemRoot,
    serviceState,
    records,
    logger
  });
  const conversations = createColleagueConversations({
    actions,
    accounts,
    logger,
    terminals,
    serviceState,
    records,
    threads,
    nativeSeedMessages,
    nativeGraceMs
  });
  const watchSources = createWatchSources();
  // Built in: a session's Save, beside the sources owners register.
  watchSources.register(sessionSaveWatchSource({ actions }));
  const watchReading = createWatchReading({ actions, watchSources });
  const turnInputs = createColleagueTurnInputs({
    actions,
    watchReading,
    records,
    threads,
    resolveName
  });
  const worker = createColleagueWorker({
    actions,
    terminals,
    watchPollMs,
    watchDebounceMs,
    serviceState,
    records,
    threads,
    conversations,
    turnInputs,
    logger
  });
  const watches = createColleagueWatches({
    events,
    watchSources,
    watchReading,
    watchDebounceMs,
    serviceState,
    records,
    threads,
    worker,
    logger
  });
  const history = createColleagueHistory({
    serviceState,
    records,
    threads,
    worker,
    watches
  });
  const navigation = createColleagueFocusAndNavigation({ threads });
  const browserConversations = createColleagueBrowserConversations({
    actions,
    serviceState,
    records,
    threads,
    conversations
  });
  const turns = createColleagueTurns({
    terminals,
    serviceState,
    records,
    threads,
    conversations,
    worker,
    logger
  });

  return Object.freeze({
    browserConversations,
    registerConversationSource: watches.registerConversationSource,
    registerWatchSource: watches.registerWatchSource,
    listWatchSources: watches.listWatchSources,
    watchState: watches.watchState,
    // Colleague's second door (its MCP server) reads and decides watches through the same owner.
    watchReading,
    read: turns.read,
    startFresh: history.startFresh,
    readHistory: history.readHistory,
    readHistoryPage: history.readHistoryPage,
    listWatches: watches.listWatches,
    readAssignments: watches.readAssignments,
    createAssignment: watches.createAssignment,
    linkAssignments: watches.linkAssignments,
    relayAssignmentMessage: watches.relayAssignmentMessage,
    sendAssignmentMessage: watches.sendAssignmentMessage,
    createAssignmentReview: watches.createAssignmentReview,
    updateAssignment: watches.updateAssignment,
    summarize: turns.summarize,
    watch: watches.watch,
    cancelWatch: watches.cancelWatch,
    pauseWatch: watches.pauseWatch,
    resumeWatch: watches.resumeWatch,
    selectModel: turns.selectModel,
    context: navigation.context,
    focus: navigation.focus,
    navigate: navigation.navigate,
    guide: navigation.guide,
    acknowledgeNavigation: navigation.acknowledgeNavigation,
    releaseLearnThread: threads.releaseLearnThread,
    send: turns.send,
    stop: turns.stop,
    wait: turns.wait,
    turnRunningIn: turns.runningIn,
    close: turns.close
  });
}

export { createColleagueService };
