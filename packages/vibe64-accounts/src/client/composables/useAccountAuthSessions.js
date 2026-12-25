import { computed, reactive, ref, unref } from "vue";
import { isRecord, normalizeObject } from "@jskit-ai/kernel/shared/support/normalize";
import { useRealtimeEvent } from "@jskit-ai/realtime/client/composables/useRealtimeEvent";
import {
  isVibe64BrowserFlagEnabled
} from "@local/vibe64-core/shared";
import {
  VIBE64_ACCOUNT_AUTH_SESSION_CHANGED_EVENT
} from "../lib/accountsGateApi.js";
import { cleanAuthOutput, deviceUserCode, redactedAuthOutputTail } from "../../shared/authOutput.js";
import { validateGitIdentityInputs } from "../../shared/gitIdentityInput.js";
import { pageClipboard } from "../browser.js";

const DEFAULT_RECOVERY_POLL_INTERVAL_MS = 30_000;
const MAX_POLL_FAILURE_BACKOFF_MS = 5 * 60_000;
const AUTH_DEBUG_MARKER = "VIBE64_ACCOUNTS_DEBUG";
const AUTH_DEBUG_QUERY_PARAM = "vibe64_accounts_debug";
const AUTH_DEBUG_STORAGE_KEY = "vibe64:accounts-debug";
const CODEX_DEVICE_AUTH_URL = "https://auth.openai.com/codex/device";

function authDebug(event, fields = {}) {
  if (!isVibe64BrowserFlagEnabled({
    queryParam: AUTH_DEBUG_QUERY_PARAM,
    storageKey: AUTH_DEBUG_STORAGE_KEY
  })) {
    return;
  }
  console.debug(`[${AUTH_DEBUG_MARKER}] ${JSON.stringify({
    marker: AUTH_DEBUG_MARKER,
    timestamp: new Date().toISOString(),
    event,
    ...fields
  })}`);
}

function ignoreConnected() {}

/**
 * The sign-in sessions of a setup screen's accounts: starting, following, cancelling and copying them, and signing
 * out. The browser window, clipboard, clock and interval are the page's own unless a test supplies them.
 * @param {import("./useVibe64Accounts.js").Vibe64Accounts} accounts
 * @param {{
 *   accountRows: import("vue").MaybeRef<object[]>,
 *   browserWindow?: Window | null,
 *   clearIntervalFn?: (timer: unknown) => void,
 *   clipboard?: Clipboard | null,
 *   nowFn?: () => number,
 *   onConnected?: (account: object) => void,
 *   pollIntervalMs?: number,
 *   setIntervalFn?: (callback: () => void, delayMs: number) => unknown
 * }} options
 */
