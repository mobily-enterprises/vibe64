import { createServer } from "node:http";
import crypto from "node:crypto";
import {
  lstatSync
} from "node:fs";

import {
  currentProjectScopeKey
} from "@local/vibe64-core/server/projectRequestContext";
import { normalizePreviewAuthKind } from "@local/vibe64-core/server/previewAuth";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { isLoopbackAddress } from "@local/vibe64-core/server/localStudioRequest";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { vibe64SessionDebugError, vibe64SessionDebugLog } from "@local/vibe64-runtime/server/sessionDebugLog";

import { previewDiagnosticUrl, PREVIEW_PRESENCE_INTERVAL_MS } from "../shared/launchPreviewProtocol.js";
import { createPreviewAccess } from "./launchPreviewAccess.js";
import { previewProxyDebugLog } from "./launchPreviewDebugLog.js";
import {
  appendPreviewTokenQueryParam,
  normalizePreviewEditorOrigin,
  normalizePreviewTargetHref,
  previewOriginHost,
  requestPreviewOrigin
} from "./launchPreviewHeaders.js";
import {
  connectPreviewSocket,
  listenOnPreviewPort,
  listenOnPreviewSocket,
  normalizePreviewPublicOrigin,
  previewPublicSocketPath,
  pruneStalePreviewSockets
} from "./launchPreviewListening.js";
import {
  closePreviewServer,
  createPreviewProxyConnectionTracker,
  DEFAULT_PREVIEW_PROXY_SOCKET_IDLE_TIMEOUT_MS,
  trackPreviewServerSockets
} from "./launchPreviewConnections.js";
import { createPreviewIdentityGrantConsumer } from "./launchPreviewIdentity.js";
import {
  answerSleepingPreviewRequest,
  DEFAULT_PREVIEW_TARGET_RESTART_WAIT_MS,
  proxyPreviewRequest,
  proxyPreviewUpgrade,
  rejectSleepingPreviewUpgrade
} from "./launchPreviewForwarding.js";
import { createPreviewFrameLoadRecorder } from "./launchPreviewFrameLoads.js";
import { NO_PREVIEW_LAUNCH_HOST, hostRequestHeaders } from "./previewLaunchHost.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const PREVIEW_PROXY_SOCKET_IDLE_TIMEOUT_MS_ENV = "VIBE64_PREVIEW_PROXY_SOCKET_IDLE_TIMEOUT_MS";

/**
 * @param {number | undefined} value
 * @param {RuntimeEnv} env
 */
function normalizePreviewProxySocketIdleTimeoutMs(value, env) {
  const number = Number(value ?? env[PREVIEW_PROXY_SOCKET_IDLE_TIMEOUT_MS_ENV]);
  return Number.isSafeInteger(number) && number > 0
    ? number
    : DEFAULT_PREVIEW_PROXY_SOCKET_IDLE_TIMEOUT_MS;
}

/**
 * The Preview proxies of one controller, keyed by project, session and public origin.
 * Each key keeps its access (launchPreviewAccess.js: its token, the app
 * cookies it holds for its browser pages, window tickets) while its proxy is
 * replaced, as every app restart does, so a Preview page already open keeps
 * its cookie and its app session. Stopping the Preview (`stop`) drops the held
 * cookies and tickets; the access goes with the session (`retire`) or the
 * controller (`closeAll`). It lives only in memory, so a server restart issues
 * a new token. A Preview idle cleanup put to sleep (`sleep`) keeps its key's
 * access and public address, with a sleeping proxy and no app behind it, until
 * a start replaces that proxy, or a Stop or the session's Close closes it; a
 * page load someone makes there wakes it (sleepingPreviewWake below). Falling
 * asleep records the hash of its access token (`accessTokenHash`), never the
 * token, so after a server restart the sleeping proxy given it
 * (`formerTokenHash`) admits the browsers that held that token, until a Stop.
 * A proxy started with `onActivity` calls it when someone looks at the Preview
 * (launchPreviewActivity below), at most once a minute. Each proxy sets the host's headers for its session
 * (previewLaunchHost.js), read as it starts, on every request it forwards once the request passed its access.
 * @param {object} options
 * @param {RuntimeEnv} options.env the configured Preview env
 * @param {number} [options.socketIdleTimeoutMs]
 * @param {number} [options.targetRestartWaitMs] how long a repeatable request waits for an app that went away
 * @param {() => number} [options.nowMs] the clock that spaces each proxy's activity calls
 * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} [options.logger] where a sleeping Preview's failed
 *   wake is logged
 * @param {import("./previewLaunchHost.js").PreviewLaunchHost} [options.previewLaunchHost] the host whose headers each
 *   proxy sets on what it forwards
 */
