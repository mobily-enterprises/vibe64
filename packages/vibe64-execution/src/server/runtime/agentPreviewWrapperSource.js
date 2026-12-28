import { agentControlEnvironmentIdentitySource } from "./agentControlIdentity.js";

// The wrapper owns the preview CLI surface, so help works without the
// control socket; the session command service reuses this text.
const AGENT_PREVIEW_USAGE = [
  "Usage:",
  "  vibe64-helper preview ensure [--target <target-id>] [--wait] [--json] [--timeout-ms <ms>]",
  "  vibe64-helper preview targets [--json]",
  "  vibe64-helper preview status [--json]",
  "  vibe64-helper preview stop [--json]",
  "  vibe64-helper preview open <path> [--json]",
  "  vibe64-helper preview inspect-url",
  "  vibe64-helper preview screenshot [--output <path>]",
  "  vibe64-helper preview browser ensure",
  "  vibe64-helper preview browser eval < playwright-code.js",
  "  vibe64-helper preview browser identity <default|guest|configured-name>",
  "  vibe64-helper preview browser storage-state <default|guest|configured-name> --output <new-path> [--worker <index>]",
  "  vibe64-helper preview browser screenshot [--output <path>]",
  "  vibe64-helper preview browser status",
  "  vibe64-helper preview browser reset",
  "  vibe64-helper preview browser close",
  "  vibe64-helper preview identities",
  "  vibe64-helper preview identities save < identities.json",
  "  vibe64-helper preview logs [--lines <count>] [--json]",
  "  vibe64-helper preview restart [--wait] [--json] [--timeout-ms <ms>]",
  "  vibe64-helper playwright [--target <target-id> [--workers <n>]] [--identity <default|guest|configured-name>] test [playwright test arguments]",
  "  vibe64-helper playwright [--target <target-id> [--workers <n>]] [--identity <default|guest|configured-name>] npm-run <package-script> [-- script arguments]",
  "  vibe64-helper playwright [--workers <n>] [--identity <default|guest|configured-name>] suite <suite-id> [suite arguments]",
  "",
  "JSON output:",
  "  status/ensure/restart/stop --json: ready, stoppedIntent, stale, outputTargetId, endpoints.browser {url, hostname, port}, currentPage {url, route, title, observedAt}, terminal {id, status, running, exitCode, command, createdAt}, defaultIdentity, identities [{name, type}], identityTypes, diagnostics {latest, log, directApplicationEndpoint, testWorkers [{index, url}] while a browser-test run's target serves several app servers}.",
  "  open --json: path, moved (how many of the person's open Previews moved to it), errors (why one that answered did not move).",
  "  screenshot: outputPath, byteLength, sha256, capturedAt, url, title, width, height, luminance, darkPixelPercentage, domTextLength, domTextSummary.",
  "  browser eval: result (the code's JSON-safe return value), logs [{level, values}] from console, url (the page afterwards).",
  "  identities: the project's Managed app identities [{name, type, value}] (first is the default) and the Stack's declared Preview identity types.",
  "  identities save: replaces the whole ordered list with the JSON array on stdin (or {\"identities\": [...]}, refused with any other field, such as the identityTypes or invalidIdentities a read also returns); each type must be declared. Save only names and accounts the person asked for or confirmed; never create app accounts or change roles for this. Then verify each with preview browser identity <name>.",
  "  browser storage-state: once the Preview's target is ready, Vibe64 signs the identity in on the app server itself and writes its Playwright storage state, for that server's direct address (status diagnostics.directApplicationEndpoint), to a new file at --output; the interactive browser keeps its identity. --worker signs in on that app server of a browser-test run's target, whose test database is its own (status diagnostics.testWorkers).",
  "",
  "When the person asks to see a page, run preview open with its path inside the app (/orders/42?tab=notes): it moves every Preview pane they have open for this session to that page, as their Preview address box would, and they see a note that the AI opened it. Only paths starting with a single / are accepted, never other sites. If it reports moved: 0, give them the path to type into the Preview address box instead. Your own browser commands never move their pane.",
  "Screenshot commands emit JSON metadata for a uniquely named, immutable PNG.",
  "For browser navigation, use preview inspect-url or the status Browser URL; these use the managed Preview proxy.",
  "Inside browser eval, navigate with await page.goto(new URL('/your-path', preview.url).href).",
  "The direct application endpoint in diagnostics bypasses Preview identity; do not use it for interactive browsing.",
  "The browser keeps its page between browser commands. After each command the page keeps running for 30 seconds, then pauses (no timers, animations or network handling) until the next browser command. For a longer wait, wait inside the command, for example with await page.waitForSelector(...).",
  "Run browser commands from inside this session's source: one run from another folder is refused. To photograph a state, set it up with browser eval (typing, clicks, a submitted form), then take browser screenshot: the page keeps that state.",
  "Five minutes after the last browser command ends, the browser closes; the next command opens a fresh page. A new browser starts with the last one's sign-in and identity, after that close, browser close or a Preview restart; only browser reset forgets them.",
  "ensure/restart --wait waits for the run it started and follows a newer run of the same target that replaced it to readiness; it fails at once when that run exits, or goes with nothing of its target in its place.",
  "Managed Playwright suites and live preview browser actions are sequential. Wait on the suite through cleanup before browser actions or Preview ensure/restart/target changes, and confirm playwright status has no active run. A test target the suite left in Preview stays for the next suite until your turn ends; preview ensure brings the previous Preview back first. Read-only status and logs are safe during a suite.",
  "For background commands, wait on the existing execution/session with about a 30-second window where supported: set yield_time_ms: 30000 for an empty command poll. Reserve shorter waits for interactive input or a specific immediate check; do not repeatedly reread empty or unchanged logs between brief waits.",
  "This is the canonical preview server for the configured primary application.",
  "Do not start a duplicate copy of that application on another port.",
  "A distinct secondary application explicitly requested by the user, such as a reference app, may run separately without replacing this preview."
].join("\n") + "\n";

