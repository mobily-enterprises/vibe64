import { appCredentialContext, GITHUB_ACCOUNT_MODE_LOCAL, githubCredentialContext } from "@local/vibe64-execution/server";
import { codexRuntimeContext, codexRuntimeContextRequiringSystemRoot } from "@local/studio-terminal-core/server/codexRuntimeContext";
import { isAssistantRoutingOwner } from "@local/vibe64-runtime/shared/assistantRouting";
import { projectServiceNamespaceRoot } from "@local/vibe64-core/server/projectServiceSelection";
import { resolveStudioTargetRoot, resolveVibe64SystemRoot } from "@local/vibe64-core/server/studioRoots";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const BROWSER_AUTH_MODE = "browser";
const DEVICE_AUTH_MODE = "device";
const API_KEY_AUTH_MODE = "api_key";

const ALL_CODEX_AUTH_MODES = Object.freeze([
  BROWSER_AUTH_MODE,
  DEVICE_AUTH_MODE,
  API_KEY_AUTH_MODE
]);

/**
 * The kind of Codex sign-in a way of signing in makes: an API key the team may use, else the person's own subscription.
 * @param {string} mode
 * @returns {"api-key" | "subscription"}
 */
function codexSignInKindForMode(mode = "") {
  return mode === API_KEY_AUTH_MODE ? "api-key" : "subscription";
}

function resolveVibe64AccountsRoot(targetRoot, env) {
  return resolveStudioTargetRoot({
    env,
    explicitRoot: targetRoot
  });
}

// The optional capability a composing host supplies its own account runtime under; without one, Accounts uses
// createAccountsRuntime's local runtime.
const ACCOUNTS_RUNTIME_TOKEN = "vibe64.accounts.runtime";

function authError(code, message, extra = {}) {
  return {
    ...extra,
    code,
    error: message,
    errors: [
      {
        code,
        message
      }
    ],
    ok: false
  };
}

function normalizeCodexAuthModes(modes = ALL_CODEX_AUTH_MODES) {
  const normalizedModes = Array.isArray(modes) && modes.length
    ? modes
    : ALL_CODEX_AUTH_MODES;
  return new Set(
    normalizedModes
      .map((mode) => String(mode || "").trim().toLowerCase())
      .filter((mode) => ALL_CODEX_AUTH_MODES.includes(mode))
  );
}

/**
 * What an account runtime adds to an account change's log line: nothing by default.
 */
function noDebugInput() {
  return {};
}

/**
 * The GitHub identity a person linked before: a host may remember one.
 */
function noPreviousGithub() {
  return null;
}

/**
 * Who may manage AI here: Claude and Codex sign-in, saved provider keys, model
 * access and model routing. By default only the workspace owner may. No actor
 * reaches here only in a standalone editor (a host's action context refuses a
 * missing user first), whose one person is its owner on every lane.
 */
function ownerManagesAi(input = {}) {
  return isAssistantRoutingOwner(input.vibe64User) ? null
    : authError("vibe64_owner_required", "Only the workspace owner can manage AI connections and models.");
}

function unsupportedCodexAuthMode() {
  return "This Codex login method is not available for this Vibe64 account runtime.";
}

/**
 * @param {object} dependencies
 * @param {string[]} [dependencies.allowedCodexAuthModes]
 * @param {string} [dependencies.daemonHome]
 * @param {number | null} [dependencies.daemonGid]
 * @param {number | null} [dependencies.daemonUid]
 * @param {string} [dependencies.daemonUsername]
 * @param {(input: object) => object} [dependencies.debugInput]
 * @param {RuntimeEnv} dependencies.env the process environment: the system root and the Codex runtime read it
 * @param {string} [dependencies.githubAccountMode]
 * @param {(input: object) => object | null} [dependencies.previousGithub]
 * @param {ProjectService | null} [dependencies.project]
 * @param {(input: object) => object | null} [dependencies.requireAiManagement]
 * @param {boolean} [dependencies.requireExplicitRoots]
 * @param {string} [dependencies.systemRoot]
 * @param {string} [dependencies.targetRoot]
 * @param {(mode: string) => string} [dependencies.unsupportedCodexAuthModeMessage]
 */