function createLaunchPreviewProxyRegistry({
  env,
  logger = silentLogger,
  previewLaunchHost = NO_PREVIEW_LAUNCH_HOST,
  socketIdleTimeoutMs = undefined,
  targetRestartWaitMs = DEFAULT_PREVIEW_TARGET_RESTART_WAIT_MS,
  nowMs = Date.now
}) {
  const proxies = new Map();
  const pendingStarts = new Map();
  const sessionAccess = new Map();
  let publicSocketPreparation = null;
  const normalizedSocketIdleTimeoutMs = normalizePreviewProxySocketIdleTimeoutMs(socketIdleTimeoutMs, env);

  /** The key's access, made on first use, admitting also `formerTokenHash`'s token, made now or already there. */
  function previewAccess(key, scope, { formerTokenHash = "" } = {}) {
    const existing = sessionAccess.get(key);
    if (existing) {
      existing.access.admitFormerTokenHash(formerTokenHash);
      return existing.access;
    }
    const access = createPreviewAccess({
      projectScope: scope.projectScope,
      publicOrigin: scope.publicOrigin,
      sessionId: scope.sessionId
    }, { formerTokenHash });
    sessionAccess.set(key, {
      access,
      projectScope: scope.projectScope,
      sessionId: scope.sessionId
    });
    return access;
  }

  /** The first proxy on a public socket first prunes the sockets an earlier server left. */
  async function preparePublicSockets() {
    if (!publicSocketPreparation) {
      publicSocketPreparation = pruneStalePreviewSockets({
        env
      }).catch((error) => {
        publicSocketPreparation = null;
        throw error;
      });
    }
    await publicSocketPreparation;
  }

  async function ensure(input = {}, connectHref = "") {
    const publicOrigin = normalizePreviewPublicOrigin(input.previewPublicOrigin);
    if (publicOrigin) {
      await preparePublicSockets();
    }
    const scope = previewProxyScope(input, {
      publicOrigin,
      targetHref: connectHref
    });
    const targetUrl = normalizePreviewTargetHref(scope.targetHref);
    const connectUrl = normalizePreviewTargetHref(connectHref || targetUrl.toString());
    const key = previewProxyKey(scope);
    const existing = proxies.get(key);
    const previewAuth = normalizePreviewAuth(input.previewAuth, {
      targetHref: targetUrl.toString()
    });
    const identity = previewProxyIdentity({
      connectHref: connectUrl.toString(),
      previewAuth,
      publicOrigin,
      targetHref: previewDiagnosticUrl(targetUrl),
      terminalSessionId: scope.terminalSessionId
    });
    previewProxyDebugLog("server.launchPreviewProxy.ensure", {
      existingProxy: Boolean(existing),
      pendingStart: pendingStarts.has(key),
      existingConnectHref: previewDiagnosticUrl(existing?.connectHref),
      existingTargetHref: previewDiagnosticUrl(existing?.targetHref),
      connectHref: previewDiagnosticUrl(connectUrl),
      key,
      projectScope: String(scope.projectScope || ""),
      publicOrigin,
      sessionId: String(scope.sessionId || ""),
      targetHref: previewDiagnosticUrl(targetUrl),
      terminalSessionId: String(scope.terminalSessionId || "")
    });
    const existingIdentityMatches = Boolean(
      existing && previewProxyMatchesIdentity(existing, identity)
    );
    if (
      existingIdentityMatches &&
      existing.isPublished()
    ) {
      previewProxyDebugLog("server.launchPreviewProxy.reuse", {
        key,
        projectScope: String(scope.projectScope || ""),
        proxyOrigin: String(existing.origin || ""),
        sessionId: String(scope.sessionId || ""),
        connectHref: previewDiagnosticUrl(connectUrl),
        targetHref: previewDiagnosticUrl(targetUrl),
        terminalSessionId: String(scope.terminalSessionId || "")
      });
      existing.allowEditorOrigin(input.editorOrigin);
      existing.useLocatorSource(input.locatorSource);
      return proxyDescriptor(existing, targetUrl);
    }
    const pending = pendingStarts.get(key);
    if (pending) {
      if (previewProxyIdentityMatches(pending.identity, identity)) {
        previewProxyDebugLog("server.launchPreviewProxy.awaitPending", {
          key,
          projectScope: String(scope.projectScope || ""),
          publicOrigin,
          sessionId: String(scope.sessionId || ""),
          targetHref: previewDiagnosticUrl(targetUrl),
          terminalSessionId: String(scope.terminalSessionId || "")
        });
        const proxy = await pending.promise;
        proxy.allowEditorOrigin(input.editorOrigin);
        proxy.useLocatorSource(input.locatorSource);
        return proxyDescriptor(proxy, targetUrl);
      }
      previewProxyDebugLog("server.launchPreviewProxy.awaitPendingReplacement", {
        key,
        projectScope: String(scope.projectScope || ""),
        publicOrigin,
        sessionId: String(scope.sessionId || ""),
        targetHref: previewDiagnosticUrl(targetUrl),
        terminalSessionId: String(scope.terminalSessionId || "")
      });
      await pending.promise.catch(() => null);
      return ensure(input, connectHref);
    }
    if (existing) {
      previewProxyDebugLog("server.launchPreviewProxy.replace", {
        key,
        projectScope: String(scope.projectScope || ""),
        proxyOrigin: String(existing.origin || ""),
        publicOrigin,
        reason: existingIdentityMatches
          ? "proxy_listener_unpublished"
          : "proxy_identity_changed",
        sessionId: String(scope.sessionId || ""),
        terminalSessionId: String(scope.terminalSessionId || "")
      });
    }

    const pendingEntry = {
      closeRequested: false,
      identity,
      promise: null,
      scope: {
        ...scope,
        targetHref: targetUrl.toString()
      }
    };
    const access = previewAccess(key, scope);
    pendingStarts.set(key, pendingEntry);
    if (existing) {
      proxies.delete(key);
    }
    pendingEntry.promise = (async () => {
      if (existing) {
        await existing.close();
      }
      const hostHeaders = hostRequestHeaders(await previewLaunchHost.requestHeaders({
        projectSlug: projectSlugOfScope(scope.projectScope),
        sessionId: scope.sessionId
      }));
      const proxy = await startLaunchPreviewProxy({
        connectUrl,
        targetUrl
      }, {
        ...scope,
        targetHref: targetUrl.toString()
      }, {
        access,
        env,
        executePreviewIdentityCommand: input.executePreviewIdentityCommand,
        hostHeaders,
        nowMs,
        onActivity: input.onActivity,
        previewAuth,
        publicOrigin,
        recordFrameLoad: input.recordFrameLoad,
        socketIdleTimeoutMs: normalizedSocketIdleTimeoutMs,
        targetRestartWaitMs
      });
      if (pendingEntry.closeRequested) {
        await proxy.close();
        throw new Error("Launch preview proxy was closed while starting.");
      }
      return proxy;
    })();
    try {
      const proxy = await pendingEntry.promise;
      proxy.allowEditorOrigin(input.editorOrigin);
      proxy.useLocatorSource(input.locatorSource);
      proxies.set(key, proxy);
      previewProxyDebugLog("server.launchPreviewProxy.created", {
        key,
        projectScope: String(scope.projectScope || ""),
        proxyOrigin: String(proxy.origin || ""),
        publicOrigin,
        sessionId: String(scope.sessionId || ""),
        targetHref: previewDiagnosticUrl(targetUrl),
        terminalSessionId: String(scope.terminalSessionId || "")
      });
      return proxyDescriptor(proxy, targetUrl);
    } finally {
      if (pendingStarts.get(key) === pendingEntry) {
        pendingStarts.delete(key);
      }
    }
  }

  /**
   * Pending starts are marked so their starter closes the proxy it opens.
   */
  async function closeMatching(matches, debugEvent, debugDetails = {}) {
    const closeEntries = [...proxies.entries()].filter(([, proxy]) => matches(proxy.scope));
    const pendingCloseEntries = [...pendingStarts.entries()].filter(([, pending]) => matches(pending.scope));
    if (closeEntries.length > 0 || pendingCloseEntries.length > 0) {
      previewProxyDebugLog(debugEvent, {
        count: closeEntries.length,
        pendingCount: pendingCloseEntries.length,
        ...debugDetails,
        targets: closeEntries.map(([, proxy]) => ({
          connectHref: previewDiagnosticUrl(proxy.connectHref),
          projectScope: String(proxy.scope?.projectScope || ""),
          proxyOrigin: String(proxy.origin || ""),
          sessionId: String(proxy.scope?.sessionId || ""),
          targetHref: previewDiagnosticUrl(proxy.targetHref),
          terminalSessionId: String(proxy.scope?.terminalSessionId || "")
        }))
      });
    }
    for (const [, pending] of pendingCloseEntries) {
      pending.closeRequested = true;
    }
    await Promise.all([
      ...closeEntries.map(async ([key, proxy]) => {
        proxies.delete(key);
        await proxy.close();
      }),
      ...pendingCloseEntries.map(async ([key, pending]) => {
        try {
          const proxy = await pending.promise;
          proxies.delete(key);
          await proxy.close();
        } catch {
          // The starter closes and rejects when closeRequested is set.
        } finally {
          if (pendingStarts.get(key) === pending) {
            pendingStarts.delete(key);
          }
        }
      })
    ]);
  }

  /** Whether a proxy's scope is one `close` and `stop` with this scope end: the session's, or its terminal's. */
  function closedWith(scope) {
    return (candidate) => (
      candidate.projectScope === scope.projectScope &&
      candidate.sessionId === scope.sessionId &&
      (!scope.terminalSessionId || candidate.terminalSessionId === scope.terminalSessionId)
    );
  }

  async function close(input = {}) {
    const scope = previewProxyScope(input);
    await closeMatching(closedWith(scope), "server.launchPreviewProxy.close", {
      projectScope: String(scope.projectScope || ""),
      sessionId: String(scope.sessionId || ""),
      terminalSessionId: String(scope.terminalSessionId || "")
    });
  }

  /**
   * The Preview stopped (Stop, its terminal closed): its proxies close and the
   * app cookies and window tickets it held go. Its token stays, so a Preview
   * page left open comes back when it starts again, signed out.
   */
  async function stop(input = {}) {
    const scope = previewProxyScope(input);
    const stopping = closedWith(scope);
    // One terminal's stop is the Preview's only when that terminal runs it.
    const stoppedKeys = new Set([...proxies, ...pendingStarts]
      .filter(([, entry]) => stopping(entry.scope))
      .map(([key]) => key));
    for (const [key, entry] of sessionAccess) {
      if (
        entry.projectScope === scope.projectScope &&
        entry.sessionId === scope.sessionId &&
        (!scope.terminalSessionId || stoppedKeys.has(key))
      ) {
        entry.access.forgetHeld();
      }
    }
    await close(input);
  }

  /**
   * The hash of the access token the session's Preview at `previewPublicOrigin`
   * is given (launchPreviewAccess.js), which a Preview falling asleep records,
   * never the token, so that after a server restart its sleeping proxy still
   * admits it (`sleep`'s `formerTokenHash`). A Preview served on this
   * computer's own port has no address a restart keeps: "".
   * @param {{ sessionId: string, previewPublicOrigin?: string, projectScope?: string }} input
   */
  function accessTokenHash(input = {}) {
    const publicOrigin = normalizePreviewPublicOrigin(input.previewPublicOrigin);
    if (!publicOrigin) {
      return "";
    }
    const scope = previewProxyScope({ ...input, targetHref: "", terminalSessionId: "" }, { publicOrigin });
    return previewAccess(previewProxyKey(scope), scope).tokenHash;
  }

  /**
   * Idle cleanup put the session's Preview to sleep: its proxies close, and a
   * sleeping one (startSleepingLaunchPreviewProxy) listens at the public
   * origin with the session's access, so the Preview's address keeps
   * answering, and knows the editors the Preview was shown in, to link from a
   * refused page load. After a server restart nothing runs and the access is
   * new; `formerTokenHash`, the hash the Preview recorded as it fell asleep
   * (accessTokenHash), lets it still admit the browsers that held its old
   * token. A Preview served on this computer's own port has no address to
   * keep, and only closes. A start of the same key replaces the sleeping proxy
   * as it replaces any other, waiting for it while it starts. A page load
   * someone makes there calls `wake`, which starts the Preview again; `label`
   * names the Preview on its waking page.
   * @param {{ sessionId: string, previewPublicOrigin?: string, projectScope?: string, label?: string,
   *   formerTokenHash?: string, wake: () => Promise<unknown> }} input
   * @returns {Promise<boolean>} whether a sleeping proxy listens
   */
  async function sleep(input = {}) {
    const publicOrigin = normalizePreviewPublicOrigin(input.previewPublicOrigin);
    const scope = previewProxyScope({ ...input, targetHref: "", terminalSessionId: "" }, { publicOrigin });
    const editorOrigins = [...proxies.values()]
      .filter((proxy) => proxy.scope.projectScope === scope.projectScope && proxy.scope.sessionId === scope.sessionId)
      .flatMap((proxy) => proxy.editorOrigins());
    await close({
      projectScope: scope.projectScope,
      sessionId: scope.sessionId
    });
    if (!publicOrigin) {
      return false;
    }
    await preparePublicSockets();
    const key = previewProxyKey(scope);
    const pendingEntry = {
      closeRequested: false,
      identity: previewProxyIdentity({ publicOrigin }),
      promise: null,
      scope
    };
    const access = previewAccess(key, scope, { formerTokenHash: input.formerTokenHash });
    pendingStarts.set(key, pendingEntry);
    pendingEntry.promise = (async () => {
      const proxy = await startSleepingLaunchPreviewProxy(scope, {
        access,
        editorOrigins,
        env,
        label: String(input.label || ""),
        logger,
        publicOrigin,
        socketIdleTimeoutMs: normalizedSocketIdleTimeoutMs,
        wake: input.wake
      });
      if (pendingEntry.closeRequested) {
        await proxy.close();
        throw new Error("Launch preview proxy was closed while starting.");
      }
      return proxy;
    })();
    try {
      proxies.set(key, await pendingEntry.promise);
      return true;
    } finally {
      if (pendingStarts.get(key) === pendingEntry) {
        pendingStarts.delete(key);
      }
    }
  }

  /**
   * The session ended: its proxies close and its access is retired, so a
   * Preview it is given later gets new tokens. Access goes first, so a proxy
   * starting meanwhile is either closed here or uses new tokens.
   * `keepSleeping`: a session whose Preview sleeps keeps its sleeping proxy and
   * access, as idle cleanup and a read that finds its project closed leave it.
   * @param {{ sessionId: string, projectScope?: string, keepSleeping?: boolean }} input
   */
  async function retire(input = {}) {
    const { projectScope, sessionId } = previewProxyScope(input);
    if (input.keepSleeping === true && [...proxies.values()].some((proxy) => (
      proxy.sleeping === true && proxy.scope.projectScope === projectScope && proxy.scope.sessionId === sessionId
    ))) {
      return;
    }
    for (const [key, entry] of sessionAccess) {
      if (entry.projectScope === projectScope && entry.sessionId === sessionId) {
        sessionAccess.delete(key);
      }
    }
    await close({
      projectScope,
      sessionId
    });
  }

  async function closeAll() {
    sessionAccess.clear();
    await closeMatching(() => true, "server.launchPreviewProxy.closeAll");
  }

  return Object.freeze({
    accessTokenHash,
    close,
    closeAll,
    ensure,
    retire,
    sleep,
    stop
  });
}