function useAccountAuthSessions(
  accounts,
  {
    accountRows,
    browserWindow = defaultBrowserWindow(),
    clearIntervalFn,
    clipboard = pageClipboard(browserWindow),
    nowFn = Date.now,
    onConnected = ignoreConnected,
    pollIntervalMs = DEFAULT_RECOVERY_POLL_INTERVAL_MS,
    setIntervalFn
  } = {}
) {
  const activeSessions = reactive({});
  const authCopyStatus = reactive({});
  const localError = ref("");
  const logoutAccountId = ref("");
  const scheduler = createScheduler({
    browserWindow,
    clearIntervalFn,
    setIntervalFn
  });

  let pollTimer = null;
  let pollInFlight = false;
  let pollFailureCount = 0;
  // The words of the last failed poll, so a later poll that works can clear exactly that notice.
  let pollErrorMessage = "";
  let nextPollAllowedAt = 0;

  const authBusy = computed(() => {
    return Object.values(activeSessions).some((session) => session?.status === "authenticating");
  });
  const activeAuthSessionIds = computed(() => {
    return new Set(Object.values(activeSessions)
      .map((session) => String(session?.id || "").trim())
      .filter(Boolean));
  });
  const authSessionRealtime = useRealtimeEvent({
    enabled: computed(() => activeAuthSessionIds.value.size > 0),
    event: VIBE64_ACCOUNT_AUTH_SESSION_CHANGED_EVENT,
    matches({ payload } = {}) {
      const sessionId = authSessionIdFromRealtimePayload(payload);
      return Boolean(sessionId) && activeAuthSessionIds.value.has(sessionId);
    },
    async onEvent({ payload } = {}) {
      const sessionId = authSessionIdFromRealtimePayload(payload);
      // A sign-in cancelled in another view is over: forget it rather than read a session that is gone.
      if (payload?.status === "cancelled") {
        const cancelled = Object.values(activeSessions).find((session) => session?.id === sessionId);
        if (cancelled) forgetSession(cancelled);
        await refreshStatus();
        stopPollingIfIdle();
        return;
      }
      const session = await accounts.readAuthSession(sessionId);
      if (!isRecord(session) || !session.id) {
        return;
      }
      authDebug("client.auth.realtime.session", authSessionDebugFields(session));
      await handleAuthSessionUpdate(session, {
        event: "client.auth.session.realtime"
      });
    }
  });
  const logoutBusy = computed(() => Boolean(logoutAccountId.value));
  const errorMessage = computed(() => {
    if (localError.value || unref(accounts.loadError)) {
      return localError.value || unref(accounts.loadError);
    }
    return accounts.startAuthCommand?.messageType === "error"
      ? accounts.startAuthCommand.message
      : "";
  });

  function activeSessionFor(accountId) {
    return activeSessions[accountId] || null;
  }

  function loginDisabled(account = {}, authOptions = {}) {
    return authBusy.value ||
      logoutBusy.value ||
      (account.connected === true && account.gitIdentityRequired !== true) ||
      (account.gitIdentityRequired === true && !validGitIdentity(authOptions));
  }

  async function refreshStatus() {
    await accounts.refresh();
  }

  async function startBrowserAuth(accountId, authOptions = {}) {
    await startAuth(accountId, "browser", authOptions);
  }

  async function startDeviceAuth(accountId = "codex") {
    await startAuth(accountId || "codex", "device");
  }

  async function startApiKeyAuth(accountId = "codex", apiKey = "") {
    await startAuth(accountId || "codex", "api_key", {
      apiKey
    });
  }

  async function startAuth(accountId, mode = "browser", authOptions = {}) {
    localError.value = "";
    authDebug("client.auth.start.request", {
      accountId,
      mode
    });
    const account = accountFor(accountId);
    if (account?.gitIdentityRequired === true && !validGitIdentity(authOptions)) {
      localError.value = "Git user.name and user.email are required before GitHub login.";
      authDebug("client.auth.start.skip", {
        accountId,
        reason: "missing_git_identity"
      });
      return;
    }
    if (account?.connected === true && account.gitIdentityRequired !== true) {
      authDebug("client.auth.start.skip", {
        accountId,
        reason: "already_connected"
      });
      return;
    }

    try {
      const startArgs = [accountId, mode];
      if (Object.keys(authOptions).length) {
        startArgs.push(authOptions);
      }
      const session = await accounts.startAuth(...startArgs);
      authDebug("client.auth.start.response", authSessionDebugFields(session));
      if (!session?.id) {
        throw new Error("The sign-in could not start: Vibe64 did not answer with it. Try again.");
      }
      rememberAuthSession(session);
      await handleAuthSessionUpdate(session);
      if (authBusy.value) startRecoveryPolling();
    } catch (error) {
      authDebug("client.auth.start.error", {
        accountId,
        message: String(error?.message || error || "Login could not start."),
        mode
      });
      localError.value = String(error?.message || error || "Login could not start.");
    }
  }

  async function logoutAccount(accountId) {
    localError.value = "";
    logoutAccountId.value = String(accountId || "");
    let result;
    try {
      result = await accounts.logout(accountId);
    } catch (error) {
      localError.value = String(error?.message || error || "Logout failed.");
      return;
    } finally {
      logoutAccountId.value = "";
    }
    // The sign-out answers with the account's new row: it shows at once, and
    // the other rows update in the background without holding the button.
    accounts.showAccount(result?.account);
    void accounts.reloadLocalStatus().catch(() => {});
  }

  // Cancels a sign-in. One the editor no longer knows (it restarted meanwhile) is over already, as a cancel makes it.
  async function cancelOrForgotten(sessionId) {
    try {
      await accounts.cancelAuthSession(sessionId);
    } catch (error) {
      if (error?.code !== "unknown_auth_session") throw error;
    }
  }

  async function cancelSession(session = {}) {
    if (!session.id) {
      return;
    }
    try {
      await cancelOrForgotten(session.id);
      forgetSession(session);
      await refreshStatus();
      stopPollingIfIdle();
      return true;
    } catch (error) {
      localError.value = String(error?.message || error || "Login could not be cancelled. Try again.");
      return false;
    }
  }

  async function copyAuthUrl(session = {}) {
    const sessionId = String(session.id || "");
    const url = String(session.authUrl || "").trim();
    if (!sessionId || !url) {
      return false;
    }
    if (!clipboard) {
      localError.value = "Auth link could not be copied because clipboard access is unavailable.";
      return false;
    }

    try {
      await clipboard.writeText(url);
      authCopyStatus[sessionId] = "Auth link copied.";
      return true;
    } catch (error) {
      localError.value = String(error?.message || error || "Auth link could not be copied.");
      return false;
    }
  }

  async function copyAuthCode(session = {}) {
    const sessionId = String(session.id || "");
    const userCode = authSessionUserCode(session);
    if (!sessionId || !userCode) {
      return false;
    }
    if (!clipboard) {
      localError.value = "One-time code could not be copied because clipboard access is unavailable.";
      return false;
    }

    try {
      await clipboard.writeText(userCode);
      authCopyStatus[sessionId] = "One-time code copied.";
      return true;
    } catch (error) {
      localError.value = String(error?.message || error || "One-time code could not be copied.");
      return false;
    }
  }

  async function pollAuthSessions() {
    const sessions = Object.values(activeSessions).filter((session) => {
      return session?.id && session.status === "authenticating";
    });
    authDebug("client.auth.poll.start", {
      sessionCount: sessions.length
    });
    if (!sessions.length) {
      stopPolling();
      return;
    }

    for (const session of sessions) {
      try {
        const nextSession = await accounts.readAuthSession(session.id);
        authDebug("client.auth.poll.response", authSessionDebugFields(nextSession));
        if (!isRecord(nextSession) || !nextSession.id) {
          throw new Error("Vibe64 did not say how this sign-in is going. It checks again shortly.");
        }
        await handleAuthSessionUpdate(nextSession, {
          event: "client.auth.session.poll",
          previousSession: session
        });
      } catch (error) {
        const message = String(error?.message || error || "Login polling failed.");
        authDebug("client.auth.poll.error", {
          accountId: session.account?.id || "",
          message,
          sessionId: session.id
        });
        localError.value = message;
        pollErrorMessage = message;
        throw error;
      }
    }

    pollFailureCount = 0;
    nextPollAllowedAt = 0;
    // A poll that works again ends its own failure notice; any other error the person has not read yet stays.
    if (pollErrorMessage && localError.value === pollErrorMessage) localError.value = "";
    pollErrorMessage = "";
    stopPollingIfIdle();
  }

  function startRecoveryPolling() {
    if (pollTimer) {
      authDebug("client.auth.poll.reuse_timer", {});
      return;
    }
    authDebug("client.auth.poll.start_timer", {
      pollIntervalMs
    });
    pollTimer = scheduler.setInterval(() => {
      void runPollTick();
    }, pollIntervalMs);
  }

  async function runPollTick() {
    const now = Number(nowFn());
    if (pollInFlight || (nextPollAllowedAt && now < nextPollAllowedAt)) {
      authDebug("client.auth.poll.skip_tick", {
        inFlight: pollInFlight,
        nextPollAllowedAt
      });
      return;
    }

    pollInFlight = true;
    try {
      await pollAuthSessions();
    } catch (error) {
      pollFailureCount += 1;
      nextPollAllowedAt = now + pollFailureBackoffMs(pollFailureCount, pollIntervalMs);
      pollErrorMessage = String(error?.message || error || "Login polling failed.");
      localError.value = pollErrorMessage;
    } finally {
      pollInFlight = false;
    }
  }

  function stopPolling() {
    if (!pollTimer) {
      return;
    }
    authDebug("client.auth.poll.stop_timer", {});
    scheduler.clearInterval(pollTimer);
    pollTimer = null;
  }

  function stopPollingIfIdle() {
    if (!Object.values(activeSessions).some((session) => session?.status === "authenticating")) {
      stopPolling();
    }
  }

  async function handleAuthSessionUpdate(nextSession = {}, {
    event = "client.auth.session.updated",
    previousSession = null
  } = {}) {
    const accountId = authSessionAccountId(nextSession) || authSessionAccountId(previousSession);
    if (activeSessions[accountId]?.id !== nextSession.id) return;
    rememberAuthSession(nextSession);
    if (nextSession.status === "connected") {
      forgetSession(nextSession);
      localError.value = "";
      onConnected(nextSession.account);
      await refreshStatus();
      authDebug("client.auth.session.connected", {
        accountId,
        authSessionId: String(nextSession.id || previousSession?.id || ""),
        event
      });
    } else if (nextSession.status === "failed") {
      await refreshStatus();
    }
    stopPollingIfIdle();
  }

  function accountFor(accountId) {
    const rows = Array.isArray(unref(accountRows)) ? unref(accountRows) : [];
    return rows.find((account) => account.id === accountId) || null;
  }

  function openAuthUrl(session = {}) {
    const url = String(session.authUrl || "").trim();
    if (!url) {
      return;
    }

    browserWindow?.open(url, "_blank", "noopener");
  }

  function authSessionNeedsTerminalAttention(session = {}) {
    if (authSessionAccountId(session) === "claude") return Boolean(session.id) && session.status !== "connected";
    return codexAuthSessionNeedsTerminalAttention(session);
  }

  function rememberAuthSession(session = {}) {
    const enrichedSession = enrichAuthSession(session);
    const accountId = enrichedSession.account?.id || "";
    if (!accountId || !enrichedSession.id) {
      authDebug("client.auth.session.remember_skip", {
        hasAccountId: Boolean(accountId),
        hasSessionId: Boolean(enrichedSession.id),
        status: enrichedSession.status || ""
      });
      return;
    }
    authDebug("client.auth.session.remember", authSessionDebugFields(enrichedSession));
    activeSessions[accountId] = enrichedSession;
  }

  function forgetSession(session = {}) {
    const accountId = session.account?.id || "";
    if (!accountId) {
      return;
    }
    if (session.id) {
      delete authCopyStatus[session.id];
    }
    authDebug("client.auth.session.forget", {
      accountId,
      sessionId: session.id || ""
    });
    delete activeSessions[accountId];
  }

  return {
    activeSessionFor,
    authCopyStatus,
    authLinkCopyStatus: authCopyStatus,
    authBusy,
    authSessionNeedsTerminalAttention,
    authSessionRealtime,
    cancelSession,
    copyAuthCode,
    copyAuthUrl,
    errorMessage,
    localError,
    loginDisabled,
    logoutAccount,
    logoutAccountId,
    logoutBusy,
    openAuthUrl,
    pollAuthSessions,
    refreshStatus,
    startBrowserAuth,
    startDeviceAuth,
    startApiKeyAuth,
    stopPolling
  };
}

