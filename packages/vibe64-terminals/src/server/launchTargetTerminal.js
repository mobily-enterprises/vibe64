import { chmodSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import path from "node:path";

import {
  shellQuote,
  stableHash
} from "@local/vibe64-execution/server";
import { vibe64Host } from "@local/vibe64-execution/server/hostProfile";
import { ephemeralPortRange } from "./ephemeralPortRange.js";
import {
  studioUserStartupScript
} from "@local/studio-terminal-core/server/studioToolHome";
import { pathInsideOrEqual } from "@local/vibe64-core/server/core";
import {
  currentProjectScopeKey
} from "@local/vibe64-core/server/projectRequestContext";
import {
  APPLICATION_COMMAND_PREVIEW_AUTH_KIND,
  createPreviewAuthSecret,
  previewIdentityCommandEnvironment,
  previewAuthSecretPath
} from "@local/vibe64-core/server/previewAuth";
import {
  sessionSourcePath
} from "@local/vibe64-core/server/sessionSourcePath";
import {
  terminalNoGithubActorMetadata
} from "@local/studio-terminal-core/server/terminalOwnership";
import {
  USAGE_READINESS_REQUEST_ID,
  USAGE_RECORDING_ENVIRONMENT,
  USAGE_RECORDING_REQUEST_HEADER
} from "@local/vibe64-usage-recording/shared/contract";
import { executionEnvRecord } from "./executionEnvRecord.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

const DEFAULT_WEB_LAUNCH_TARGET_PORT = 4100;
const WEB_LAUNCH_READINESS_TIMEOUT_SECONDS = 300;
const LAUNCH_READY_MARKER_PREFIX = "VIBE64_LAUNCH_READY_V1";
const PREVIEW_AUTH_SECRET_HASH_PLACEHOLDER = "0".repeat(64);
// readable-check: allow no-process-state - per-process: the ports this process holds for its own Preview Run commands between checking and binding them
const reservedWebLaunchTargetPorts = new Set();

function normalizePort(value, fallback = DEFAULT_WEB_LAUNCH_TARGET_PORT) {
  const port = Number.parseInt(String(value || ""), 10);
  return Number.isInteger(port) && port >= 1024 && port <= 65535
    ? port
    : fallback;
}

function canListenOnPort(port) {
  return new Promise((resolve) => {
    const server = createNetServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, "127.0.0.1");
  });
}

/**
 * Free localhost ports at or after preferredPort for a Preview's Run command, held in this process until released:
 * `count` consecutive ones (a test target serving several app servers listens on port+i), released together. A port
 * is checked here and bound later by the Run command, in its own process, so it is never one in the host's ephemeral
 * range: there any outgoing connection may take it as its own port in between, and the Preview then cannot listen
 * (EADDRINUSE). Nor is it one the host's own services claim (the host profile's claimedPorts), which may be free when
 * checked and bound later by their owner. A preferred port in either is passed over like a taken one.
 * @returns {Promise<{ port: number, ports: number[], release: () => void }>} port: the first of ports
 */
async function reserveAvailableWebLaunchTargetPort(preferredPort = DEFAULT_WEB_LAUNCH_TARGET_PORT, host = {}, count = 1) {
  const startPort = normalizePort(preferredPort);
  const ephemeral = await ephemeralPortRange(host);
  const passedOver = [ephemeral, ...vibe64Host().claimedPorts];
  // The last port of the block a port at `port` would start that cannot be offered, or -1 when every one can.
  async function blocked(port) {
    for (let candidate = port; candidate < port + count; candidate += 1) {
      const range = passedOver.find(({ first, last }) => candidate >= first && candidate <= last);
      if (range) return range.last;
      if (reservedWebLaunchTargetPorts.has(candidate) || !await canListenOnPort(candidate)) return candidate;
    }
    return -1;
  }
  for (let port = startPort; port + count - 1 <= 65535; port += 1) {
    const last = await blocked(port);
    if (last >= 0) {
      port = last;
      continue;
    }
    const ports = Array.from({ length: count }, (_unused, index) => port + index);
    // Another reservation may have taken one while this one listened.
    if (ports.some((candidate) => reservedWebLaunchTargetPorts.has(candidate))) {
      continue;
    }
    let released = false;
    for (const candidate of ports) reservedWebLaunchTargetPorts.add(candidate);
    return {
      port,
      ports,
      release() {
        if (released) {
          return;
        }
        released = true;
        for (const candidate of ports) reservedWebLaunchTargetPorts.delete(candidate);
      }
    };
  }
  throw new AppError(409, "The Preview could not find a free local port to run on. Stop another running Preview or app, then run it again.", {
    code: "vibe64_preview_port_unavailable",
    details: {
      count,
      ephemeralRange: `${ephemeral.first}-${ephemeral.last}`,
      startPort
    }
  });
}