function previewProxyScope(input = {}, options = {}) {
  const {
    publicOrigin = "",
    targetHref = ""
  } = options;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return {
      publicOrigin: String(publicOrigin || input.previewPublicOrigin || "").trim(),
      sessionId: String(input.sessionId || "").trim(),
      targetHref: String(input.targetHref || targetHref || "").trim(),
      terminalSessionId: String(input.terminalSessionId || "").trim(),
      projectScope: String(input.projectScope || currentProjectScopeKey()).trim() || "global"
    };
  }
  return {
    publicOrigin: String(publicOrigin || "").trim(),
    sessionId: String(input || "").trim(),
    targetHref: String(targetHref || "").trim(),
    terminalSessionId: "",
    projectScope: currentProjectScopeKey()
  };
}

/** The project slug of a proxy's project scope (projectRequestContext's currentProjectScopeKey), or "". */
function projectSlugOfScope(projectScope = "") {
  const scope = String(projectScope || "");
  return scope.startsWith("project:") ? scope.slice("project:".length) : "";
}

function previewProxyKey(scope = {}) {
  return [
    scope.projectScope,
    `session:${scope.sessionId}`,
    `origin:${scope.publicOrigin || "local"}`
  ].join(":");
}

function previewProxyIdentity({
  connectHref = "",
  previewAuth = null,
  publicOrigin = "",
  targetHref = "",
  terminalSessionId = ""
} = {}) {
  return Object.freeze({
    connectHref: String(connectHref || ""),
    previewAuthFingerprint: previewAuthFingerprint(previewAuth),
    publicOrigin: String(publicOrigin || ""),
    targetHref: String(targetHref || ""),
    terminalSessionId: String(terminalSessionId || "")
  });
}