function pollFailureBackoffMs(failureCount = 1, pollIntervalMs = DEFAULT_RECOVERY_POLL_INTERVAL_MS) {
  const interval = Number(pollIntervalMs);
  const base = Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_RECOVERY_POLL_INTERVAL_MS;
  const count = Math.max(1, Number(failureCount) || 1);
  return Math.min(base * 2 ** count, MAX_POLL_FAILURE_BACKOFF_MS);
}

function authSessionDebugFields(session = {}) {
  const normalizedSession = normalizeObject(session);
  return {
    accountId: normalizedSession.account?.id || "",
    authUrlPresent: Boolean(normalizedSession.authUrl),
    exitCode: normalizedSession.exitCode ?? null,
    hasOutput: Boolean(normalizedSession.output),
    mode: normalizedSession.mode || "",
    outputLength: String(normalizedSession.output || "").length,
    outputTail: authSessionAccountId(normalizedSession) === "claude" ? "" : redactedAuthOutputTail(normalizedSession.output),
    sessionId: normalizedSession.id || "",
    status: normalizedSession.status || "",
    terminalStatus: normalizedSession.terminalStatus || "",
    userCodePresent: Boolean(normalizedSession.userCode)
  };
}

function authSessionUserCode(session = {}) {
  const normalizedSession = normalizeObject(session);
  const existing = String(normalizedSession.userCode || "").trim();
  if (existing) {
    return existing.toUpperCase();
  }
  if (normalizedSession.mode !== "device") {
    return "";
  }
  return deviceUserCode(normalizedSession.output);
}