function createAccountsRuntime({
  allowedCodexAuthModes = ALL_CODEX_AUTH_MODES,
  daemonHome = "",
  daemonGid = null,
  daemonUid = null,
  daemonUsername = "",
  debugInput = noDebugInput,
  env,
  githubAccountMode = GITHUB_ACCOUNT_MODE_LOCAL,
  previousGithub = noPreviousGithub,
  // readable-check: allow dependency-default - cross-repository slot vibe64.accounts.runtime: a composing host builds its runtime with no project, so its target root is empty
  project = null,
  requireAiManagement = ownerManagesAi,
  requireExplicitRoots = true,
  systemRoot = "",
  targetRoot = "",
  unsupportedCodexAuthModeMessage = unsupportedCodexAuthMode
}) {
  const explicitSystemRoot = String(systemRoot || "").trim();
  const resolvedSystemRoot = requireExplicitRoots && !explicitSystemRoot
    ? ""
    : resolveVibe64SystemRoot({
      env,
      explicitRoot: systemRoot
    });
  const codexAuthModes = normalizeCodexAuthModes(allowedCodexAuthModes);
  const readCodexRuntimeContext = requireExplicitRoots ? codexRuntimeContextRequiringSystemRoot : codexRuntimeContext;

  function currentTargetRoot() {
    const selectedTargetRoot = String(targetRoot || (project ? projectServiceNamespaceRoot(project) : "")).trim();
    return selectedTargetRoot ? resolveVibe64AccountsRoot(selectedTargetRoot, env) : "";
  }

  function readClaudeContext() {
    return appCredentialContext({
      home: daemonHome || undefined,
      gid: daemonGid ?? undefined,
      uid: daemonUid ?? undefined,
      username: daemonUsername
    });
  }

  function readCodexContext() {
    return readCodexRuntimeContext({
      env,
      gid: daemonGid ?? undefined,
      home: daemonHome || undefined,
      systemRoot: resolvedSystemRoot,
      uid: daemonUid ?? undefined,
      username: daemonUsername
    });
  }

  function codexModeAllowed(mode = "") {
    return codexAuthModes.has(String(mode || "").trim().toLowerCase());
  }

  function readDebugInput(input = {}) {
    return debugInput(input) || {};
  }

  function readGithubContext(input = {}) {
    return githubCredentialContext(input, {
      accountMode: githubAccountMode
    });
  }

  function readPreviousGithub(input = {}) {
    return previousGithub(input);
  }

  /**
   * The one answer to who may manage AI here; a host may override it. Every
   * caller reads it at once, so a policy that answers with a promise is refused
   * loudly instead of reading as a refusal everywhere.
   */
  function checkAiManagement(input = {}) {
    const refusal = requireAiManagement(input);
    if (refusal instanceof Promise) {
      throw new TypeError("requireAiManagement answers at once with null or a refusal, never with a promise.");
    }
    return refusal;
  }

  function unsupportedCodexAuthModeText(mode = "") {
    return unsupportedCodexAuthModeMessage(mode);
  }

  return Object.freeze({
    claudeContext: readClaudeContext,
    codexContext: readCodexContext,
    codexModeAllowed,
    currentTargetRoot,
    debugInput: readDebugInput,
    githubContext: readGithubContext,
    previousGithub: readPreviousGithub,
    requireAiManagement: checkAiManagement,
    systemRoot: resolvedSystemRoot,
    unsupportedCodexAuthModeMessage: unsupportedCodexAuthModeText
  });
}

export {
  ACCOUNTS_RUNTIME_TOKEN,
  API_KEY_AUTH_MODE,
  authError,
  BROWSER_AUTH_MODE,
  codexSignInKindForMode,
  createAccountsRuntime,
  DEVICE_AUTH_MODE
};