function previewProxyMatchesIdentity(proxy = {}, identity = {}) {
  return previewProxyIdentityMatches(previewProxyIdentity({
    connectHref: proxy.connectHref,
    previewAuth: proxy.previewAuth,
    publicOrigin: proxy.publicOrigin,
    targetHref: proxy.targetHref,
    terminalSessionId: proxy.scope?.terminalSessionId
  }), identity);
}

function previewProxyIdentityMatches(left = {}, right = {}) {
  return left.connectHref === right.connectHref &&
    left.targetHref === right.targetHref &&
    left.publicOrigin === right.publicOrigin &&
    left.terminalSessionId === right.terminalSessionId &&
    left.previewAuthFingerprint === right.previewAuthFingerprint;
}

async function startLaunchPreviewProxy({
  connectUrl,
  targetUrl
} = {}, scope = {}, options = {}) {
  const {
    access,
    env,
    executePreviewIdentityCommand = null,
    hostHeaders = Object.freeze({}),
    nowMs = Date.now,
    onActivity = null,
    previewAuth = null,
    publicOrigin = "",
    recordFrameLoad = () => {},
    socketIdleTimeoutMs = DEFAULT_PREVIEW_PROXY_SOCKET_IDLE_TIMEOUT_MS,
    targetRestartWaitMs = DEFAULT_PREVIEW_TARGET_RESTART_WAIT_MS
  } = options;
  if (!access) {
    throw new Error("Launch preview proxy requires its access.");
  }
  const frameLoads = createPreviewFrameLoadRecorder(recordFrameLoad);
  const noteActivity = launchPreviewActivity(onActivity, { nowMs, scope });
  const server = createServer();
  const tracker = createPreviewProxyConnectionTracker({
    socketIdleTimeoutMs
  });
  trackPreviewServerSockets(server, {
    tracker
  });
  const tokenScope = {
    ...scope,
    targetHref: targetUrl.toString()
  };
  const connectOrigin = connectUrl.origin;
  const consumeIdentityGrant = previewAuth
    ? createPreviewIdentityGrantConsumer(previewAuth)
    : null;
  let proxyOrigin = "";
  // Whether the app has answered through this proxy, so a refusal now is a restart.
  const targetState = { answered: false };
  // Editors that were handed this Preview, the most recently handed last; only they may talk to its bridge.
  const editorOrigins = new Set();
  // The project's Preview locator, inlined into each page's bridge.
  let locatorSource = "";
  const reportWidenedCookieDomain = createWidenedCookieDomainWarning({ env, publicOrigin, scope });
  server.on("request", (request, response) => {
    void proxyPreviewRequest(request, response, {
      access,
      connectOrigin,
      consumeIdentityGrant,
      editorOrigin: preferredEditorOrigin(editorOrigins),
      editorOrigins: [...editorOrigins],
      executePreviewIdentityCommand,
      frameLoads,
      hostHeaders,
      locatorSource,
      noteActivity,
      previewAuth,
      proxyOrigin: requestPreviewOrigin(request, proxyOrigin),
      reportWidenedCookieDomain,
      targetRestartWaitMs,
      targetState,
      tracker,
      tokenScope,
      targetHost: targetUrl.host,
      targetOrigin: targetUrl.origin
    });
  });
  // An upgrade is never activity: a dev server's live-reload socket stays open while nobody looks.
  server.on("upgrade", (request, socket, head) => {
    proxyPreviewUpgrade(request, socket, head, {
      access,
      connectOrigin,
      hostHeaders,
      proxyOrigin: requestPreviewOrigin(request, proxyOrigin),
      reportWidenedCookieDomain,
      tracker,
      targetHost: targetUrl.host,
      targetOrigin: targetUrl.origin
    });
  });

  const listen = publicOrigin
    ? await listenOnPreviewSocket(server, {
      env,
      publicOrigin
    })
    : await listenOnPreviewPort(server, {
      env
    });

  server.unref();
  proxyOrigin = listen.origin;
  previewProxyDebugLog("server.launchPreviewProxy.started", {
    connectHref: previewDiagnosticUrl(connectUrl),
    listenKind: listen.kind,
    port: listen.port,
    projectScope: String(scope.projectScope || ""),
    proxyOrigin,
    sessionId: String(scope.sessionId || ""),
    socketPath: listen.socketPath || "",
    targetHref: previewDiagnosticUrl(targetUrl),
    terminalSessionId: String(scope.terminalSessionId || "")
  });
  function allowEditorOrigin(value = "") {
    const origin = normalizePreviewEditorOrigin(value);
    if (origin) {
      editorOrigins.delete(origin);
      editorOrigins.add(origin);
    }
  }

  function useLocatorSource(value = "") {
    locatorSource = typeof value === "string" ? value : "";
  }

  function close() {
    return closePreviewServer({
      listen,
      server,
      tracker
    });
  }

  return Object.freeze({
    access,
    allowEditorOrigin,
    editorOrigins: () => [...editorOrigins],
    useLocatorSource,
    close,
    isPublished: () => previewListenerPublished(server, listen),
    origin: proxyOrigin,
    connectHref: connectUrl.toString(),
    publicOrigin,
    previewAuth,
    scope: Object.freeze({
      sessionId: String(scope.sessionId || "").trim(),
      terminalSessionId: String(scope.terminalSessionId || "").trim(),
      projectScope: String(scope.projectScope || "").trim(),
      publicOrigin: String(scope.publicOrigin || "").trim()
    }),
    targetHref: targetUrl.toString()
  });
}