/**
 * @param {{ browserSocketPath?: string, contractVersion?: string, controlFilePath?: string, managedNodePath?: string,
 *   workerScriptPath?: string }} [options] controlFilePath: the session's Preview control file (agentControlIdentity.js)
 */
function agentPreviewWrapperSource({
  browserSocketPath = "",
  contractVersion = "1",
  controlFilePath = "",
  managedNodePath = "",
  workerScriptPath = ""
} = {}) {
  return `#!/usr/bin/env -S node --
import crypto from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import process from "node:process";

const commandName = path.basename(process.argv[1] || "");
const contractVersion = ${JSON.stringify(String(contractVersion || "1"))};
const managedNodePath = ${JSON.stringify(String(managedNodePath || ""))};
const workerScriptPath = ${JSON.stringify(String(workerScriptPath || ""))};
const browserSocketPath = ${JSON.stringify(String(browserSocketPath || ""))};
${agentControlEnvironmentIdentitySource({ controlFilePath, envPrefix: "VIBE64_AGENT_PREVIEW_COMMAND" })}const {
  generationId: controlGeneration,
  sessionId,
  socketPath: controlSocketPath,
  token: controlToken
} = controlIdentity;
const usage = ${JSON.stringify(AGENT_PREVIEW_USAGE)};
const browserEvalUsage = "Usage: vibe64-helper preview browser eval < playwright-code.js\\nNavigate through Preview: await page.goto(new URL('/your-path', preview.url).href);\\npreview.url is the managed proxy; direct application ports bypass Preview identity.";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(error) {
  return String(error?.message || error || "Vibe64 preview command failed.")
    .replace(/(vibe64_preview_token=)[^&\\s]+/gu, "$1[redacted]");
}

function fail(message, code = 1) {
  process.stderr.write(errorText(message) + "\\n");
  process.exit(code);
}

function requestSocket({ body, requestPath, socketPath, timeoutMs = 0 }) {
  const requestBody = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request({
      headers: {
        "Content-Length": Buffer.byteLength(requestBody),
        "Content-Type": "application/json"
      },
      method: "POST",
      path: requestPath,
      socketPath,
      timeout: timeoutMs
    }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        text += chunk;
      });
      response.once("end", () => resolve({
        statusCode: response.statusCode,
        text
      }));
    });
    request.once("error", reject);
    request.once("timeout", () => {
      const error = new Error("Vibe64 preview command timed out.");
      error.code = "ETIMEDOUT";
      request.destroy(error);
    });
    request.end(requestBody);
  });
}

function parsedResponse(response = {}) {
  try {
    return JSON.parse(response.text || "{}");
  } catch {
    throw new Error(response.text || "Vibe64 preview command returned invalid JSON.");
  }
}

function payloadExitCode(payload = {}) {
  return Number.isInteger(payload.exitCode) ? payload.exitCode : (payload.ok === false ? 1 : 0);
}

function writePayload(payload = {}) {
  if (payload.stdout) {
    process.stdout.write(String(payload.stdout));
    if (!String(payload.stdout).endsWith("\\n")) {
      process.stdout.write("\\n");
    }
  }
  if (payload.stderr) {
    process.stderr.write(String(payload.stderr));
    if (!String(payload.stderr).endsWith("\\n")) {
      process.stderr.write("\\n");
    }
  }
  if (payload.ok === false && !payload.stderr && payload.error) {
    const prefix = payload.code === "vibe64_agent_control_unavailable"
      ? "vibe64_agent_control_unavailable: "
      : "";
    process.stderr.write(prefix + errorText(payload.error) + "\\n");
  }
  if (payload.ok === false && payload.details?.admission) {
    process.stderr.write("Resource admission: " + JSON.stringify(payload.details.admission) + "\\n");
  }
}

async function controlRequest(requestPath, input = {}, { timeoutMs = 0 } = {}) {
  let response;
  try {
    response = await requestSocket({
      timeoutMs,
      body: {
        // The parent command identity scopes workflow approval waits.
        parentExecutionId: String(process.env.VIBE64_EXECUTION_ID || "").trim(),
        ...input,
        generationId: controlGeneration,
        sessionId,
        token: controlToken
      },
      requestPath,
      socketPath: controlSocketPath
    });
  } catch (error) {
    const errorCode = String(error?.code || "");
    if (errorCode === "ETIMEDOUT") {
      const timedOut = new Error("vibe64_agent_control_timeout: Managed preview control timed out. Retry the command.");
      timedOut.code = "vibe64_agent_control_timeout";
      throw timedOut;
    }
    if (["ECONNREFUSED", "ENOENT", "ENOTSOCK"].includes(errorCode)) {
      const unavailable = new Error("vibe64_agent_control_unavailable: Managed preview control is unavailable. Reconnect the assistant.");
      unavailable.code = "vibe64_agent_control_unavailable";
      throw unavailable;
    }
    throw error;
  }
  return parsedResponse(response);
}

async function streamingControlRequest(requestPath, input = {}) {
  const requestBody = JSON.stringify({
    parentExecutionId: String(process.env.VIBE64_EXECUTION_ID || "").trim(),
    ...input,
    generationId: controlGeneration,
    sessionId,
    token: controlToken
  });
  return new Promise((resolve, reject) => {
    let buffer = "";
    let finalPayload = null;
    const handleLine = (line = "") => {
      const value = String(line || "").trim();
      if (!value) {
        return;
      }
      const payload = JSON.parse(value);
      if (payload.type === "output" && payload.data) {
        process.stdout.write(Buffer.from(String(payload.data), "base64"));
        return;
      }
      if (payload.type === "result") {
        finalPayload = payload;
      }
    };
    const request = http.request({
      headers: {
        "Content-Length": Buffer.byteLength(requestBody),
        "Content-Type": "application/json"
      },
      method: "POST",
      path: requestPath,
      socketPath: controlSocketPath
    }, (response) => {
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        buffer += chunk;
        const lines = buffer.split("\\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          handleLine(line);
        }
      });
      response.once("end", () => {
        try {
          handleLine(buffer);
          if (!finalPayload) {
            throw new Error("Vibe64 browser-test execution returned an incomplete response.");
          }
          writePayload(finalPayload);
          resolve(payloadExitCode(finalPayload));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.once("error", (error) => {
      if (["ECONNREFUSED", "ENOENT", "ENOTSOCK"].includes(String(error?.code || ""))) {
        reject(new Error("vibe64_agent_control_unavailable: Managed preview control is unavailable. Reconnect the assistant."));
        return;
      }
      reject(error);
    });
    request.end(requestBody);
  });
}

async function remoteCommand(args = [], extra = {}) {
  return controlRequest("/agent-preview-command/run", {
    ...extra,
    args,
    cwd: process.cwd()
  });
}

async function authorizeBrowserIdentity(identity = "") {
  const payload = await controlRequest("/agent-preview-command/identity", {
    identity
  });
  if (payload.ok === false) {
    throw new Error(payload.error || "Vibe64 could not authorize the preview identity exchange.");
  }
  if (!String(payload.grant || "").trim()) {
    throw new Error("Vibe64 preview identity authorization did not return a grant.");
  }
  return payload;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// --output as given.
function requestedOutput(args = []) {
  const outputIndex = args.indexOf("--output");
  const outputEntry = args.find((arg) => String(arg || "").startsWith("--output="));
  return outputIndex >= 0
    ? String(args[outputIndex + 1] || "").trim()
    : String(outputEntry || "").slice("--output=".length).trim();
}

function requestedOutputPath(args = []) {
  const requested = requestedOutput(args);
  return requested ? path.resolve(requested) : "";
}

// The app server of a browser-test run's target a storage state signs in on: --worker <index>, else the first.
function requestedWorker(args = []) {
  const index = args.indexOf("--worker");
  const entry = args.find((arg) => String(arg || "").startsWith("--worker="));
  if (index < 0 && !entry) return 0;
  const text = index >= 0 ? String(args[index + 1] || "") : String(entry).slice("--worker=".length);
  if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(text)) fail("--worker requires a worker index from 0.", 64);
  return Number(text);
}

function screenshotOutputPath(args = []) {
  const requested = requestedOutputPath(args);
  const safeSessionId = String(sessionId || "session").replace(/[^A-Za-z0-9_.-]+/gu, "-");
  const timestamp = new Date().toISOString().replace(/[^0-9A-Za-z]+/gu, "-").replace(/-+$/u, "");
  const nonce = crypto.randomBytes(6).toString("hex");
  const filename = ["vibe64-page", safeSessionId, timestamp, nonce].join("-") + ".png";
  return path.resolve(requested || path.join(process.env.TMPDIR || "/tmp", filename));
}

async function previewSession() {
  const currentResponse = await remoteCommand(["status", "--json"]);
  if (payloadExitCode(currentResponse) !== 0) {
    writePayload(currentResponse);
    process.exit(payloadExitCode(currentResponse));
  }
  const current = JSON.parse(String(currentResponse.stdout || "{}"));
  if (current.stoppedIntent === true) {
    throw new Error("Preview was stopped explicitly. Run vibe64-helper preview ensure --wait to start it before browser inspection.");
  }
  const statusResponse = await remoteCommand(process.env.VIBE64_PLAYWRIGHT_TARGET_RUN
    ? ["status", "--json"]
    : ["ensure", "--wait", "--json"]);
  if (payloadExitCode(statusResponse) !== 0) {
    writePayload(statusResponse);
    process.exit(payloadExitCode(statusResponse));
  }
  const inspected = await remoteCommand(["inspect-url"]);
  if (payloadExitCode(inspected) !== 0) {
    writePayload(inspected);
    process.exit(payloadExitCode(inspected));
  }
  let status = {};
  try {
    status = JSON.parse(String(statusResponse.stdout || "{}"));
  } catch {
    status = {};
  }
  if (status.ready !== true) {
    throw new Error("The managed preview is not ready.");
  }
  const previewUrl = String(inspected.stdout || "").trim();
  if (!previewUrl) {
    throw new Error("Managed preview inspection URL is unavailable.");
  }
  return {
    previewInstance: [status.outputTargetId, status.terminal?.id].filter(Boolean).join(":"),
    previewUrl
  };
}

// The browser worker's token comes from the editor through this session's control, whose caller check admits only this
// session's work: the control file every session can read does not give it. Asked once per command.
let workerTokenRequest = null;

function workerToken() {
  workerTokenRequest ||= controlRequest("/agent-preview-command/browser-token", { browserSocketPath }).then((payload) => {
    if (payload.ok === false || typeof payload.token !== "string" || !payload.token) {
      const error = new Error(payload.error || "Managed browser token is unavailable. Reconnect the assistant.");
      error.code = payload.code || "vibe64_managed_browser_token_unavailable";
      throw error;
    }
    return payload.token;
  }).catch((error) => {
    workerTokenRequest = null;
    throw error;
  });
  return workerTokenRequest;
}

async function workerRequest(input = {}, { timeoutMs = 0 } = {}) {
  const token = await workerToken();
  const response = await requestSocket({
    body: {
      ...input,
      token
    },
    requestPath: "/command",
    socketPath: browserSocketPath,
    timeoutMs
  });
  return parsedResponse(response);
}

async function workerStatus() {
  try {
    const response = await workerRequest({ command: "status" }, { timeoutMs: 2000 });
    return response.ok === true && response.value?.contractVersion === contractVersion
      ? response.value
      : null;
  } catch {
    return null;
  }
}

async function startWorker() {
  const existing = await workerStatus();
  if (existing) {
    return existing;
  }
  const started = await controlRequest("/agent-preview-command/browser-start", {
    browserSocketPath,
    cwd: process.cwd(),
    managedNodePath,
    workerScriptPath
  });
  if (started.ok === false) {
    const error = new Error(started.error || "Managed browser could not start.");
    error.code = started.code || "vibe64_managed_browser_start_failed";
    throw error;
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await workerStatus();
    if (status) {
      return status;
    }
    await delay(100);
  }
  await controlRequest("/agent-preview-command/browser-stop", { browserSocketPath }).catch(() => null);
  throw new Error("Vibe64 managed browser worker did not become ready.");
}

async function ensureWorker() {
  return await workerStatus() || startWorker();
}

async function closeWorker() {
  try {
    await workerRequest({ command: "close" }, { timeoutMs: 2000 });
  } catch {}
  const stopped = await controlRequest("/agent-preview-command/browser-stop", {
    browserSocketPath
  });
  if (stopped.ok === false) {
    throw new Error(stopped.error || "Managed browser did not stop cleanly.");
  }
}

async function runWorker(input = {}) {
  await ensureWorker();
  try {
    return await workerRequest(input);
  } catch (error) {
    if (!["ECONNREFUSED", "ENOENT"].includes(String(error?.code || ""))) {
      throw error;
    }
    await startWorker();
    return workerRequest(input);
  }
}

async function interactiveCommand(command, input = {}, session = null) {
  let currentSession = session || await previewSession();
  let response = await runWorker({
    ...input,
    command,
    ...currentSession
  });
  if (response.ok === false && response.code === "vibe64_managed_browser_navigation_failed") {
    currentSession = await previewSession();
    await runWorker({
      command: "reconnect",
      ...currentSession
    });
    response = await runWorker({
      ...input,
      command,
      ...currentSession
    });
  }
  if (response.ok === false) {
    throw new Error(response.error || "Vibe64 managed browser command failed.");
  }
  return response.value;
}

function printJson(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + "\\n");
}

if (commandName !== "vibe64-preview") {
  fail("Vibe64 preview command wrapper was invoked with an unsupported command.", 64);
}
const args = process.argv.slice(2);
const isHelp = (value) => ["help", "--help", "-h"].includes(String(value || ""));
if (!args.length || isHelp(args[0]) || (args[0] === "browser" && isHelp(args[1]))) {
  process.stdout.write(usage);
  process.exit(0);
}
if (args[0] === "browser" && !String(args[1] || "").trim()) {
  process.stderr.write("A managed preview browser command is required.\\n" + usage);
  process.exit(64);
}
if (!controlSocketPath || !controlToken || !controlGeneration || !sessionId || !path.isAbsolute(managedNodePath) || !path.isAbsolute(workerScriptPath)) {
  fail("vibe64_agent_control_unavailable: Managed preview control identity is unavailable. Reconnect the assistant.", 64);
}

try {
  if (args[0] === "playwright-status" || args[0] === "playwright-cancel") {
    const payload = await controlRequest("/agent-preview-command/" + args[0], { runId: args[1] || "" });
    printJson(payload);
    process.exit(payloadExitCode(payload));
  }
  if (args[0] === "playwright-run") {
    const runner = String(args[1] || "").trim();
    if (!["node", "npm", "suite"].includes(runner)) {
      fail("Vibe64 browser-test execution requires a managed node or npm runner, or a Stack-declared suite.", 64);
    }
    const exitCode = await streamingControlRequest("/agent-preview-command/playwright-run", {
      args: args.slice(2),
      browserSocketPath,
      cwd: process.cwd(),
      managedNodePath,
      parentExecutionId: String(process.env.VIBE64_EXECUTION_ID || "").trim(),
      targetId: String(process.env.VIBE64_PLAYWRIGHT_OUTPUT_TARGET || "").trim(),
      restorePreview: process.env.VIBE64_PLAYWRIGHT_RESTORE_PREVIEW === "1",
      testRunToken: String(process.env.VIBE64_PLAYWRIGHT_TARGET_RUN || "").trim(),
      identity: String(process.env.VIBE64_PLAYWRIGHT_TARGET_IDENTITY || "").trim(),
      workers: Number(process.env.VIBE64_PLAYWRIGHT_WORKERS) || 0,
      playwrightEnv: Object.fromEntries([
        "PLAYWRIGHT_BASE_URL",
        "PLAYWRIGHT_BROWSERS_PATH",
        "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD",
        "VIBE64_MANAGED_PLAYWRIGHT_TEST",
        "PLAYWRIGHT_STORAGE_STATE",
        "PLAYWRIGHT_WORKER_TARGETS"
      ].filter((name) => Object.hasOwn(process.env, name)).map((name) => [name, process.env[name]])),
      runner,
      workerScriptPath
    });
    process.exit(exitCode);
  }
  if (args[0] === "browser") {
    const browserCommand = String(args[1] || "").trim();
    const browserArgs = args.slice(2);
    if (browserCommand === "status") {
      const status = await workerStatus();
      printJson(status ? { ...status, running: true } : { contractVersion, running: false });
      process.exit(0);
    }
    if (browserCommand === "close") {
      await closeWorker();
      process.stdout.write("Managed preview browser closed.\\n");
      process.exit(0);
    }
    if (browserCommand === "ensure" || browserCommand === "reset") {
      printJson(await interactiveCommand(browserCommand));
      process.exit(0);
    }
    if (browserCommand === "identity") {
      const identity = String(browserArgs[0] || "").trim();
      if (!identity || browserArgs.length !== 1) {
        fail("Usage: vibe64-helper preview browser identity <default|guest|configured-name>", 64);
      }
      const session = await previewSession();
      // A grant lives 60 s from issue, so it is asked for once the browser has started and opened the Preview.
      await interactiveCommand("ensure", {}, session);
      const authorization = await authorizeBrowserIdentity(identity);
      printJson(await interactiveCommand("identity", {
        grant: authorization.grant,
        requestedIdentity: authorization.requestedIdentity
      }, session));
      process.exit(0);
    }
    if (browserCommand === "storage-state") {
      const identity = String(browserArgs[0] || "").trim();
      const outputPath = requestedOutput(browserArgs.slice(1));
      if (!identity || !outputPath) {
        fail("Managed Playwright storage state requires an identity and --output path.", 64);
      }
      if (!path.isAbsolute(outputPath)) {
        fail("Managed Playwright storage state requires an absolute output path.", 64);
      }
      // Never written over: an existing file is refused before the (bounded) sign-in is asked for.
      if (existsSync(outputPath)) {
        fail("Managed Playwright storage-state path already exists: " + outputPath);
      }
      const worker = requestedWorker(browserArgs.slice(1));
      const signInTimeoutMs = Math.max(1, Number(process.env.VIBE64_PLAYWRIGHT_SIGN_IN_TIMEOUT_MS) || 120000);
      const payload = await controlRequest("/agent-preview-command/signed-in-state", { identity, worker }, {
        timeoutMs: signInTimeoutMs
      }).catch((error) => {
        if (error?.code !== "vibe64_agent_control_timeout") throw error;
        fail("Signing in as " + identity + " on app server " + worker + " of the Preview's target did not answer within " +
          Math.ceil(signInTimeoutMs / 1000) + " s, so Vibe64 stopped waiting. Check the target's log (vibe64-helper preview " +
          "logs) and its identity command.");
      });
      if (payload.ok === false) {
        fail(payload.error || "Vibe64 could not sign the identity in.");
      }
      try {
        writeFileSync(outputPath, JSON.stringify(payload.storageState) + "\\n", { flag: "wx", mode: 0o600 });
      } catch (error) {
        fail(error?.code === "EEXIST" ? "Managed Playwright storage-state path already exists: " + outputPath : error.message);
      }
      printJson({ outputPath });
      process.exit(0);
    }
    if (browserCommand === "eval") {
      if (browserArgs.length === 1 && ["--help", "-h"].includes(browserArgs[0])) {
        process.stdout.write(browserEvalUsage + "\\n");
        process.exit(0);
      }
      if (browserArgs.length > 0) {
        fail("Playwright code must be provided on stdin, not as a positional argument.\\n" + browserEvalUsage, 64);
      }
      const code = await readStdin();
      if (!code.trim()) {
        fail("Playwright code is required on stdin.\\n" + browserEvalUsage, 64);
      }
      printJson(await interactiveCommand("eval", {
        code
      }));
      process.exit(0);
    }
    if (browserCommand === "screenshot") {
      const outputPath = screenshotOutputPath(browserArgs);
      printJson(await interactiveCommand("screenshot", { outputPath }));
      process.exit(0);
    }
    fail("Unknown managed preview browser command: " + browserCommand + "\\n" + usage, 64);
  }
  if (args[0] === "screenshot") {
    const outputPath = screenshotOutputPath(args.slice(1));
    printJson(await interactiveCommand("screenshot", { outputPath }));
    process.exit(0);
  }
  const payload = args[0] === "identities" && args[1] === "save"
    ? await remoteCommand(args, { stdin: await readStdin() })
    : await remoteCommand(args);
  writePayload(payload);
  process.exit(payloadExitCode(payload));
} catch (error) {
  fail(errorText(error));
}
`;
}

export {
  AGENT_PREVIEW_USAGE,
  agentPreviewWrapperSource
};
