import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { runsBrowserChecksNow } from "./planItemChecks.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("./types.js").CheckRunner} CheckRunner */

// How long a session's guidance waits for the host's answer to whether a test machine takes its checks: one that
// answers later is no, so a machines' listing that hangs costs a chat's guidance at most this.
const TEST_MACHINES_ANSWER_MS = 2_000;
// How long a request going out waits for the host's helper limit: one that answers later gives none, and the Work in
// parallel line stays as it is.
const HELPER_CONCURRENCY_ANSWER_MS = 2_000;

/**
 * The engine-neutral Vibe64 guidance input of a session conversation. Codex,
 * Claude and OpenCode all register this one description of the session's
 * managed commands, so every engine is told about the same commands.
 * @param {object} input
 * @param {"main" | "temporary"} input.conversationKind
 * @param {RuntimeEnv} [input.env] carries the host's own agent guidance, if any
 * @param {object} input.commands the session's managed command services; each is absent when unavailable
 */
function sessionGuidanceInput({ conversationKind, env, commands }) {
  return {
    scope: "session",
    conversationKind,
    ...(env?.VIBE64_HOST_AGENT_GUIDANCE ? { hostGuidance: env.VIBE64_HOST_AGENT_GUIDANCE } : {}),
    session: {
      managedDatabaseRefresh: Boolean(commands.agentDatabaseCommand),
      managedEnvironment: Boolean(commands.agentEnvCommand),
      managedGit: Boolean(commands.codexGitCommand),
      // Absent rather than false: guidance registered before pages existed stays valid.
      ...(commands.agentPagesCommand ? { managedPages: true } : {}),
      managedPreview: Boolean(commands.agentPreviewCommand)
    }
  };
}

/**
 * Reports a conversation whose instructions lack Genesis's project guidance because Genesis failed
 * or did not answer in time; the conversation goes on with Vibe64's own guidance.
 * @param {RuntimeLogger} logger
 * @param {{ engineId: string, sessionId: string }} fields
 * @returns {(error: Error) => void}
 */
function reportGenesisGuidanceUnavailable(logger, fields) {
  return (error) => logOperationalEvent(logger, "warn", {
    ...fields,
    code: error?.code || error?.name,
    component: "vibe64.agent_guidance",
    error: String(error?.message || error),
    event: "vibe64.agent_guidance.genesis_unavailable"
  }, "Genesis project guidance is unavailable; the conversation goes on with Vibe64's guidance alone.");
}

/**
 * Reports a conversation whose Vibe64 guidance Genesis cut to fit its limit (its HOST_CONTEXT_TRUNCATED warning, which
 * names the sizes): the conversation goes on with Genesis's guidance whole and Vibe64's up to the cut, which
 * genesisHostContextRegistry.unit.test.js keeps from happening.
 * @param {RuntimeLogger} logger
 * @param {{ engineId: string, sessionId: string }} fields
 * @returns {(warning: { code: string, message: string }) => void}
 */
function reportHostGuidanceCut(logger, fields) {
  return (warning) => logOperationalEvent(logger, "warn", {
    ...fields,
    code: warning.code,
    component: "vibe64.agent_guidance",
    error: String(warning.message || ""),
    event: "vibe64.agent_guidance.host_guidance_cut"
  }, "Genesis cut Vibe64's session guidance to fit its limit; the conversation has Genesis's guidance and Vibe64's up to the cut.");
}

/**
 * Whether a test machine takes the workspace's checks now, as the host's check runner answers (its runsBrowserChecks(),
 * within TEST_MACHINES_ANSWER_MS): false without a runner, or when it throws or answers later. Asked each time, since a
 * workspace's test machines come and go.
 * @param {CheckRunner | null} checkRunner
 */
function readTestMachineChecks(checkRunner) {
  return runsBrowserChecksNow(checkRunner, TEST_MACHINES_ANSWER_MS);
}

/**
 * A session conversation's guidance input with the host's answer: `checksOnTestMachines` while a test machine takes the
 * workspace's checks, absent otherwise (a context registered with it loses it once none does). Each engine adds it
 * where it registers or renders the guidance, which it does asynchronously (Claude's chat guidance, Codex's thread
 * binding and instructions, OpenCode's registry), never where it builds the input, which Codex and OpenCode do in
 * synchronous getters. A scoped helper's ephemeral context is returned as it is.
 * @param {object} promptContext
 * @param {boolean} checksOnTestMachines
 */
function withTestMachineChecks(promptContext, checksOnTestMachines) {
  if (promptContext?.scope !== "session") return promptContext;
  const { checksOnTestMachines: _earlier, ...session } = promptContext.session;
  return { ...promptContext, session: checksOnTestMachines ? { ...session, checksOnTestMachines: true } : session };
}

/**
 * How many helpers the host's machine runs at once, as its check runner answers (its helperConcurrency(), answering
 * `{ atOnce: N }`, within `ms`): undefined without the method, or when it throws, answers later, or answers anything
 * but a whole number of at least 1. Asked as each request goes out, since a machine's limits can change.
 * @param {CheckRunner | null} checkRunner
 * @param {number} [ms]
 * @returns {Promise<number | undefined>}
 */
async function readHelperConcurrency(checkRunner, ms = HELPER_CONCURRENCY_ANSWER_MS) {
  // readable-check: allow method-probe - optional operation: a host may know its machine's helper limit
  if (typeof checkRunner?.helperConcurrency !== "function") return undefined;
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, null);
  });
  try {
    const answer = await Promise.race([Promise.resolve().then(() => checkRunner.helperConcurrency()), late]);
    return Number.isSafeInteger(answer?.atOnce) && answer.atOnce >= 1 ? answer.atOnce : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export {
  readHelperConcurrency, readTestMachineChecks, reportGenesisGuidanceUnavailable, reportHostGuidanceCut, sessionGuidanceInput,
  withTestMachineChecks
};