/**
 * Whether a proxy's server still listens, on the same socket file when it listens on one.
 * @param {import("node:http").Server} server
 * @param {{ socketPath?: string, socketDevice?: number, socketInode?: number }} listen
 */
function previewListenerPublished(server, listen) {
  if (!server.listening) {
    return false;
  }
  if (!listen.socketPath) {
    return true;
  }
  try {
    const socket = lstatSync(listen.socketPath);
    return socket.isSocket() &&
      socket.dev === listen.socketDevice &&
      socket.ino === listen.socketInode;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(String(error?.code || ""))) {
      return false;
    }
    throw error;
  }
}

/**
 * A sleeping Preview's proxy: no app behind it, listening on its public
 * origin's socket with the Preview's access, so the address answers
 * (answerSleepingPreviewRequest) while the Preview sleeps, and a page load
 * wakes it. It has no target, so it matches no start's identity, and a start
 * replaces it, the wake's own start once its app is ready. `editorOrigins`,
 * the editors the Preview was shown in, the most recent last, give a refused
 * page load its link (preferredEditorOrigin).
 * @param {{ projectScope: string, publicOrigin: string, sessionId: string }} scope
 * @param {{ access: object, editorOrigins?: string[], env: RuntimeEnv, label: string,
 *   logger: import("@jskit-ai/kernel/server/types").RuntimeLogger, publicOrigin: string, socketIdleTimeoutMs: number,
 *   wake: () => Promise<unknown> }} options
 */