function authSessionAccountId(session = {}) {
  const normalizedSession = normalizeObject(session);
  return String(normalizedSession.account?.id || "").trim();
}

function authSessionIdFromRealtimePayload(payload = {}) {
  const source = normalizeObject(payload);
  return String(source.sessionId || source.session?.id || source.id || "").trim();
}

function codexAuthSessionNeedsTerminalAttention(session = {}) {
  if (authSessionAccountId(session) !== "codex" || !session.id || session.status === "connected") {
    return false;
  }
  if (session.status === "failed" || session.terminalStatus === "exited") {
    return true;
  }
  if (session.error || session.closeError || session.terminalError) {
    return true;
  }
  const output = cleanAuthOutput(session.output).trim();
  if (!output) {
    return false;
  }
  if (session.mode === "device") {
    return !authSessionUserCode(session);
  }
  return session.mode === "api_key";
}

function enrichAuthSession(session = {}) {
  if (!isRecord(session)) {
    return {};
  }
  const userCode = authSessionUserCode(session);
  if (!userCode) {
    return session;
  }
  return {
    ...session,
    authUrl: String(session.authUrl || "").trim() || CODEX_DEVICE_AUTH_URL,
    userCode
  };
}

function defaultBrowserWindow() {
  return typeof window === "undefined" ? null : window;
}

function createScheduler({
  browserWindow,
  clearIntervalFn,
  setIntervalFn
}) {
  return {
    clearInterval: clearIntervalFn || browserWindow?.clearInterval?.bind(browserWindow) || globalThis.clearInterval,
    setInterval: setIntervalFn || browserWindow?.setInterval?.bind(browserWindow) || globalThis.setInterval
  };
}

function validGitIdentity(input = {}) {
  return validateGitIdentityInputs({
    name: input.gitUserName || input.name, email: input.gitUserEmail || input.email
  }).ok;
}

export {
  codexAuthSessionNeedsTerminalAttention,
  pollFailureBackoffMs,
  useAccountAuthSessions
};