function normalizeUrlPath(value = "/") {
  const normalized = toText(value) || "/";
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

function normalizeLaunchRuntimes(values = []) {
  const normalized = [];
  for (const value of Array.isArray(values) ? values : []) {
    const runtime = toText(value);
    if (runtime && !normalized.includes(runtime)) {
      normalized.push(runtime);
    }
  }
  return normalized;
}

function normalizeLaunchCommands({
  command = "",
  commands = []
} = {}) {
  const entries = Array.isArray(commands) && commands.length > 0
    ? commands
    : [
        {
          command,
          networkEnv: true
        }
      ];

  return entries
    .map((entry) => {
      const normalizedCommand = toText(typeof entry === "string" ? entry : entry?.command);
      if (!normalizedCommand) {
        return null;
      }
      return {
        command: normalizedCommand,
        commandPreview: toText(entry?.commandPreview || normalizedCommand),
        label: toText(entry?.label),
        networkEnv: entry?.networkEnv !== false,
        // A line the launch prints for Vibe64 alone (the Prepare steps' end), with no step heading.
        ...(entry?.quiet === true ? { quiet: true } : {})
      };
    })
    .filter(Boolean);
}

function launchReadinessMarker({
  launchTargetId = "",
  port = "",
  sessionId = ""
} = {}) {
  const markerId = stableHash([
    launchTargetId,
    port,
    sessionId
  ].join(":"));
  return `[[${LAUNCH_READY_MARKER_PREFIX}:${markerId}]]`;
}

// `moreHrefs`: the same check on a test target's other app servers, every one of which must answer before the launch
// is ready. A launch that reports its progress, by touching the file VIBE64_LAUNCH_PROGRESS_FILE names (the wrapper
// makes one for each launch), keeps the check waiting: its time limit counts from the latest report, or from its start.
function httpReadinessProbeCommand({
  expectedStatus = 200,
  href = "",
  marker = "",
  method = "GET",
  moreHrefs = [],
  timeoutSeconds = WEB_LAUNCH_READINESS_TIMEOUT_SECONDS
} = {}) {
  const script = [
    "const marker = process.argv[2];",
    "const timeoutMs = Number(process.argv[3]) * 1000;",
    "const method = process.argv[4];",
    "const expectedStatus = Number(process.argv[5]);",
    "const waiting = new Set([process.argv[1], ...process.argv.slice(6)]);",
    "const deadline = Date.now() + timeoutMs;",
    "const statusFile = process.env.VIBE64_READINESS_STATUS_FILE || '';",
    "const progressFile = process.env.VIBE64_LAUNCH_PROGRESS_FILE || '';",
    "function reportedAt() {",
    "  try { return require('node:fs').statSync(progressFile).mtimeMs; } catch { return 0; }",
    "}",
    "const launchPid = Number(process.env.VIBE64_READINESS_LAUNCH_PID || 0);",
    // A recorded launch shows this check as its own row, not as a request.
    `const headers = process.env.${USAGE_RECORDING_ENVIRONMENT.directory} ? { ${JSON.stringify(USAGE_RECORDING_REQUEST_HEADER)}: ${JSON.stringify(USAGE_READINESS_REQUEST_ID)} } : {};`,
    "function finish(status) {",
    "  if (statusFile) {",
    "    require('node:fs').writeFileSync(statusFile, `${status}\\n`, { encoding: 'utf8' });",
    "  }",
    "  if (status !== 0 && Number.isInteger(launchPid) && launchPid > 1) {",
    "    try { process.kill(launchPid, 'SIGTERM'); } catch {}",
    "  }",
    "  process.exit(status);",
    "}",
    "async function retry() {",
    "  if (Date.now() >= Math.max(deadline, (progressFile ? reportedAt() : 0) + timeoutMs)) {",
    "    console.error(`[studio] Launch target did not become ready: ${method} ${[...waiting][0]} did not return ${expectedStatus}.`);",
    "    finish(1);",
    "  }",
    "  await new Promise((resolve) => setTimeout(resolve, 250));",
    "  await probe();",
    "}",
    "async function probe() {",
    "  if (Number.isInteger(launchPid) && launchPid > 1) {",
    "    try { process.kill(launchPid, 0); } catch (error) {",
    "      if (error.code === 'ESRCH') process.exit(1);",
    "      throw error;",
    "    }",
    "  }",
    "  await Promise.all([...waiting].map(async (href) => {",
    "    const controller = new AbortController();",
    "    const timeout = setTimeout(() => controller.abort(), 1000);",
    "    try {",
    "      const response = await fetch(href, {",
    "        method,",
    "        headers,",
    "        redirect: 'manual',",
    "        signal: controller.signal",
    "      });",
    "      if (response.status === expectedStatus) waiting.delete(href);",
    "    } catch {",
    "    } finally {",
    "      clearTimeout(timeout);",
    "    }",
    "  }));",
    "  if (waiting.size === 0) {",
    "    console.log(marker);",
    "    finish(0);",
    "  }",
    "  await retry();",
    "}",
    "probe();"
  ].join("\n");
  return [
    "node",
    "-e",
    shellQuote(script),
    shellQuote(href),
    shellQuote(marker),
    shellQuote(String(timeoutSeconds)),
    shellQuote(String(method)),
    shellQuote(String(expectedStatus)),
    ...moreHrefs.map((moreHref) => shellQuote(moreHref))
  ].join(" ");
}

// A host stops the launch by hanging its terminal up (SIGHUP) and then signalling
// its process group. The wrapper traps the hang-up too, stops the launch and
// waits up to 10 seconds while it finishes its own cleanup (a browser-test
// server dropping its database copies), so the terminal stays up meanwhile and
// the launch's writes still land, then kills what is left.
//
// The launch runs in a login shell, which reads ~/.bash_logout when `exit`
// ends it. Under `set -e` a command failing there (Ubuntu's runs
// clear_console, which fails without a console) would end the shell with its
// own status instead, so the wrapper turns errexit off before each exit
// (vibe64_exit): the launch's status, or the readiness probe's, is the one the
// launch reports.
function commandWithHttpReadiness({
  command = "",
  expectedStatus = 200,
  href = "",
  marker = "",
  method = "GET",
  moreHrefs = [],
  timeoutSeconds = WEB_LAUNCH_READINESS_TIMEOUT_SECONDS
} = {}) {
  return [
    "{",
    "  set -e",
    "  vibe64_exit() {",
    "    set +e",
    "    exit \"$1\"",
    "  }",
    // The launch reports its progress by touching this file (httpReadinessProbeCommand).
    "  VIBE64_LAUNCH_PROGRESS_FILE=\"$(mktemp \"${TMPDIR:-/tmp}/vibe64-launch-progress.XXXXXX\")\"",
    "  export VIBE64_LAUNCH_PROGRESS_FILE",
    `  (${command}) &`,
    "  vibe64_launch_pid=$!",
    "  vibe64_readiness_pid=",
    "  vibe64_readiness_status_file=\"$(mktemp \"${TMPDIR:-/tmp}/vibe64-readiness.XXXXXX\")\"",
    "  cleanup_vibe64_launch() {",
    "    if [ -n \"$vibe64_readiness_pid\" ]; then",
    "      kill \"$vibe64_readiness_pid\" 2>/dev/null || true",
    "    fi",
    "    if kill \"$vibe64_launch_pid\" 2>/dev/null; then",
    "      vibe64_launch_waits=0",
    "      while kill -0 \"$vibe64_launch_pid\" 2>/dev/null && [ \"$vibe64_launch_waits\" -lt 100 ]; do",
    "        sleep 0.1",
    "        vibe64_launch_waits=$((vibe64_launch_waits + 1))",
    "      done",
    "      kill -KILL \"$vibe64_launch_pid\" 2>/dev/null || true",
    "    fi",
    "    rm -f \"$vibe64_readiness_status_file\" \"$VIBE64_LAUNCH_PROGRESS_FILE\"",
    "  }",
    "  trap cleanup_vibe64_launch EXIT HUP INT TERM",
    `  ( exec env VIBE64_READINESS_STATUS_FILE="$vibe64_readiness_status_file" VIBE64_READINESS_LAUNCH_PID="$vibe64_launch_pid" ${httpReadinessProbeCommand({
      expectedStatus,
      href,
      marker,
      method,
      moreHrefs,
      timeoutSeconds
    })} ) &`,
    "  vibe64_readiness_pid=$!",
    "  set +e",
    "  wait \"$vibe64_launch_pid\"",
    "  vibe64_launch_status=$?",
    "  set -e",
    // Kept: the probe recorded nothing and may have ended; it is stopped, and the launch's own status is the one
    // reported.
    "  if [ ! -s \"$vibe64_readiness_status_file\" ]; then",
    "    kill \"$vibe64_readiness_pid\" 2>/dev/null || true",
    "    wait \"$vibe64_readiness_pid\" 2>/dev/null || true",
    "    vibe64_readiness_pid=",
    "    if [ \"$vibe64_launch_status\" -eq 0 ]; then",
    "      echo '[studio] Launch target exited before it became ready.' >&2",
    "      vibe64_exit 1",
    "    fi",
    "    vibe64_exit \"$vibe64_launch_status\"",
    "  fi",
    "  vibe64_readiness_status=",
    "  read -r vibe64_readiness_status <\"$vibe64_readiness_status_file\"",
    "  set +e",
    "  wait \"$vibe64_readiness_pid\"",
    "  set -e",
    "  vibe64_readiness_pid=",
    "  if [ \"$vibe64_readiness_status\" -ne 0 ]; then",
    "    vibe64_exit \"$vibe64_readiness_status\"",
    "  fi",
    "  vibe64_exit \"$vibe64_launch_status\"",
    "}"
  ].join("\n");
}

function addReadinessMarkerToLaunchCommands(commands = [], options = {}) {
  const {
    expectedStatus = 200,
    href = "",
    marker = "",
    method = "GET",
    moreHrefs = [],
    waitForReadiness = true
  } = options;
  if (!waitForReadiness || !marker || !href) {
    return {
      commands,
      readinessMarker: ""
    };
  }
  const serverCommandIndex = commands.findLastIndex((entry) => entry.networkEnv);
  if (serverCommandIndex < 0) {
    return {
      commands,
      readinessMarker: ""
    };
  }
  return {
    commands: commands.map((entry, index) => index === serverCommandIndex
      ? {
          ...entry,
          command: commandWithHttpReadiness({
            command: entry.command,
            expectedStatus,
            href,
            marker,
            method,
            moreHrefs
          })
        }
      : entry),
    readinessMarker: marker
  };
}

function normalizeHttpLaunchReadiness(readiness = null) {
  if (!readiness || typeof readiness !== "object" || Array.isArray(readiness)) {
    return null;
  }
  const kind = toText(readiness.kind);
  const method = toText(readiness.method).toUpperCase();
  const readinessPath = toText(readiness.path);
  const status = Number(readiness.status);
  if (
    kind !== "http" ||
    method !== "GET" ||
    !readinessPath.startsWith("/") ||
    readinessPath.startsWith("//") ||
    /[\\?#]/u.test(readinessPath) ||
    !Number.isInteger(status) ||
    status < 200 ||
    status > 399
  ) {
    return null;
  }
  return {
    kind,
    method,
    path: readinessPath,
    status
  };
}

function launchCommandLines(commands = []) {
  return commands.flatMap((entry) => entry.quiet ? [entry.command] : [
    entry.label ? `printf '\\n[studio] %s\\n' ${shellQuote(entry.label)}` : "",
    entry.networkEnv
      ? `printf '\\n[studio] $ HOST=%s PORT=%s %s\\n\\n' "$HOST" "$PORT" ${shellQuote(entry.commandPreview || entry.command)}`
      : `printf '\\n[studio] $ %s\\n\\n' ${shellQuote(entry.commandPreview || entry.command)}`,
    entry.command
  ].filter(Boolean));
}

function launchActionLines(actions = []) {
  return actions.map((action) => {
    if (action?.kind !== "url" || !toText(action.href)) {
      return "";
    }
    return `printf '\\n[studio] action:%s\\n' ${shellQuote(action.href)}`;
  }).filter(Boolean);
}

function webLaunchTargetStartupScript({
  commands = [],
  launchActions = [],
  port
} = {}) {
  const runCommand = [
    "set -e",
    "export HOST=127.0.0.1",
    `export PORT=${shellQuote(String(port))}`,
    ...launchActionLines(launchActions),
    ...launchCommandLines(commands)
  ].join("\n");

  return studioUserStartupScript(["bash", "-lc", runCommand]);
}

function ensurePreviewAuthRuntimeFilePath(filePath = "") {
  const normalizedPath = toText(filePath);
  if (!normalizedPath) {
    return "";
  }
  const directory = path.dirname(normalizedPath);
  mkdirSync(directory, {
    recursive: true
  });
  chmodSync(directory, 0o700);
  return normalizedPath;
}

function writePreviewAuthSecret(secretPath = "", secret = "") {
  const normalizedPath = ensurePreviewAuthRuntimeFilePath(secretPath);
  if (!normalizedPath) {
    return "";
  }
  writeFileSync(normalizedPath, String(secret || ""), {
    flag: "wx",
    mode: 0o600
  });
  chmodSync(normalizedPath, 0o600);
  return normalizedPath;
}

function launchTargetTerminalArgs({
  port,
  startupCommands = [],
  launchActions = []
} = {}) {
  return [
    "-lc",
    webLaunchTargetStartupScript({
      commands: startupCommands,
      launchActions,
      port
    })
  ];
}

function normalizeOpenTarget({
  href = "",
  kind = "url",
  label = "Open browser"
} = {}) {
  return {
    href: toText(href),
    kind: toText(kind || "url"),
    label: toText(label || "Open")
  };
}

/**
 * @param {object} dependencies
 * @param {object} [dependencies.launchTarget]
 * @param {typeof DEFAULT_WEB_LAUNCH_TARGET_PORT} [dependencies.preferredPort]
 * @param {(request: object) => Promise<object>} dependencies.resolveLaunch
 * @param {object} [dependencies.session]
 * @param {number} [dependencies.workers] the app servers the launch serves, worker i on port+i: readiness waits for
 *   every one, and the metadata's testWorkers lists them when there are several
 */
async function createVibe64WebLaunchTargetTerminalSpec({
  launchTarget = {},
  preferredPort = DEFAULT_WEB_LAUNCH_TARGET_PORT,
  resolveLaunch,
  session = {},
  workers = 1
}) {
  const worktreePath = sessionSourcePath(session);
  if (!worktreePath) {
    return {
      ok: false,
      message: "Create the session clone before running this launch target."
    };
  }

  const resolvedWorktreeRoot = path.resolve(worktreePath);
  const launchTargetName = launchTarget.label || launchTarget.id ? `Launch target "${launchTarget.label || launchTarget.id}"` : "This launch target";
  const portReservation = await reserveAvailableWebLaunchTargetPort(preferredPort, {}, workers);
  const releasePortReservation = portReservation.release;
  try {
    const port = portReservation.port;
    const generatedReadinessMarker = launchReadinessMarker({
      launchTargetId: launchTarget.id,
      port,
      sessionId: session.sessionId || ""
    });
    const launch = await resolveLaunch({
      launchTarget,
      port,
      readinessMarker: generatedReadinessMarker,
      session,
      sessionSourceRoot: resolvedWorktreeRoot,
      worktreePath: resolvedWorktreeRoot
    });
    const urlPath = normalizeUrlPath(launch.urlPath || "/");
    const targetUrl = `http://127.0.0.1:${port}${urlPath}`;
    const openTarget = normalizeOpenTarget({
      href: launch.openTarget?.href || targetUrl,
      kind: launch.openTarget?.kind || "url",
      label: launch.openTarget?.label || launch.openLabel || "Open browser"
    });
    const declaredReadiness = normalizeHttpLaunchReadiness(launch.readiness);
    if (launch.waitForReadiness !== false && !declaredReadiness) {
      releasePortReservation();
      return {
        ok: false,
        message: `${launchTargetName} must declare one valid HTTP readiness predicate: kind http, method GET, ` +
          "a path that starts with / and a status from 200 to 399."
      };
    }
    const [readinessHref = "", ...moreReadinessHrefs] = declaredReadiness
      ? portReservation.ports.map((workerPort) => new URL(declaredReadiness.path, `http://127.0.0.1:${workerPort}/`).href)
      : [];
    const readiness = addReadinessMarkerToLaunchCommands(normalizeLaunchCommands(launch), {
      expectedStatus: declaredReadiness?.status,
      href: readinessHref,
      marker: generatedReadinessMarker,
      method: declaredReadiness?.method,
      moreHrefs: moreReadinessHrefs,
      waitForReadiness: launch.waitForReadiness !== false
    });
    const startupCommands = readiness.commands;
    if (startupCommands.length === 0) {
      releasePortReservation();
      return {
        ok: false,
        message: `${launchTargetName} has no launch command configured. Add its command, then run it again.`
      };
    }

    const workdir = path.resolve(toText(launch.workdir) || resolvedWorktreeRoot);
    if (!pathInsideOrEqual(resolvedWorktreeRoot, workdir)) {
      releasePortReservation();
      return {
        ok: false,
        message: `${launchTargetName}: the launch command workdir is outside the session source. Set it to a folder inside the session.`
      };
    }
    // The Outputs Preview identity, already validated by @local/vibe64-genesis.
    const previewIdentity = launch.previewIdentity || null;
    if (previewIdentity) {
      const executablePath = path.resolve(resolvedWorktreeRoot, previewIdentity.command[0]);
      const executable = (() => {
        try {
          return lstatSync(executablePath);
        } catch {
          return null;
        }
      })();
      if (!executable?.isFile() || (executable.mode & 0o111) === 0) {
        releasePortReservation();
        return {
          ok: false,
          message: `Preview identity executable is missing or is not executable: ${previewIdentity.command[0]}.`
        };
      }
    }
    const previewAuthKind = previewIdentity ? APPLICATION_COMMAND_PREVIEW_AUTH_KIND : "";
    const previewAuthSecretValue = previewIdentity ? createPreviewAuthSecret() : "";
    const projectScope = toText(launch.projectScope) || currentProjectScopeKey();
    const agentTargetHref = targetUrl;
    const launchAgentEnv = {
      VIBE64_LAUNCH_AGENT_HOST: "127.0.0.1"
    };
    const metadata = {
      ...(launch.metadata || {}),
      defaultDisplay: toText(launch.defaultDisplay || launchTarget.defaultDisplay),
      launchTargetId: toText(launchTarget.id),
      launchTargetLabel: toText(launchTarget.label),
      agentTargetHref,
      openTarget,
      port,
      previewAuth: previewAuthKind,
      ...(previewIdentity ? {
        previewIdentity: {
          ...previewIdentity,
          sourceRoot: resolvedWorktreeRoot
        }
      } : {}),
      projectScope,
      ...(declaredReadiness ? { readiness: declaredReadiness } : {}),
      readinessMarker: readiness.readinessMarker,
      launchReady: !readiness.readinessMarker,
      runRoot: workdir,
      scope: "session",
      sessionId: session.sessionId || "",
      sessionRoot: String(session.sessionRoot || ""),
      sessionSourceRoot: resolvedWorktreeRoot,
      targetUrl,
      // The one record of a test target's app servers: their count is the run's worker count.
      ...(portReservation.ports.length > 1 ? {
        testWorkers: portReservation.ports.map((workerPort, index) => ({ index, url: `http://127.0.0.1:${workerPort}${urlPath}` }))
      } : {}),
      urlPath,
      ...terminalNoGithubActorMetadata({
        ownerUserKey: "launch-target",
        reason: "launch-target"
      })
    };

    function args() {
      return launchTargetTerminalArgs({
        launchActions: openTarget.href
          ? [
              {
                href: openTarget.href,
                kind: "url",
                label: openTarget.label
              }
            ]
          : [],
        port,
        startupCommands
      });
    }

    function env({ id, fingerprint = false } = {}) {
      // Allocation is runtime identity; configured path and environment still
      // participate in reuse. Port zero keeps the fingerprint allocation-free.
      const environmentTargetHref = fingerprint ? `http://127.0.0.1:0${urlPath}` : agentTargetHref;
      const previewAuthSecret = previewAuthSecretValue && !id
        ? PREVIEW_AUTH_SECRET_HASH_PLACEHOLDER
        : previewAuthSecretValue;
      if (previewAuthSecretValue && id) {
        writePreviewAuthSecret(previewAuthSecretPath({
          sessionRoot: session.sessionRoot || "",
          terminalSessionId: id || ""
        }), previewAuthSecretValue);
      }
      return executionEnvRecord({
        ...(launch.env || {}),
        ...launchAgentEnv,
        VIBE64_LAUNCH_AGENT_HREF: environmentTargetHref,
        ...previewIdentityCommandEnvironment({
          previewIdentity,
          secret: previewAuthSecret
        })
      });
    }

    function onClose() {
      releasePortReservation();
    }

    function onStop() {
      releasePortReservation();
    }

    return Object.freeze({
      args,
      command: "bash",
      commandPreview: startupCommands.filter((entry) => !entry.quiet)
        .map((entry) => entry.commandPreview || entry.command).join("\n"),
      cwd: workdir,
      env,
      metadata,
      ok: true,
      allowedRoots: Array.isArray(launch.allowedRoots)
        ? launch.allowedRoots.map((root) => toText(root)).filter(Boolean)
        : [],
      onClose,
      onStop,
      readinessMarker: readiness.readinessMarker,
      releasePortReservation,
      restartOnChange: launch.restartOnChange || null,
      // Vibe64's readiness probes use Node independently of the application runtime.
      runtimes: normalizeLaunchRuntimes([...(launch.runtimes || []), "node26"]),
      reuseRunning: true
    });
  } catch (error) {
    releasePortReservation();
    throw error;
  }
}

const __testables = Object.freeze({ commandWithHttpReadiness, httpReadinessProbeCommand });

export {
  WEB_LAUNCH_READINESS_TIMEOUT_SECONDS,
  createVibe64WebLaunchTargetTerminalSpec,
  reserveAvailableWebLaunchTargetPort,
  __testables
};