async function startSleepingLaunchPreviewProxy(scope, {
  access, editorOrigins = [], env, label, logger, publicOrigin, socketIdleTimeoutMs, wake
}) {
  const server = createServer();
  const tracker = createPreviewProxyConnectionTracker({
    socketIdleTimeoutMs
  });
  trackPreviewServerSockets(server, {
    tracker
  });
  const waking = sleepingPreviewWake(wake, { logger, scope });
  let proxyOrigin = "";
  server.on("request", (request, response) => answerSleepingPreviewRequest(request, response, {
    access,
    editorOrigin: preferredEditorOrigin(editorOrigins),
    label,
    proxyOrigin: requestPreviewOrigin(request, proxyOrigin),
    waking
  }));
  server.on("upgrade", (request, socket) => rejectSleepingPreviewUpgrade(request, socket, {
    access,
    proxyOrigin: requestPreviewOrigin(request, proxyOrigin)
  }));
  const listen = await listenOnPreviewSocket(server, {
    env,
    publicOrigin
  });
  proxyOrigin = listen.origin;
  server.unref();
  previewProxyDebugLog("server.launchPreviewProxy.sleeping", {
    projectScope: String(scope.projectScope || ""),
    proxyOrigin: listen.origin,
    sessionId: String(scope.sessionId || ""),
    socketPath: listen.socketPath
  });
  return Object.freeze({
    access,
    allowEditorOrigin: () => {},
    editorOrigins: () => [...editorOrigins],
    useLocatorSource: () => {},
    close: () => closePreviewServer({
      listen,
      server,
      tracker
    }),
    isPublished: () => previewListenerPublished(server, listen),
    origin: listen.origin,
    connectHref: "",
    publicOrigin,
    previewAuth: null,
    scope: Object.freeze({
      sessionId: String(scope.sessionId || "").trim(),
      terminalSessionId: "",
      projectScope: String(scope.projectScope || "").trim(),
      publicOrigin
    }),
    sleeping: true,
    targetHref: ""
  });
}

/**
 * The editor a sleeping Preview's refused page load links: the one it was shown in last, other than one on this
 * computer's loopback address when another is known, since a browser elsewhere cannot reach that one.
 * @param {string[]} editorOrigins the editors the Preview was shown in, the most recent last
 */
function preferredEditorOrigin(editorOrigins) {
  const latestFirst = [...editorOrigins].reverse();
  return latestFirst.find((origin) => !isLoopbackAddress(new URL(origin).hostname)) || latestFirst[0] || "";
}

/**
 * The wake of one sleeping Preview, made as it falls asleep: `wake` runs one
 * at a time, however many page loads ask meanwhile, and each asks "waking". A
 * wake that fails (throws, or answers `ok: false`) is logged, and the next page
 * load, or check of the waking page (`check`), is told "failed" once, without
 * waking; the load after tries again. A check reads how the wake stands, and
 * wakes only a Preview no wake was tried for since it fell asleep: a waiting
 * page loaded before a server restart, or one another host served, only
 * checks, and would otherwise wait forever. Once a wake ended, checks never
 * start another, so a page left open on a Preview whose app went down before
 * it was ready does not start it again and again.
 * @param {() => Promise<unknown>} wake
 * @param {{ logger: import("@jskit-ai/kernel/server/types").RuntimeLogger,
 *   scope: { projectScope?: string, sessionId?: string } }} options
 * @returns {{ wake: () => "waking" | "failed", check: () => "waking" | "failed" }}
 */
function sleepingPreviewWake(wake, { logger, scope }) {
  let running = null;
  let failed = false;
  let attempted = false;
  function reportFailure() {
    if (running || !failed) {
      return "waking";
    }
    failed = false;
    return "failed";
  }
  function startWake() {
    if (running || failed) {
      return reportFailure();
    }
    attempted = true;
    running = Promise.resolve().then(wake).then((result) => {
      if (result?.ok === false) {
        throw Object.assign(new Error(String(result.error || "The Preview could not start.")), { code: result.code });
      }
    }).catch((error) => {
      failed = true;
      logOperationalEvent(logger, "error", {
        component: "vibe64.preview_sleep",
        error: vibe64SessionDebugError(error),
        event: "vibe64.preview_sleep.wake_failed",
        projectScope: String(scope.projectScope || ""),
        sessionId: String(scope.sessionId || "")
      }, "A sleeping Preview someone opened could not wake.");
    }).finally(() => {
      running = null;
    });
    return "waking";
  }
  return Object.freeze({
    check: () => (attempted ? reportFailure() : startWake()),
    wake: startWake
  });
}

/**
 * What a proxy calls when someone looks at its Preview (a page load, or a
 * visible page's presence beacon; launchPreviewForwarding.js decides which):
 * `onActivity`, at most once each PREVIEW_PRESENCE_INTERVAL_MS, timed by the
 * time of the last call it made. A failed call is logged, never the request's.
 * @param {(() => unknown) | null} onActivity
 * @param {{ nowMs: () => number, scope: { projectScope?: string, sessionId?: string } }} options
 * @returns {() => void}
 */
function launchPreviewActivity(onActivity, { nowMs, scope }) {
  if (typeof onActivity !== "function") {
    return () => {};
  }
  let notedAtMs = -Infinity;
  return () => {
    const now = nowMs();
    if (now - notedAtMs < PREVIEW_PRESENCE_INTERVAL_MS) {
      return;
    }
    notedAtMs = now;
    void Promise.resolve().then(onActivity).catch((error) => {
      vibe64SessionDebugLog("server.launchPreviewProxy.activityError", {
        error: vibe64SessionDebugError(error),
        projectScope: String(scope.projectScope || ""),
        sessionId: String(scope.sessionId || "")
      }, { level: "warn" });
    });
  };
}

// How many cookie and domain pairs one Preview warns about: each warns once, and an app that keeps inventing new
// ones cannot fill the log or this process's memory.
const WIDENED_COOKIE_DOMAIN_WARNINGS_MAX = 64;

/**
 * The warning a Preview logs when it takes a cookie's Domain off (previewSetCookies), naming the workspace and
 * project whose app tried to share a cookie beyond its Preview: once for each cookie and domain.
 * @param {{ env: RuntimeEnv, publicOrigin?: string, scope?: { projectScope?: string, sessionId?: string } }} options
 */
function createWidenedCookieDomainWarning({ env, publicOrigin = "", scope = {} }) {
  const warned = new Set();
  // A public Preview's host names its workspace (<preview>.<workspace>.<domain>); a Preview on this computer has none.
  const workspace = /^v64preview-[a-z0-9]{12}\.([a-z0-9-]+)\./u.exec(previewOriginHost(publicOrigin))?.[1] ||
    String(env.VIBE64_WORKSPACE || "").trim() ||
    "local";
  const project = String(scope.projectScope || "").replace(/^project:/u, "") || "unknown";
  return ({ cookie = "", domain = "", host = "" } = {}) => {
    const key = `${cookie}\n${domain}`;
    if (warned.has(key) || warned.size >= WIDENED_COOKIE_DOMAIN_WARNINGS_MAX) {
      return;
    }
    warned.add(key);
    console.warn(
      `Vibe64 Preview took Domain=${domain} off cookie ${cookie} of project ${project} in workspace ${workspace}: ` +
        `it would have reached every host below ${domain}, so it stays on ${host}.`,
      {
        event: "vibe64.preview.cookie_domain_removed",
        cookie,
        domain,
        host,
        project,
        sessionId: String(scope.sessionId || ""),
        workspace
      }
    );
  };
}

function normalizePreviewAuth(value = {}, options = {}) {
  const {
    targetHref = ""
  } = options;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const kind = normalizePreviewAuthKind(value.kind);
  if (!kind) {
    return null;
  }
  return {
    identityTypes: Array.isArray(value.identityTypes)
      ? value.identityTypes.map((entry) => String(entry || "").trim()).filter(Boolean)
      : [],
    kind,
    projectScope: String(value.projectScope || ""),
    secret: String(value.secret || ""),
    sessionSourceRoot: String(value.sessionSourceRoot || ""),
    sessionId: String(value.sessionId || ""),
    sessionRoot: String(value.sessionRoot || ""),
    targetHref: String(value.targetHref || targetHref || ""),
    terminalSessionId: String(value.terminalSessionId || "")
  };
}

function previewAuthFingerprint(value = null) {
  if (!value) {
    return "";
  }
  return JSON.stringify([
    value.kind,
    value.identityTypes,
    value.projectScope,
    value.secret
      ? crypto.createHash("sha256").update(String(value.secret)).digest("hex")
      : "",
    value.sessionSourceRoot,
    value.sessionId,
    value.sessionRoot,
    value.targetHref,
    value.terminalSessionId
  ]);
}

function proxyDescriptor(proxy, targetUrl) {
  const href = new URL(proxy.origin);
  href.pathname = targetUrl.pathname;
  href.search = appendPreviewTokenQueryParam(targetUrl.search, proxy.access.token);
  href.hash = targetUrl.hash;
  return {
    available: true,
    disabledReason: "",
    href: href.toString(),
    kind: "url",
    label: "Preview",
    targetHref: targetUrl.toString()
  };
}

export {
  connectPreviewSocket,
  createLaunchPreviewProxyRegistry,
  normalizePreviewEditorOrigin,
  previewPublicSocketPath
};
