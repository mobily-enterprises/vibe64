import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import { createRequire } from "node:module";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";

import { createService as createProjectService } from "../../packages/vibe64-project/src/server/service.js";
import { createStudioProjectContext } from "../../packages/vibe64-core/src/server/studioProjectContext.js";
import { sourceMetadata, sourcePath, withTemporaryRoot, projectServiceCollaborators } from "./vibe64TestHelpers.js";
import { eventually } from "./eventually.js";
import { prepareAgentHelperCommand } from "../../packages/vibe64-terminals/src/server/agentHelperCommand.js";
import {
  agentControlFilePath,
  agentPreviewBrowserWorkerSource,
  agentPreviewWrapperSource,
  computerPlaywrightModulePath,
  configureVibe64Host,
  installVibe64ManagedExecutionProvider
} from "../../packages/vibe64-execution/src/server/index.js";
import {
  APPLICATION_COMMAND_PREVIEW_AUTH_KIND,
  PREVIEW_IDENTITY_CONTROL_PATH,
  createPreviewIdentityGrant
} from "../../packages/vibe64-core/src/server/previewAuth.js";
import { createLaunchPreviewProxyRegistry } from "../../packages/vibe64-terminals/src/server/launchPreviewProxy.js";
import {
  __testables,
  createAgentPreviewCommandService,
  prepareAgentPreviewCommand
} from "../../packages/vibe64-terminals/src/server/agentPreviewCommand.js";
import { stopRegisteredBrowserWorker } from "../../packages/vibe64-terminals/src/server/agentPreviewBrowserWorker.js";
import { requestUnixJsonCommand } from "../../packages/vibe64-terminals/src/server/unixJsonCommand.js";
import { runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { endChildInput } from "./childInputTestHelpers.js";
import { linuxProcessStat, processEnded } from "../../packages/vibe64-execution/src/server/runtime/processEnded.js";

const {
  AGENT_PREVIEW_COMMAND_NAME,
  VIBE64_AGENT_PREVIEW_COMMAND_CONTRACT_VERSION_ENV,
  VIBE64_AGENT_PREVIEW_COMMAND_SESSION_ID_ENV,
  VIBE64_AGENT_PREVIEW_COMMAND_SOCKET_ENV,
  VIBE64_AGENT_PREVIEW_COMMAND_TOKEN_ENV
} = __testables;

const execFileAsync = promisify(execFile);

// The host profile names the managed runtime packs; each test resets it.
function packEnv(runtimeRoot) {
  configureVibe64Host({ runtimePackRoot: runtimeRoot });
  return {};
}
test.afterEach(() => configureVibe64Host(null));
const FAKE_SCREENSHOT_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGYktHRAD/AP8A/6C9p5MAAAAHdElNRQfqBw4XCBDl8xb+AAAAFklEQVQI12NgYGD4//8/4////xkYGAAp6wX8D0F0QAAAAABJRU5ErkJggg==";
const FAKE_SCREENSHOT_BYTES = Buffer.from(FAKE_SCREENSHOT_BASE64, "base64");

test("managed screenshot helpers inject dependencies across the serialized worker boundary", () => {
  const workerSource = agentPreviewBrowserWorkerSource({
    playwrightModulePath: "/runtime/playwright/index.js"
  });
  const metricsSource = workerSource.match(
    /const pngVisualMetrics = ([\s\S]*?);\nconst domTextFacts/u
  )?.[1] || "";

  assert.ok(metricsSource);
  assert.doesNotMatch(metricsSource, /\binflateSync\b/u);
  assert.doesNotMatch(workerSource, /const pngPaethPredictor =/u);
  // The function as the worker receives it, with nothing of its module around it, reads a PNG through the inflate it
  // is given.
  const serialized = new Function(`return (${metricsSource});`)();
  assert.deepEqual(serialized(FAKE_SCREENSHOT_BYTES, inflateSync), {
    darkPixelPercentage: 25, darkPixelThreshold: 0.1, height: 2, luminance: 0.75, sampledPixels: 4, samplingStep: 1,
    totalPixels: 4, width: 2
  });
  assert.throws(() => serialized(FAKE_SCREENSHOT_BYTES, () => Buffer.alloc(0)), /incomplete PNG pixel data/u);
});

test("a project without Playwright uses the Playwright command installed on this computer", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-computer-playwright-"));
  try {
    const moduleRoot = path.join(root, "lib", "node_modules", "playwright");
    await mkdir(moduleRoot, { recursive: true });
    await mkdir(path.join(root, "bin"));
    await mkdir(path.join(root, "wrapper"));
    await writeFile(path.join(moduleRoot, "package.json"), JSON.stringify({ name: "playwright", main: "index.js" }));
    await writeFile(path.join(moduleRoot, "index.js"), "module.exports = { chromium: 'computer chromium', request: {} };\n");
    await writeFile(path.join(moduleRoot, "cli.js"), "");
    await symlink(path.join(moduleRoot, "cli.js"), path.join(root, "bin", "playwright"));
    // A shell wrapper elsewhere on PATH does not name a Node module.
    await writeFile(path.join(root, "wrapper", "playwright"), "#!/bin/sh\n");
    const searchPath = [path.join(root, "missing"), path.join(root, "wrapper"), path.join(root, "bin")].join(path.delimiter);

    assert.equal(computerPlaywrightModulePath(searchPath), realpathSync(moduleRoot));
    assert.equal(computerPlaywrightModulePath(path.join(root, "wrapper")), "");
    assert.equal(computerPlaywrightModulePath(""), "");

    // The browser worker embeds the same lookup and loads that module when the
    // project cannot resolve its own Playwright.
    const workerSource = agentPreviewBrowserWorkerSource({ playwrightProjectRoot: path.join(root, "project") });
    const embedded = workerSource.match(/const playwrightModuleOnPath = ([\s\S]*?);\n+function loadPlaywright/u)?.[1];
    assert.ok(embedded);
    assert.match(workerSource, /playwrightModuleOnPath\(process\.env\.PATH, \{ existsSync, realpathSync \}, path\)/u);
    const lookup = new Function(`return (${embedded});`)();
    const found = lookup(searchPath, { existsSync, realpathSync }, path);
    assert.equal(createRequire(import.meta.url)(found).chromium, "computer chromium");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("managed preview control leaves operation deadlines to the operation owner", () => {
  const wrapperSource = agentPreviewWrapperSource({
    managedNodePath: "/runtime/node",
    workerScriptPath: "/runtime/preview-browser-worker"
  });

  assert.doesNotMatch(wrapperSource, /timeoutMs: 5000/u);
  assert.match(
    wrapperSource,
    /vibe64_agent_control_timeout: Managed preview control timed out\. Retry the command\./u
  );
  assert.doesNotMatch(
    wrapperSource,
    /\["ECONNREFUSED", "ENOENT", "ENOTSOCK", "ETIMEDOUT"\]/u
  );
});

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processState(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[0];
  } catch {
    return "";
  }
}

function processRunning(pid) {
  try {
    if (processEnded(linuxProcessStat(readFileSync(`/proc/${pid}/stat`, "utf8")))) {
      return false;
    }
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function execWithInput(command, args, {
  cwd,
  env = process.env,
  input = ""
} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0 && !signal) {
        resolve({ stderr, stdout });
        return;
      }
      reject(new Error(`Command failed (${signal || code}): ${stderr || stdout}`));
    });
    endChildInput(child, input);
  });
}

async function writeExecutable(filePath, source) {
  await mkdir(path.dirname(filePath), {
    recursive: true
  });
  await writeFile(filePath, source, "utf8");
  await chmod(filePath, 0o755);
}

/** Where the fake browser of createFakePlaywrightRuntime records, per process id, a SIGTERM it acted on. */
function fakeBrowserSignalsRoot(runtimeRoot) {
  return path.join(runtimeRoot, "browser-signals");
}

/** A file whose presence makes the fake browser's next navigation fail, once. */
// How many of the fake request context's next GETs of the Preview hang up, as a Preview that does not answer yet does.
function fakePreviewHangupsPath(runtimeRoot) {
  return path.join(runtimeRoot, "preview-hangups");
}

function fakeNavigationFailurePath(runtimeRoot) {
  return path.join(runtimeRoot, "fail-next-navigation");
}

async function createFakePlaywrightRuntime(runtimeRoot) {
  const nodePath = path.join(runtimeRoot, "node26", "bin", "node");
  const npmPath = path.join(runtimeRoot, "node26", "bin", "npm");
  const playwrightRoot = path.join(runtimeRoot, "playwright");
  const playwrightModule = path.join(playwrightRoot, "runtime", "lib", "node_modules", "playwright");
  await writeExecutable(nodePath, `#!/bin/sh\nexec ${process.execPath} "$@"\n`);
  await writeExecutable(npmPath, "#!/bin/sh\nexit 0\n");
  await mkdir(playwrightModule, {
    recursive: true
  });
  await mkdir(path.join(playwrightRoot, "browsers"), {
    recursive: true
  });
  await mkdir(fakeBrowserSignalsRoot(runtimeRoot), {
    recursive: true
  });
  await writeExecutable(path.join(playwrightRoot, "bin", "playwright"), "#!/bin/sh\nexit 0\n");
  await writeFile(path.join(playwrightRoot, "runtime.env"), "playwright_version=1.50.1\n", "utf8");
  await writeFile(path.join(playwrightModule, "index.js"), `
const { spawn } = require("node:child_process");
const { existsSync, readFileSync, rmSync } = require("node:fs");
function processState(pid) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    return stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[0];
  } catch {
    return "";
  }
}
const screenshotBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGYktHRAD/AP8A/6C9p5MAAAAHdElNRQfqBw4XCBDl8xb+AAAAFklEQVQI12NgYGD4//8/4////xkYGAAp6wX8D0F0QAAAAABJRU5ErkJggg==", "base64");
const identityControlPath = ${JSON.stringify(PREVIEW_IDENTITY_CONTROL_PATH)};
// The fake browser records a SIGTERM it acts on, so a test can tell a drain
// that ended it from the SIGKILL that follows a drain's timeout.
const browserSignalsRoot = ${JSON.stringify(fakeBrowserSignalsRoot(runtimeRoot))};
const browserSource = "process.on('SIGTERM', () => { " +
  "require('node:fs').writeFileSync(require('node:path').join(process.argv[1], String(process.pid)), 'SIGTERM'); " +
  "process.exit(0); }); setInterval(() => {}, 1000);";
const navigationFailurePath = ${JSON.stringify(fakeNavigationFailurePath(runtimeRoot))};
const previewHangupsPath = ${JSON.stringify(fakePreviewHangupsPath(runtimeRoot))};
// A context created with a storage state holding the app's session cookie starts signed in as that user.
function identityRequestContext(storageState = null) {
  const restored = storageState?.cookies?.find((cookie) => cookie.name === "app_session")?.value || "";
  let selectedIdentity = restored ? { [restored.includes("@") ? "email" : "login"]: restored } : null;
  return {
    async dispose() {},
    async get() {
      const left = existsSync(previewHangupsPath) ? Number(readFileSync(previewHangupsPath, "utf8")) : 0;
      if (left > 0) {
        require("node:fs").writeFileSync(previewHangupsPath, String(left - 1));
        throw new Error("apiRequestContext.get: socket hang up");
      }
    },
    async post(url, options) {
      if (new URL(url).pathname !== identityControlPath) {
        throw new Error("Managed browser used the wrong identity control path.");
      }
      const grant = String(options?.data?.grant || "");
      if (grant === "grant:rejected-after-logout") {
        selectedIdentity = null;
        return {
          async json() {
            return {
              code: "preview_identity_rejected",
              error: "The requested preview user does not exist.",
              ok: false,
              signedOut: true
            };
          },
          ok() { return false; }
        };
      }
      const identityValue = grant.startsWith("grant:") ? grant.slice("grant:".length) : "";
      const identityType = identityValue.includes("@") ? "email" : "login";
      selectedIdentity = identityValue === "guest" ? null : {
        email: identityType === "email" ? identityValue : "",
        login: identityType === "login" ? identityValue : "",
        selector: {
          type: identityType,
          value: identityValue
        },
        userId: "fake-user-id",
        username: identityValue.split("@")[0]
      };
      return {
        async json() {
          return {
            identity: selectedIdentity,
            ok: true
          };
        },
        ok() { return true; }
      };
    },
    async storageState() {
      const identityValue = selectedIdentity?.email || selectedIdentity?.login || "";
      return {
        cookies: identityValue ? [{
          domain: "preview.example.test",
          expires: -1,
          httpOnly: true,
          name: "app_session",
          path: "/",
          sameSite: "Lax",
          secure: true,
          value: identityValue
        }] : [],
        origins: []
      };
    }
  };
}
exports.request = { async newContext() { return identityRequestContext(); } };
let launchCount = 0;
exports.chromium = {
  async launch() {
    const launchId = ++launchCount;
    const browserChild = spawn(process.execPath, ["-e", browserSource, browserSignalsRoot], {
      detached: true,
      stdio: "ignore"
    });
    browserChild.unref();
    let connected = true;
    const pages = [];
    return {
      launchId,
      childPid: browserChild.pid,
      isConnected() { return connected; },
      processState() { return processState(browserChild.pid); },
      async close() {
        // Like Chromium, a stopped browser never answers the close request.
        if (processState(browserChild.pid) === "T") {
          await new Promise(() => {});
        }
        connected = false;
        try { browserChild.kill("SIGKILL"); } catch {}
        for (const page of pages) page.closed = true;
      },
      async newContext(options = {}) {
        const identityRequest = identityRequestContext(options.storageState);
        const context = {
          createdWith: JSON.parse(JSON.stringify(options)),
          async close() {},
          request: identityRequest,
          pages() { return [...pages]; },
          storageState: identityRequest.storageState,
          async newPage() {
            const page = {
              closed: false,
              currentUrl: "about:blank",
              loadState: "",
              renderReady: false,
              isClosed() { return this.closed; },
              url() { return this.currentUrl; },
              async goto(url, options) {
                if (options?.waitUntil !== "load") {
                  throw new Error("Managed preview navigation did not wait for page load.");
                }
                if (existsSync(navigationFailurePath)) {
                  rmSync(navigationFailurePath, { force: true });
                  throw new Error("net::ERR_CONNECTION_REFUSED");
                }
                this.currentUrl = url;
                this.loadState = "load";
              },
              async reload(options) {
                if (options?.waitUntil !== "load") {
                  throw new Error("Managed preview identity reload did not wait for page load.");
                }
                this.loadState = "load";
              },
              async waitForLoadState(state) {
                if (state !== "load") {
                  throw new Error("Managed preview screenshot did not wait for page load.");
                }
                this.loadState = state;
              },
              async waitForFunction(predicate, argument, options) {
                const browserDocument = ({
                  fonts = "loaded",
                  painted = true,
                  readyState = "complete"
                } = {}) => ({
                  defaultView: {
                    performance: {
                      getEntriesByName(name) {
                        return name === "first-contentful-paint" && painted ? [{}] : [];
                      }
                    }
                  },
                  fonts: { status: fonts },
                  readyState
                });
                if (
                  predicate(browserDocument({ readyState: "loading" })) ||
                  predicate(browserDocument({ fonts: "loading" })) ||
                  predicate(browserDocument({ painted: false })) ||
                  !predicate(browserDocument())
                ) {
                  throw new Error("Managed preview screenshot used an invalid render-readiness predicate.");
                }
                if (argument !== undefined || options?.polling !== "raf") {
                  throw new Error("Managed preview screenshot readiness was not frame-driven.");
                }
                this.renderReady = true;
              },
              locator(selector) {
                if (selector !== "body") {
                  throw new Error("Unexpected fake preview locator: " + selector);
                }
                return {
                  async innerText() {
                    return "Home\\nReady\\nCore services are available.";
                  }
                };
              },
              async title() { return "Fake preview"; },
              async screenshot(options) {
                if (this.loadState !== "load" || !this.renderReady) {
                  throw new Error("Managed preview screenshot ran before rendered-page readiness.");
                }
                if (options.fullPage !== true || options.type !== "png") {
                  throw new Error("Managed preview screenshot did not request a full-page PNG.");
                }
                return Buffer.from(screenshotBytes);
              }
            };
            pages.push(page);
            return page;
          }
        };
        return context;
      }
    };
  }
};
`, "utf8");
  return {
    nodePath,
    playwrightModule
  };
}

function createReadyPreviewCommandService({
  onEnsurePreview = null,
  selectPreviewIdentity = null,
  previewUrl,
  project = {
    runInProjectContext: (_slug, operation) => operation(),
    projectInspectionEnvironment: async () => ({})
  },
  runManagedCommand,
  stopManagedExecution,
  stopOwnedExecutions,
  terminalId = () => "launch-terminal"
} = {}) {
  return createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    project,
    launchTarget: {
      previewTestRunAdmission() { return null; },
      async ensurePreview() {
        onEnsurePreview?.();
        return {
          id: terminalId(),
          ok: true
        };
      },
      async launchStatus() {
        return {
          activeTerminal: {
            id: terminalId(),
            running: true,
            status: "running"
          },
          lastOutputTarget: {
            id: "dev"
          },
          previewTarget: {
            available: true,
            href: previewUrl
          }
        };
      },
      async selectPreviewIdentity(sessionId, input) {
        if (typeof selectPreviewIdentity !== "function") {
          return {
            code: "preview_identity_not_configured",
            error: "Preview identity selection is not configured for this test.",
            ok: false
          };
        }
        return selectPreviewIdentity(sessionId, input);
      }
    },
    ...(typeof runManagedCommand === "function" ? { runManagedCommand } : {}),
    ...(typeof stopManagedExecution === "function" ? { stopManagedExecution } : {}),
    ...(typeof stopOwnedExecutions === "function" ? { stopOwnedExecutions } : {})
  });
}

test("agent preview help distinguishes duplicate previews from explicit reference apps", async () => {
  const command = createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    launchTarget: {
      async launchStatus() {
        return {};
      }
    }
  });

  const result = await command.run({
    args: ["--help"],
    sessionId: "preview-help-session"
  });

  assert.equal(result.ok, true);
  assert.match(result.stdout, /canonical preview server for the configured primary application/u);
  assert.match(result.stdout, /Do not start a duplicate copy/u);
  assert.match(result.stdout, /distinct secondary application explicitly requested by the user/u);
  assert.match(
    result.stdout,
    /vibe64-helper playwright \[--target <target-id> \[--workers <n>\]\] \[--identity <default\|guest\|configured-name>\] test/u
  );
  assert.doesNotMatch(result.stdout, /only preview server the agent may use/u);
  assert.doesNotMatch(result.stdout, /any other development server/u);
});

test("agent preview help works without the control socket and documents every browser command", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-offline-help-"));
  const wrapperPath = path.join(root, "vibe64-preview");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("VIBE64_")));
  try {
    await writeFile(wrapperPath, agentPreviewWrapperSource({}));
    for (const args of [[], ["--help"], ["help"], ["-h"], ["browser", "--help"], ["browser", "-h"]]) {
      const help = await execFileAsync(process.execPath, [wrapperPath, ...args], { env });
      assert.match(help.stdout, /vibe64-helper preview browser storage-state <default\|guest\|configured-name> --output <new-path>/u);
      assert.match(help.stdout, /screenshot: outputPath, byteLength, sha256/u);
      assert.match(help.stdout, /browser eval: result .*logs \[\{level, values\}\]/u);
      assert.match(help.stdout, /After each command the page keeps running for 30 seconds, then pauses/u);
      // 21 Dec 2026, Genesis's pass camera: a browser command run from a scratch folder was refused with no word of why.
      assert.match(help.stdout, /Run browser commands from inside this session's source: one run from another folder is refused\./u);
    }
    await assert.rejects(
      execFileAsync(process.execPath, [wrapperPath, "browser"], { env }),
      (error) => error.code === 64 &&
        /A managed preview browser command is required\.\nUsage:/u.test(error.stderr) &&
        !/Unknown managed preview browser command/u.test(error.stderr)
    );
    await assert.rejects(
      execFileAsync(process.execPath, [wrapperPath, "status"], { env }),
      /Managed preview control identity is unavailable/u
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }

  const command = createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    launchTarget: {
      async launchStatus() {
        return {};
      }
    }
  });
  const status = await command.run({ args: ["status"], sessionId: "preview-help-session" });
  assert.match(
    status.stdout,
    /Managed app identities: none configured - save the accounts the person names or confirms with vibe64-helper preview identities save; see vibe64-helper spec preview-identities/u
  );
});

test("agent preview identities read and save only the session's bound project through its save path", async () => {
  const calls = [];
  const skipped = {
    code: "vibe64_application_identity_name_reserved",
    name: "you",
    position: 2,
    reason: "The name \"you\" is reserved by Vibe64 (default, guest and you are). Choose another, such as admin or user.",
    type: "login",
    value: "kim"
  };
  let context = "";
  let identityTypes = ["email"];
  const command = createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    project: {
      async runInProjectContext(slug, operation) {
        context = slug;
        try {
          return await operation();
        } finally {
          context = "";
        }
      },
      async readPreviewApplicationIdentities(input) {
        calls.push(["read", context, input]);
        return { ok: true, identities: [{ name: "admin", type: "email", value: "admin@example.com" }], invalidIdentities: [skipped] };
      },
      async savePreviewApplicationIdentities(input) {
        calls.push(["save", context, input]);
        return { ok: true, identities: input.identities };
      }
    },
    launchTarget: {
      async launchStatus(sessionId) {
        calls.push(["status", context, sessionId]);
        return { outputTargets: [{ id: "dev", identityTypes }, { id: "build" }] };
      }
    }
  });
  command.registerBrowserWorker("session-a", { project: { slug: "alpha" }, socketPath: "/tmp/alpha.sock" });

  const listed = await command.run({ args: ["identities"], sessionId: "session-a" });
  assert.equal(listed.ok, true);
  assert.deepEqual(JSON.parse(listed.stdout), {
    identities: [{ name: "admin", type: "email", value: "admin@example.com" }],
    identityTypes: ["email"],
    invalidIdentities: [skipped]
  }, "the agent sees each entry Preview skips, so a complete replacement can rename or remove it");

  const requested = [
    { name: "admin", type: "email", value: "admin@nf-dam.local" },
    { name: "utente", type: "email", value: "utente@nf-dam.local" }
  ];
  const saved = await command.run({
    args: ["identities", "save"],
    projectSlug: "beta",
    sourceRoot: "/elsewhere",
    sessionId: "session-a",
    stdin: JSON.stringify(requested)
  });
  assert.equal(saved.ok, true);
  assert.deepEqual(JSON.parse(saved.stdout).identities, requested);
  assert.deepEqual(calls.slice(-2), [
    ["status", "alpha", "session-a"],
    ["save", "alpha", { identities: requested, sessionId: "session-a" }]
  ]);

  calls.length = 0;
  const undeclared = await command.run({
    args: ["identities", "save"],
    sessionId: "session-a",
    stdin: JSON.stringify([{ name: "admin", type: "login", value: "admin" }])
  });
  assert.equal(undeclared.code, "vibe64_agent_preview_identities_type_undeclared");
  assert.match(undeclared.stderr, /^Identity 1 \("admin"\) uses the app identifier "login", which this project's Stack does not declare\. /u);
  assert.match(undeclared.stderr, /declares in #### Preview identity: email/u);
  identityTypes = [];
  const unsupported = await command.run({ args: ["identities", "save"], sessionId: "session-a", stdin: JSON.stringify(requested) });
  assert.match(unsupported.stderr, /declares no #### Preview identity types/u);
  const invalid = await command.run({ args: ["identities", "save"], sessionId: "session-a", stdin: "admin" });
  assert.equal(invalid.code, "vibe64_agent_preview_identities_input_invalid");
  assert.equal(calls.some(([kind]) => kind === "save"), false);

  const unbound = await command.run({ args: ["identities", "save"], sessionId: "session-b", stdin: "[]" });
  assert.equal(unbound.code, "vibe64_agent_preview_identities_project_required");
  assert.equal(calls.some(([, , input]) => input === "session-b"), false);
});

test("agent preview stop uses the session lifecycle and reports saved intent", async () => {
  let stopped = false;
  const command = createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    launchTarget: {
      async launchStatus() { return {
        ok: true,
        activeTerminal: stopped ? null : { id: "current-run", running: true, status: "running" },
        preview: { stoppedIntent: stopped, state: stopped ? "stopped" : "ready" },
        previewTarget: stopped ? null : { available: true, href: "http://127.0.0.1:3000" }
      }; },
      async stopTerminal(sessionId, terminalId) {
        assert.equal(sessionId, "selected-session");
        assert.equal(terminalId, "current-run");
        stopped = true;
        return { ok: true };
      }
    }
  });
  const result = await command.run({ args: ["stop", "--json"], sessionId: "selected-session" });
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(result.stdout).stoppedIntent, true);
});

test("agent preview wrapper refuses a browser command after an explicit stop, telling the agent to ensure Preview first", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-stopped-browser-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "stopped-browser-session";
  const commandService = createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    launchTarget: {
      async launchStatus() { return {
        ok: true,
        activeTerminal: null,
        preview: { stoppedIntent: true, state: "stopped" },
        previewTarget: null
      }; }
    }
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    const prepared = await prepareAgentPreviewCommand({
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      wrapperHostDir: path.join(root, "wrappers")
    });
    await assert.rejects(execFileAsync(prepared.hostWrapperPath, ["screenshot"], {
      env: { ...process.env, ...prepared.env, TMPDIR: root }
    }), (error) => {
      assert.notEqual(error.code, 0);
      assert.match(error.stderr, /Preview was stopped explicitly\. Run vibe64-helper preview ensure --wait to start it before browser inspection\./u);
      assert.equal(error.stdout, "");
      return true;
    });
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});

test("managed preview browser eval validates stdin before starting browser control", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-browser-eval-input-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "browser-eval-input-session";
  let ensureCalls = 0;
  const commandService = createReadyPreviewCommandService({
    onEnsurePreview: () => {
      ensureCalls += 1;
    },
    previewUrl: "https://preview.example.test/"
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    await writeFile(path.join(root, "package.json"), JSON.stringify({ devDependencies: { "@playwright/test": "1.50.1" } }));
    await mkdir(path.join(root, "node_modules/@playwright/test"), { recursive: true });
    await writeFile(path.join(root, "node_modules/@playwright/test/package.json"), '{"version":"1.50.1"}');
    await writeFile(path.join(root, "node_modules/@playwright/test/cli.js"), "");
    const prepared = await prepareAgentPreviewCommand({
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      wrapperHostDir: root
    });
    const commandEnv = {
      ...process.env,
      ...prepared.env
    };
    await prepareAgentHelperCommand({ env: process.env, wrapperHostDir: root });
    const helper = path.join(root, "vibe64-helper");
    const help = await execWithInput(helper, [
      "preview",
      "browser",
      "eval",
      "--help"
    ], {
      env: commandEnv
    });

    assert.match(help.stdout, /Usage: vibe64-helper preview browser eval < playwright-code\.js/u);
    assert.match(help.stdout, /new URL\('\/your-path', preview\.url\)/u);
    assert.match(help.stdout, /direct application ports bypass Preview identity/u);
    const playwrightHelp = await execWithInput(helper, ["playwright", "--help"], { cwd: root, env: commandEnv });
    assert.match(playwrightHelp.stdout, /Usage:\n {2}vibe64-helper playwright/u);
    await assert.rejects(
      execWithInput(prepared.hostWrapperPath, [
        "browser",
        "eval",
        "return page.url();"
      ], {
        env: commandEnv
      }),
      /Playwright code must be provided on stdin, not as a positional argument/u
    );
    await assert.rejects(
      execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
        env: commandEnv,
        input: " \n"
      }),
      /Playwright code is required on stdin/u
    );
    assert.equal(ensureCalls, 0);
    await assert.rejects(stat(prepared.hostBrowserSocketPath), {
      code: "ENOENT"
    });
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("agent preview identity authorization uses configured names without Vibe64 viewer data", async () => {
  const sessionId = "preview-identity-session";
  const selections = [];
  const command = createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    launchTarget: {
      async launchStatus() {
        return {};
      },
      async selectPreviewIdentity(receivedSessionId, input) {
        selections.push({
          input,
          sessionId: receivedSessionId
        });
        return {
          grant: "private-grant",
          ok: true
        };
      }
    }
  });

  assert.equal((await command.authorizeBrowserIdentity(sessionId, "default")).ok, true);
  assert.equal((await command.authorizeBrowserIdentity(sessionId, "guest")).ok, true);
  assert.equal((await command.authorizeBrowserIdentity(sessionId, "worker")).ok, true);
  assert.deepEqual(selections, [
    {
      input: {
        identityName: "default",
        mode: "identity"
      },
      sessionId
    },
    {
      input: {
        mode: "guest"
      },
      sessionId
    },
    {
      input: {
        identityName: "worker",
        mode: "identity"
      },
      sessionId
    }
  ]);

  await command.closeAllForSession(sessionId);
  assert.equal(selections.length, 3);
});

test("agent preview command ensures the managed preview and waits for readiness", async () => {
  const sessionId = "preview-command-ensure-session";
  const ensureCalls = [];
  const statuses = [
    {
      activeTerminal: {
        id: "launch-terminal-1",
        running: true,
        status: "running"
      },
      lastOutputTarget: {
        agentHref: "http://vibe64-launch-agent:4100/",
        id: "dev"
      },
      previewTarget: {
        available: false,
        href: ""
      }
    },
    {
      activeTerminal: {
        id: "launch-terminal-1",
        running: true,
        status: "running"
      },
      lastOutputTarget: {
        agentHref: "http://vibe64-launch-agent:4100/",
        id: "dev"
      },
      openTarget: {
        href: "http://127.0.0.1:4100/"
      },
      previewIdentity: {
        defaultIdentityName: "admin",
        identities: [
          {
            name: "admin",
            type: "email",
            value: "admin@example.com"
          }
        ],
        identityTypes: ["email"]
      },
      previewTarget: {
        available: true,
        href: "http://127.0.0.1:49100/",
        targetHref: "http://127.0.0.1:4100/"
      }
    }
  ];
  let statusIndex = 0;
  const command = createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    launchTarget: {
      async ensurePreview(receivedSessionId) {
        ensureCalls.push(receivedSessionId);
        return {
          id: "launch-terminal-1",
          ok: true
        };
      },
      async launchStatus(receivedSessionId) {
        assert.equal(receivedSessionId, sessionId);
        const status = statuses[Math.min(statusIndex, statuses.length - 1)];
        statusIndex += 1;
        return status;
      }
    }
  });

  const result = await command.run({
    args: [
      "ensure",
      "--wait",
      "--json"
    ],
    sessionId
  });

  assert.equal(result.ok, true);
  assert.deepEqual(ensureCalls, [sessionId]);
  assert.deepEqual(JSON.parse(result.stdout), {
    currentPage: null,
    diagnostics: {
      directApplicationEndpoint: {
        hostname: "vibe64-launch-agent",
        port: 4100,
        url: "http://vibe64-launch-agent:4100/"
      }
    },
    endpoints: {
      browser: {
        hostname: "127.0.0.1",
        port: 49100,
        url: "http://127.0.0.1:49100/"
      }
    },
    defaultIdentity: "admin",
    identities: [
      {
        name: "admin",
        type: "email"
      }
    ],
    identityTypes: ["email"],
    ensured: true,
    outputTargetId: "dev",
    ready: true,
    stale: false,
    stoppedIntent: false,
    terminal: {
      command: "",
      createdAt: "",
      exitCode: null,
      id: "launch-terminal-1",
      running: true,
      status: "running"
    }
  });
});

/** A launch status whose active run is `id`, started at `createdAt`, of `outputTargetId`; ready once `ready`. */
function previewRunStatus(id, createdAt, { outputTargetId = "dev", ready = false } = {}) {
  return {
    activeTerminal: { createdAt, id, metadata: { outputTargetId }, running: true, status: "running" },
    lastOutputTarget: { agentHref: "http://vibe64-launch-agent:4100/", id: outputTargetId },
    previewTarget: ready
      ? { available: true, href: "http://127.0.0.1:49100/", targetHref: "http://127.0.0.1:4100/" }
      : { available: false, href: "" }
  };
}

/** A Preview command whose ensure starts `run-1` and whose launch status then reads `statuses` in turn. */
function replacedPreviewCommand(statuses, published = []) {
  let index = 0;
  return createAgentPreviewCommandService({ logger: silentLogger,
    publishSessionChanged: async (sessionId, change) => { published.push([sessionId, change.reason]); return null; },
    launchTarget: {
      async ensurePreview() {
        return { createdAt: "2026-11-22T16:06:28.000Z", id: "run-1", metadata: { outputTargetId: "dev" }, ok: true };
      },
      async restartPreview() {
        return { createdAt: "2026-11-22T16:06:29.000Z", id: "run-1", metadata: { outputTargetId: "dev" }, ok: true };
      },
      async launchStatus() {
        return statuses[Math.min(index++, statuses.length - 1)];
      }
    }
  });
}

test("preview ensure --wait follows a newer run of its target that replaced its own to readiness", async () => {
  const command = replacedPreviewCommand([
    previewRunStatus("run-1", "2026-11-22T16:06:28.000Z"),
    // Another start replaced it 20 s later, still starting, then ready.
    previewRunStatus("run-2", "2026-11-22T16:06:48.000Z"),
    previewRunStatus("run-2", "2026-11-22T16:06:48.000Z", { ready: true })
  ]);
  const result = await command.run({ args: ["ensure", "--wait", "--timeout-ms", "4000", "--json"], sessionId: "preview-replaced" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(JSON.parse(result.stdout).terminal.id, "run-2");
  assert.equal(JSON.parse(result.stdout).ready, true);
});

test("preview ensure --wait fails at once when its run went and nothing of its target replaced it", async () => {
  const gone = { activeTerminal: null, preview: { state: "stopped", stoppedIntent: true }, previewTarget: { available: false, href: "" } };
  for (const [label, after] of [
    ["Stop ended it", gone],
    ["another target replaced it", previewRunStatus("run-2", "2026-11-22T16:06:48.000Z", { outputTargetId: "test-app" })]
  ]) {
    const command = replacedPreviewCommand([previewRunStatus("run-1", "2026-11-22T16:06:28.000Z"), after]);
    const started = Date.now();
    const result = await command.run({ args: ["ensure", "--wait", "--timeout-ms", "4000", "--json"], sessionId: "preview-gone" });
    assert.equal(result.ok, false, label);
    assert.equal(result.code, "vibe64_agent_preview_command_not_ready", `${label}: ${result.code}`);
    assert.ok(Date.now() - started < 3000, `${label}: waited ${Date.now() - started} ms for a run that was gone`);
  }
});

test("an agent's preview ensure and restart tell the session's open editor tabs a Preview started", async () => {
  const published = [];
  const command = replacedPreviewCommand([previewRunStatus("run-1", "2026-11-22T16:06:28.000Z", { ready: true })], published);
  assert.equal((await command.run({ args: ["ensure", "--json"], sessionId: "preview-announced" })).ok, true);
  assert.equal((await command.run({ args: ["restart", "--json"], sessionId: "preview-announced" })).ok, true);
  assert.deepEqual(published.filter(([, reason]) => reason === "output-target-started"),
    [["preview-announced", "output-target-started"], ["preview-announced", "output-target-started"]]);
});

test("agent preview command delegates restart to the managed launch controller", async () => {
  const sessionId = "preview-command-session";
  const restartCalls = [];
  const statuses = [
    {
      activeTerminal: {
        running: true,
        status: "running"
      },
      lastOutputTarget: {
        agentHref: "http://vibe64-launch-agent:4100/app",
        id: "jskit-dev"
      },
      previewTarget: {
        available: false,
        href: "",
        stale: true
      }
    },
    {
      activeTerminal: {
        id: "launch-terminal-2",
        running: true,
        status: "running"
      },
      lastOutputTarget: {
        agentHref: "http://vibe64-launch-agent:4100/app",
        id: "jskit-dev"
      },
      previewTarget: {
        available: false,
        href: ""
      }
    },
    {
      activeTerminal: {
        id: "launch-terminal-2",
        running: true,
        status: "running"
      },
      lastOutputTarget: {
        agentHref: "http://vibe64-launch-agent:4100/app",
        id: "jskit-dev"
      },
      openTarget: {
        href: "http://127.0.0.1:4100/app"
      },
      previewTarget: {
        available: true,
        href: "http://127.0.0.1:49100/app",
        targetHref: "http://127.0.0.1:4100/app"
      }
    }
  ];
  let statusIndex = 0;
  const command = createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    launchTarget: {
      async launchStatus(receivedSessionId) {
        assert.equal(receivedSessionId, sessionId);
        const status = statuses[Math.min(statusIndex, statuses.length - 1)];
        statusIndex += 1;
        return status;
      },
      async restartPreview(receivedSessionId) {
        restartCalls.push(receivedSessionId);
        return {
          id: "launch-terminal-2",
          ok: true
        };
      }
    }
  });

  const result = await command.run({
    args: [
      "restart",
      "--wait",
      "--json"
    ],
    cwd: "/tmp/project",
    sessionId
  });

  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(restartCalls, [sessionId]);
  assert.deepEqual(JSON.parse(result.stdout), {
    currentPage: null,
    diagnostics: {
      directApplicationEndpoint: {
        hostname: "vibe64-launch-agent",
        port: 4100,
        url: "http://vibe64-launch-agent:4100/app"
      }
    },
    endpoints: {
      browser: {
        hostname: "127.0.0.1",
        port: 49100,
        url: "http://127.0.0.1:49100/app"
      }
    },
    defaultIdentity: "",
    identities: [],
    identityTypes: [],
    outputTargetId: "jskit-dev",
    ready: true,
    restarted: true,
    stale: false,
    stoppedIntent: false,
    terminal: {
      command: "",
      createdAt: "",
      exitCode: null,
      id: "launch-terminal-2",
      running: true,
      status: "running"
    }
  });
});

test("agent preview status exposes the managed endpoint, current page, and server logs", async () => {
  const sessionId = "preview-inspection-session";
  let observedRoute = "/orders/42?tab=history";
  const status = {
    activeTerminal: {
      commandPreview: "npm run dev",
      createdAt: "2026-07-13T02:00:00.000Z",
      id: "launch-terminal-7",
      metadata: {
        sessionRoot: "/workspace/session-7"
      },
      output: "server ready\nGET /orders/42\nrender complete",
      running: true,
      status: "running"
    },
    lastOutputTarget: {
      agentHref: "http://vibe64-launch-agent:4103/",
      id: "jskit-dev"
    },
    openTarget: {
      href: "http://127.0.0.1:4103/"
    },
    previewTarget: {
      available: true,
      href: "https://v64preview-example.test/?vibe64_preview_token=preview-secret",
      targetHref: "http://127.0.0.1:4103/"
    }
  };
  const command = createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    launchTarget: {
      async launchStatus(receivedSessionId) {
        assert.equal(receivedSessionId, sessionId);
        return status;
      }
    },
    readSessionUiState(receivedSession) {
      assert.deepEqual(receivedSession, { projectSlug: "orders", sessionId });
      return {
        preview: {
          route: observedRoute,
          title: "Order 42",
          updatedAt: "2026-07-13T02:01:00.000Z"
        }
      };
    }
  });
  // The session's assistant commands were prepared for its project, whose Preview state the status reads.
  command.registerBrowserWorker(sessionId, { project: { slug: "orders" }, socketPath: "/nonexistent/vibe64-preview-status.sock" });

  const statusResult = await command.run({
    args: ["status", "--json"],
    sessionId
  });
  const statusPayload = JSON.parse(statusResult.stdout);
  assert.equal(statusPayload.endpoints.browser.hostname, "v64preview-example.test");
  assert.equal(statusPayload.endpoints.browser.port, 443);
  assert.equal(statusPayload.endpoints.agent, undefined);
  assert.equal(statusPayload.currentPage.route, "/orders/42?tab=history");
  assert.equal(statusPayload.currentPage.url, "https://v64preview-example.test/orders/42?tab=history&vibe64_preview_token=preview-secret");
  assert.equal(statusPayload.currentPage.agentUrl, undefined);
  assert.equal(statusPayload.currentPage.title, "Order 42");
  assert.deepEqual(statusPayload.diagnostics, {
    latest: "/workspace/session-7/preview-last.json",
    log: "/workspace/session-7/preview-log.jsonl",
    directApplicationEndpoint: {
      hostname: "vibe64-launch-agent",
      port: 4103,
      url: "http://vibe64-launch-agent:4103/"
    }
  });

  const textStatus = await command.run({ args: ["status"], sessionId });
  assert.match(textStatus.stdout, /Browser URL \(Preview proxy\): https:\/\/v64preview-example.test/u);
  assert.match(textStatus.stdout, /Current page URL \(Preview proxy\): https:\/\/v64preview-example.test\/orders\/42/u);
  assert.doesNotMatch(textStatus.stdout, /vibe64-launch-agent|4103|Agent URL/u);

  const inspectionResult = await command.run({
    args: ["inspect-url"],
    sessionId
  });
  assert.equal(
    inspectionResult.stdout,
    "https://v64preview-example.test/orders/42?tab=history&vibe64_preview_token=preview-secret\n"
  );
  observedRoute = "/orders/42?tab=history&vibe64_preview_token=expired-token";
  const refreshedInspection = await command.run({ args: ["inspect-url"], sessionId });
  assert.equal(refreshedInspection.stdout, inspectionResult.stdout);

  const logsResult = await command.run({
    args: ["logs", "--lines", "2", "--json"],
    sessionId
  });
  const logsPayload = JSON.parse(logsResult.stdout);
  assert.equal(logsPayload.lineLimit, 2);
  assert.equal(logsPayload.output, "GET /orders/42\nrender complete");
  assert.equal(logsPayload.terminal.id, "launch-terminal-7");

  observedRoute = "//127.0.0.1:4103/orders/42";
  const escapedRoute = await command.run({ args: ["inspect-url"], sessionId });
  assert.equal(escapedRoute.stdout.trim(), status.previewTarget.href);

  status.previewTarget.available = false;
  const unavailable = await command.run({ args: ["inspect-url"], sessionId });
  assert.equal(unavailable.ok, false);
  const unavailableStatus = JSON.parse((await command.run({ args: ["status", "--json"], sessionId })).stdout);
  assert.equal(unavailableStatus.endpoints.browser, null);
  assert.equal(unavailableStatus.currentPage.url, "");
});

test("agent preview inspection refuses a missing proxy instead of offering the raw application", async () => {
  const command = createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    launchTarget: {
      async launchStatus() {
        return {
          lastOutputTarget: {
            agentHref: "http://vibe64-launch-agent:4104/home",
            id: "dev"
          },
          previewTarget: {
            available: false,
            href: ""
          }
        };
      }
    }
  });

  const result = await command.run({
    args: ["inspect-url"],
    sessionId: "direct-inspection-session"
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_agent_preview_command_inspection_url_unavailable");
  assert.doesNotMatch(result.error, /4104/u);
  const status = JSON.parse((await command.run({
    args: ["status", "--json"], sessionId: "direct-inspection-session"
  })).stdout);
  assert.equal(status.endpoints.browser, null);
  assert.equal(status.diagnostics.directApplicationEndpoint.port, 4104);
});

test("agent preview wrapper forwards command input over the private session socket", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-command-"));
  try {
    let receivedInput = null;
    const prepared = await prepareAgentPreviewCommand({
      env: process.env,
      commandService: { logger: silentLogger,
        registerBrowserWorker() {},
        async run(input) {
          receivedInput = input;
          return {
            exitCode: 0,
            ok: true,
            stdout: JSON.stringify({
              args: input.args,
              sessionId: input.sessionId
            })
          };
        }
      },
      sessionId: "wrapper-session",
      wrapperContainerDir: root,
      wrapperHostDir: root
    });

    assert.equal(prepared.ok, true);
    assert.equal((await stat(path.join(root, AGENT_PREVIEW_COMMAND_NAME))).isFile(), true);
    assert.equal(prepared.env[VIBE64_AGENT_PREVIEW_COMMAND_SESSION_ID_ENV], "wrapper-session");
    assert.equal(prepared.env[VIBE64_AGENT_PREVIEW_COMMAND_SOCKET_ENV], prepared.hostSocketPath);
    assert.match(prepared.env[VIBE64_AGENT_PREVIEW_COMMAND_TOKEN_ENV], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
    assert.equal(prepared.env[VIBE64_AGENT_PREVIEW_COMMAND_CONTRACT_VERSION_ENV], "12");

    const executed = await execFileAsync(prepared.hostWrapperPath, [
      "status",
      "--json"
    ], {
      env: {
        ...process.env,
        ...prepared.env
      }
    });

    assert.deepEqual(JSON.parse(executed.stdout), {
      args: [
        "status",
        "--json"
      ],
      sessionId: "wrapper-session"
    });
    assert.deepEqual(receivedInput.args, [
      "status",
      "--json"
    ]);
    assert.equal(receivedInput.sessionId, "wrapper-session");

    const identities = '[{"name":"admin","type":"email","value":"admin@example.com"}]';
    await execWithInput(prepared.hostWrapperPath, ["identities", "save"], {
      env: { ...process.env, ...prepared.env },
      input: identities
    });
    assert.deepEqual(receivedInput.args, ["identities", "save"]);
    assert.equal(receivedInput.stdin, identities);
  } finally {
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

// A project's tests often blank every *_TOKEN for their children, and a command the agent starts may run with nothing
// but PATH: those children are still the session's, and the control file the server wrote names the same control.
test("agent preview wrapper reaches its control through the control file when its environment is blanked or gone", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-control-file-"));
  try {
    const received = [];
    const prepared = await prepareAgentPreviewCommand({
      env: process.env,
      commandService: { logger: silentLogger,
        registerBrowserWorker() {},
        async run(input) {
          received.push(input);
          return { exitCode: 0, ok: true, stdout: JSON.stringify({ sessionId: input.sessionId }) };
        }
      },
      sessionId: "control-file-session",
      wrapperContainerDir: root,
      wrapperHostDir: root
    });
    assert.equal(prepared.ok, true);
    const controlFile = path.join(root, "controls", "preview.json");
    assert.equal((await stat(controlFile)).mode & 0o777, 0o600, "only the session's own account reads the control file");
    const named = JSON.parse(await readFile(controlFile, "utf8"));
    assert.equal(named.sessionId, "control-file-session");
    assert.equal(named.socketPath, prepared.hostSocketPath);
    assert.equal(named.token, prepared.env[VIBE64_AGENT_PREVIEW_COMMAND_TOKEN_ENV]);

    const run = (env) => execFileAsync(prepared.hostWrapperPath, ["status", "--json"], { env }).then(
      (executed) => ({ code: 0, stderr: executed.stderr, stdout: executed.stdout }),
      (error) => ({ code: error.code, stderr: error.stderr, stdout: error.stdout })
    );
    const blanked = await run({ ...process.env, ...prepared.env, [VIBE64_AGENT_PREVIEW_COMMAND_TOKEN_ENV]: "" });
    assert.equal(blanked.code, 0, blanked.stderr);
    assert.deepEqual(JSON.parse(blanked.stdout), { sessionId: "control-file-session" });
    const bare = await run({ PATH: process.env.PATH });
    assert.equal(bare.code, 0, bare.stderr);
    assert.deepEqual(JSON.parse(bare.stdout), { sessionId: "control-file-session" });
    assert.equal(received.length, 2);

    // With no file and no environment the control is unavailable, and nothing is sent.
    await rm(controlFile);
    const refused = await run({ PATH: process.env.PATH });
    assert.equal(refused.code, 64);
    assert.match(refused.stderr, /^vibe64_agent_control_unavailable: Managed preview control identity is unavailable\./u);
    assert.equal(received.length, 2);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("managed browser and Playwright receive saved project secrets and reload them on restart", async () => {
  await withTemporaryRoot(async (root) => {
    const sessionId = "browser-project-env";
    const runtimeRoot = path.join(root, "runtime-packs");
    const worktreePath = sourcePath(root, sessionId);
    const project = createProjectService({ ...projectServiceCollaborators(), logger: console,
      env: {},
      projectContext: createStudioProjectContext({
        env: process.env,
        explicitTargetRoot: root,
        explicitManagedSourceRoot: path.join(path.dirname(root), "managed-source"),
        explicitSystemRoot: path.join(path.dirname(root), "system"),
        home: path.dirname(root)
      }),
      inspectEnvironment: async () => ({ components: [], environmentDefaults: [], resources: [], files: [] })
    });
    await mkdir(worktreePath, { recursive: true });
    const store = await project.createSessionStore();
    await store.createSession({ sessionId, runtimeKind: "genesis", metadata: sourceMetadata(root, sessionId) });
    const projectRecord = await project.readCurrentProject();
    const commandService = createReadyPreviewCommandService({
      previewUrl: "https://preview.example.test/",
      project
    });
    try {
      await createFakePlaywrightRuntime(runtimeRoot);
      const prepared = await prepareAgentPreviewCommand({
        commandService, project: projectRecord, sessionId, worktreePath,
        env: packEnv(runtimeRoot),
        wrapperHostDir: path.join(root, "commands")
      });
      const env = { ...process.env, ...prepared.env, BROWSER_REFERENCE_SECRET: "wrong-caller-value" };
      const digestCode = '(await import("node:crypto")).createHash("sha256").update(process.env.BROWSER_REFERENCE_SECRET || "").digest("hex")';
      const cliPath = path.join(worktreePath, "node_modules/@playwright/test/cli.js");
      await mkdir(path.dirname(cliPath), { recursive: true });
      await writeFile(cliPath, `(async () => process.stdout.write(${digestCode}))();`);
      for (const value of ["saved-dummy-secret", "rotated-dummy-secret"]) {
        assert.equal((await project.saveEnvUserValues({
          environment: "dev", values: { BROWSER_REFERENCE_SECRET: { value, secret: true } }
        })).ok, true);
        const result = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
          cwd: worktreePath,
          env,
          input: `return ${digestCode};`
        })).stdout);
        const expectedDigest = crypto.createHash("sha256").update(value).digest("hex");
        assert.equal(result.result, expectedDigest);
        const suite = await commandService.playwrightRun(sessionId, {
          browserSocketPath: prepared.hostBrowserSocketPath,
          managedNodePath: path.join(runtimeRoot, "node26/bin/node"),
          workerScriptPath: prepared.hostBrowserWorkerPath,
          cwd: worktreePath,
          parentExecutionId: "browser-env-test",
          runner: "node",
          args: [cliPath],
          playwrightEnv: {
            PLAYWRIGHT_BASE_URL: "https://preview.example.test/",
            PLAYWRIGHT_BROWSERS_PATH: path.join(runtimeRoot, "playwright/browsers")
          }
        });
        assert.equal(suite.ok, true, suite.error);
        assert.equal(suite.stdout, expectedDigest);
        for (const file of [prepared.hostWrapperPath, prepared.hostBrowserWorkerPath, prepared.hostBrowserMetadataPath]) {
          assert.ok(!(await readFile(file, "utf8")).includes(value));
        }
        await execFileAsync(prepared.hostWrapperPath, ["browser", "close"], { cwd: worktreePath, env });
      }
    } finally {
      await commandService.closeAllForSession(sessionId);
    }
  });
});

test("managed preview browser surfaces capacity refusal without creating a worker", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-capacity-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "browser-capacity-session";
  const requests = [];
  const commandService = createReadyPreviewCommandService({
    previewUrl: "https://preview.example.test/capacity",
    async runManagedCommand(request) {
      requests.push(request);
      return {
        code: "vibe64_capacity_rejected",
        error: "This work cannot start while available memory is this low.",
        exitCode: 1,
        ok: false,
        retryable: false
      };
    }
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    const prepared = await prepareAgentPreviewCommand({
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      project: { slug: "browser-project" },
      worktreePath: root,
      wrapperHostDir: root
    });
    await assert.rejects(
      execFileAsync(prepared.hostWrapperPath, ["browser", "ensure"], {
        cwd: root,
        env: {
          ...process.env,
          ...prepared.env,
          VIBE64_EXECUTION_ID: "short-lived-tool-command"
        }
      }),
      (error) => {
        assert.match(error.stderr, /available memory is this low/u);
        return true;
      }
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].execution.kind, "browser");
    assert.equal(requests[0].execution.lifecycle, "service");
    assert.equal(requests[0].execution.parentExecutionId, undefined);
    assert.equal(requests[0].execution.ownerId, sessionId);
    assert.equal(requests[0].execution.sessionId, sessionId);
    assert.equal(requests[0].execution.projectSlug, "browser-project");
    assert.equal(requests[0].execution.controlGenerationId, prepared.controlGenerationId);
    await assert.rejects(stat(prepared.hostBrowserSocketPath), { code: "ENOENT" });
    await assert.rejects(stat(prepared.hostBrowserMetadataPath), { code: "ENOENT" });
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("a managed browser that cannot load the runtime's Playwright says why, at once, and whose fault it is", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-no-playwright-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "browser-no-playwright";
  const commandService = createReadyPreviewCommandService({ previewUrl: "https://preview.example.test/" });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    // The runtime pack's Playwright module is missing, as on a host whose pack lacked runtime/lib/node_modules.
    await rm(path.join(runtimeRoot, "playwright/runtime/lib/node_modules/playwright"), { recursive: true, force: true });
    const prepared = await prepareAgentPreviewCommand({
      commandService, env: packEnv(runtimeRoot), sessionId, worktreePath: root, wrapperHostDir: root
    });
    const started = Date.now();
    await assert.rejects(execFileAsync(prepared.hostWrapperPath, ["browser", "ensure"], {
      cwd: root, env: { ...process.env, ...prepared.env, VIBE64_EXECUTION_ID: "short-lived-tool-command" }
    }), (error) => {
      assert.match(error.stderr, /could not load Playwright from this computer's Vibe64 browser runtime: Cannot find module/u);
      assert.match(error.stderr, /not in the project, so do not install Playwright into the project/u);
      assert.match(error.stderr, /Dashboard → Health → Playwright runtime/u);
      assert.doesNotMatch(error.stderr, /did not become ready/u);
      return true;
    });
    // The worker's own report ends the wait; the readiness wait alone takes ten seconds.
    assert.ok(Date.now() - started < 8_000, `${Date.now() - started} ms`);
    await assert.rejects(stat(`${prepared.hostBrowserMetadataPath}.failed`), { code: "ENOENT" });
    await assert.rejects(stat(prepared.hostBrowserMetadataPath), { code: "ENOENT" });
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});

test("managed browser does not start when its project environment cannot be read", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-env-failure-"));
  const sessionId = "browser-env-failure";
  const commandService = createReadyPreviewCommandService({
    previewUrl: "https://preview.example.test/",
    project: {
      runInProjectContext: (_slug, operation) => operation(),
      async projectInspectionEnvironment() { throw new Error("Project environment unavailable."); }
    },
    async runManagedCommand() { assert.fail("A browser must not start with an unreadable environment."); }
  });
  try {
    const prepared = await prepareAgentPreviewCommand({ env: process.env, commandService, sessionId, wrapperHostDir: root });
    await assert.rejects(execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env: { ...process.env, ...prepared.env }, input: "return true;"
    }), /Project environment unavailable/u);
    await assert.rejects(stat(prepared.hostBrowserMetadataPath), { code: "ENOENT" });
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});

test("managed preview browser selects configured identities and retains signed-out failures", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-identity-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const previewUrl = "https://preview.example.test/home?vibe64_preview_token=identity-token";
  const sessionId = "browser-identity-session";
  const selections = [];
  const commandService = createReadyPreviewCommandService({
    previewUrl,
    async selectPreviewIdentity(receivedSessionId, input) {
      selections.push({
        input,
        sessionId: receivedSessionId
      });
      if (input.mode === "guest") {
        return {
          grant: "grant:guest",
          ok: true,
          requestedIdentity: {
            mode: "guest"
          }
        };
      }
      assert.equal(input.mode, "identity");
      const configured = {
        default: {
          name: "admin",
          type: "email",
          value: "ada@example.com"
        },
        missing: {
          name: "missing",
          type: "email",
          value: "missing@example.com"
        },
        worker: {
          name: "worker",
          type: "login",
          value: "kim"
        }
      }[input.identityName];
      assert.ok(configured);
      return {
        grant: configured.name === "missing"
          ? "grant:rejected-after-logout"
          : `grant:${configured.value}`,
        ok: true,
        requestedIdentity: {
          displayName: configured.name,
          mode: "identity",
          name: configured.name,
          selector: {
            type: configured.type,
            value: configured.value
          }
        }
      };
    }
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    const prepared = await prepareAgentPreviewCommand({
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      wrapperHostDir: root
    });
    const commandEnv = {
      ...process.env,
      ...prepared.env
    };

    const asDefault = await execFileAsync(prepared.hostWrapperPath, [
      "browser",
      "identity",
      "default"
    ], {
      env: commandEnv
    });
    assert.doesNotMatch(asDefault.stdout, /grant:/u);
    assert.deepEqual(JSON.parse(asDefault.stdout).identity, {
      displayName: "ada",
      email: "ada@example.com",
      login: "",
      mode: "identity",
      name: "admin",
      selector: {
        type: "email",
        value: "ada@example.com"
      },
      userId: "fake-user-id",
      username: "ada"
    });

    const asExistingUser = JSON.parse((await execFileAsync(prepared.hostWrapperPath, [
      "browser",
      "identity",
      "worker"
    ], {
      env: commandEnv
    })).stdout);
    assert.deepEqual(asExistingUser.identity, {
      displayName: "kim",
      email: "",
      login: "kim",
      mode: "identity",
      name: "worker",
      selector: {
        type: "login",
        value: "kim"
      },
      userId: "fake-user-id",
      username: "kim"
    });

    await assert.rejects(
      execFileAsync(prepared.hostWrapperPath, [
        "browser",
        "identity",
        "missing"
      ], {
        env: commandEnv
      }),
      /The requested preview user does not exist\./u
    );
    const afterRejectedLogin = JSON.parse((await execFileAsync(
      prepared.hostWrapperPath,
      ["browser", "status"],
      { env: commandEnv }
    )).stdout);
    assert.deepEqual(afterRejectedLogin.applicationIdentity, {
      mode: "guest"
    });

    const asGuest = JSON.parse((await execFileAsync(prepared.hostWrapperPath, [
      "browser",
      "identity",
      "guest"
    ], {
      env: commandEnv
    })).stdout);
    assert.deepEqual(asGuest.identity, {
      mode: "guest"
    });
    assert.equal(selections.length, 4);
    assert.deepEqual(selections[0], {
      input: {
        identityName: "default",
        mode: "identity"
      },
      sessionId
    });
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("managed preview browser keeps its sign-in through a Preview restart, an idle exit and a reconnect, until reset", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-sign-in-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "browser-sign-in-session";
  let terminalId = "launch-terminal-1";
  const commandService = createReadyPreviewCommandService({
    previewUrl: "https://preview.example.test/home?vibe64_preview_token=sign-in-token",
    terminalId: () => terminalId,
    async selectPreviewIdentity() {
      return {
        grant: "grant:ada@example.com",
        ok: true,
        requestedIdentity: { mode: "identity", name: "admin", selector: { type: "email", value: "ada@example.com" } }
      };
    }
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    const prepared = await prepareAgentPreviewCommand({
      // Longer than the gap between this test's commands, so only the wait for it below ends the worker.
      browserIdleTimeoutMs: 3000,
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      wrapperHostDir: root
    });
    const env = { ...process.env, ...prepared.env };
    const signInPath = `${prepared.hostBrowserMetadataPath}.sign-in.json`;
    // The browser as one command finds it: the launch in its worker, the app cookies its context was created with
    // and holds now, its identity in status, and its worker.
    const browserView = async () => {
      const { result } = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
        env,
        input: `const names = (cookies = []) => cookies.map(({ name, value }) => name + "=" + value);
return {
  launchId: browser.launchId,
  restored: names(context.createdWith.storageState?.cookies),
  session: names((await context.storageState()).cookies)
};`
      })).stdout);
      const status = JSON.parse((await execFileAsync(prepared.hostWrapperPath, ["browser", "status"], { env })).stdout);
      return { pid: status.pid, view: { ...result, identity: status.applicationIdentity?.email ?? null } };
    };

    const signedIn = JSON.parse((await execFileAsync(prepared.hostWrapperPath, ["browser", "identity", "default"], {
      env
    })).stdout);
    assert.equal(signedIn.identity.email, "ada@example.com");
    const first = await browserView();

    // A Preview restart is a new instance: the same worker opens a new browser.
    terminalId = "launch-terminal-2";
    const afterRestart = await browserView();
    const keptMode = await stat(signInPath).then((kept) => kept.mode & 0o777, () => null);

    // Once idle, the worker exits; the next command starts another.
    await eventually(() => !processRunning(afterRestart.pid), "the idle browser worker exits", { timeoutMs: 15_000 });
    const afterIdleExit = await browserView();

    // The new instance's first navigation fails, so the wrapper reconnects: a new browser again.
    terminalId = "launch-terminal-3";
    await writeFile(fakeNavigationFailurePath(runtimeRoot), "");
    const afterReconnect = await browserView();

    await execFileAsync(prepared.hostWrapperPath, ["browser", "reset"], { env });
    const keptAfterReset = existsSync(signInPath);
    const afterReset = await browserView();

    const ada = ["app_session=ada@example.com"];
    assert.deepEqual({
      first: first.view,
      afterRestart: { ...afterRestart.view, sameWorker: afterRestart.pid === first.pid },
      keptMode,
      afterIdleExit: { ...afterIdleExit.view, newWorker: afterIdleExit.pid !== afterRestart.pid },
      afterReconnect: afterReconnect.view,
      keptAfterReset,
      afterReset: afterReset.view
    }, {
      first: { identity: "ada@example.com", launchId: 1, restored: [], session: ada },
      afterRestart: { identity: "ada@example.com", launchId: 2, restored: ada, session: ada, sameWorker: true },
      keptMode: 0o600,
      afterIdleExit: { identity: "ada@example.com", launchId: 1, restored: ada, session: ada, newWorker: true },
      // Launch 2 failed its navigation; launch 3 is the reconnect's.
      afterReconnect: { identity: "ada@example.com", launchId: 3, restored: ada, session: ada },
      keptAfterReset: false,
      afterReset: { identity: null, launchId: 4, restored: [], session: [] }
    });
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("managed browser identity returns from the app port to the real Preview proxy without a reset", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-origin-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "browser-origin-session";
  const directIdentityRequests = [];
  const selections = [];
  const app = http.createServer((request, response) => {
    if (request.url === PREVIEW_IDENTITY_CONTROL_PATH) {
      directIdentityRequests.push(request.url);
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(`<!doctype html><html><body>${request.headers.cookie?.includes("app_session=ada")
      ? "Signed in as Ada" : "Sign in"}</body></html>`);
  });
  // The proxy takes nothing of this computer's environment (its idle timeouts are its own defaults).
  const registry = createLaunchPreviewProxyRegistry({ env: {} });
  let commandService;
  try {
    await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
    const appOrigin = `http://127.0.0.1:${app.address().port}`;
    const previewAuth = {
      kind: APPLICATION_COMMAND_PREVIEW_AUTH_KIND,
      identityTypes: ["email"],
      projectScope: "project:browser-origin",
      secret: "a".repeat(64),
      sessionSourceRoot: root,
      sessionId,
      targetHref: `${appOrigin}/admin`,
      terminalSessionId: "launch-terminal"
    };
    const preview = await registry.ensure({
      ...previewAuth,
      previewAuth,
      async executePreviewIdentityCommand({ selection }) {
        selections.push(selection);
        const guest = selection.operation === "logout";
        return {
          ok: true,
          identity: guest ? null : { displayName: "Ada", email: "ada@example.com" },
          // App adapters clear both current and historical paths before login.
          setCookie: [
            ...["/", "/api"].flatMap((cookiePath) => ["app_session", "app_refresh"].map((name) =>
              `${name}=; Path=${cookiePath}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax`
            )),
            ...(guest ? [] : [
              "app_session=ada; Path=/; Max-Age=900; HttpOnly; SameSite=Lax",
              "app_refresh=fresh; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax"
            ])
          ]
        };
      }
    });
    commandService = createReadyPreviewCommandService({
      previewUrl: preview.href,
      async selectPreviewIdentity(_sessionId, input) {
        const selection = input.mode === "guest"
          ? { operation: "logout" }
          : { operation: "login-as", selector: { type: "email", value: "ada@example.com" } };
        return {
          ok: true,
          grant: createPreviewIdentityGrant(previewAuth, selection),
          requestedIdentity: { mode: input.mode, name: "admin", selector: selection.selector }
        };
      }
    });
    const { playwrightModule } = await createFakePlaywrightRuntime(runtimeRoot);
    const require = createRequire(import.meta.url);
    const playwrightPath = require.resolve("playwright");
    // The worker runs with the fake pack's PLAYWRIGHT_BROWSERS_PATH, so the pack holds the real Chromium it launches,
    // as a host's pack holds its browsers, linked from wherever this computer keeps it.
    const installedChromium = require("playwright").chromium.executablePath();
    // This test drives a real Chromium: a computer without it fails here, saying what is missing, never later at a link.
    assert.ok(existsSync(installedChromium), `This test launches a real Chromium and this computer's Playwright has none at ${installedChromium}: run npx playwright install chromium`);
    const chromiumFolder = installedChromium.split(path.sep).findLastIndex((part) => part.startsWith("chromium"));
    const browserFolder = installedChromium.split(path.sep).slice(0, chromiumFolder + 1).join(path.sep);
    const packBrowserFolder = path.join(runtimeRoot, "playwright", "browsers", path.basename(browserFolder));
    await symlink(browserFolder, packBrowserFolder);
    const executablePath = path.join(packBrowserFolder, path.relative(browserFolder, installedChromium));
    await writeFile(path.join(playwrightModule, "index.js"), `
const playwright = require(${JSON.stringify(playwrightPath)});
exports.chromium = { launch(options) {
  return playwright.chromium.launch({ ...options, executablePath: ${JSON.stringify(executablePath)} });
} };
exports.request = playwright.request;
`, "utf8");
    const prepared = await prepareAgentPreviewCommand({
      commandService, env: packEnv(runtimeRoot), sessionId,
      wrapperHostDir: path.join(root, "commands")
    });
    const env = { ...process.env, ...prepared.env };
    const navigationBack = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env,
      input: `await page.goto(preview.url);
return { text: await page.locator("body").innerText(), url: preview.url };`
    })).stdout);
    assert.equal(navigationBack.result.text, "Sign in");
    assert.equal(new URL(navigationBack.result.url).searchParams.has("vibe64_preview_token"), false);
    await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env,
      input: `await page.evaluate(() => sessionStorage.setItem("retained", "same browser"));
await page.goto(${JSON.stringify(`${appOrigin}/auth/login`)});`
    });
    const navigation = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env, input: 'return { managed: new URL(preview.url).origin, current: new URL(page.url()).origin };'
    })).stdout);
    assert.equal(navigation.result.managed, new URL(preview.href).origin);
    assert.equal(navigation.result.current, appOrigin);
    const identity = JSON.parse((await execFileAsync(prepared.hostWrapperPath, ["browser", "identity", "admin"], { env })).stdout);
    assert.equal(identity.identity.email, "ada@example.com");
    assert.equal(new URL(identity.url).origin, new URL(preview.href).origin);
    const authenticated = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env,
      input: `return {
        text: await page.locator("body").innerText(),
        retained: await page.evaluate(() => sessionStorage.getItem("retained")),
        cookies: (await context.cookies()).filter(({ name }) => name.startsWith("app_"))
          .map(({ name, value, path }) => ({ name, value, path }))
      };`
    })).stdout);
    assert.deepEqual(authenticated.result, {
      text: "Signed in as Ada", retained: "same browser",
      cookies: [
        { name: "app_session", value: "ada", path: "/" },
        { name: "app_refresh", value: "fresh", path: "/" }
      ]
    });
    assert.deepEqual(directIdentityRequests, []);

    // Selecting on the managed origin must preserve the page's current route.
    await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env,
      input: 'await page.goto(new URL("/bookings/162?tab=details", page.url()).href);'
    });
    const guest = JSON.parse((await execFileAsync(prepared.hostWrapperPath, ["browser", "identity", "guest"], { env })).stdout);
    assert.deepEqual(guest.identity, { mode: "guest" });
    assert.equal(new URL(guest.url).pathname, "/bookings/162");
    assert.equal(new URL(guest.url).search, "?tab=details");
    const signedOut = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env, input: `return {
        text: await page.locator("body").innerText(),
        cookies: (await context.cookies()).filter(({ name }) => name.startsWith("app_"))
      };`
    })).stdout);
    assert.deepEqual(signedOut.result, { text: "Sign in", cookies: [] });
    assert.deepEqual(selections.map(({ operation }) => operation), ["login-as", "logout"]);
  } finally {
    await commandService?.closeAllForSession(sessionId);
    await registry.closeAll();
    await new Promise((resolve) => app.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("managed preview writes authenticated Playwright state without changing the interactive browser identity", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-storage-state-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const previewUrl = "https://preview.example.test/home?vibe64_preview_token=identity-token";
  const sessionId = "browser-storage-state-session";
  const outputPath = path.join(root, "playwright", "storage-state.json");
  const commandService = createReadyPreviewCommandService({
    previewUrl,
    async selectPreviewIdentity(receivedSessionId, input) {
      assert.equal(receivedSessionId, sessionId);
      assert.equal(input.mode, "identity");
      assert.equal(input.identityName, "default");
      return {
        grant: "grant:ada@example.com",
        ok: true,
        requestedIdentity: {
          mode: "identity",
          name: "admin",
          selector: {
            type: "email",
            value: "ada@example.com"
          }
        }
      };
    }
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    await mkdir(path.dirname(outputPath), {
      recursive: true
    });
    const prepared = await prepareAgentPreviewCommand({
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      wrapperHostDir: path.join(root, "commands")
    });
    const commandEnv = {
      ...process.env,
      ...prepared.env
    };

    const written = JSON.parse((await execFileAsync(prepared.hostWrapperPath, [
      "browser",
      "storage-state",
      "default",
      "--output",
      outputPath
    ], {
      env: commandEnv
    })).stdout);

    assert.deepEqual(written, {
      outputPath
    });
    assert.deepEqual(JSON.parse(await readFile(outputPath, "utf8")), {
      cookies: [{
        domain: "preview.example.test",
        expires: -1,
        httpOnly: true,
        name: "app_session",
        path: "/",
        sameSite: "Lax",
        secure: true,
        value: "ada@example.com"
      }],
      origins: []
    });
    assert.equal((await stat(outputPath)).mode & 0o777, 0o600);

    const browserStatus = JSON.parse((await execFileAsync(
      prepared.hostWrapperPath,
      ["browser", "status"],
      { env: commandEnv }
    )).stdout);
    assert.equal(browserStatus.applicationIdentity, null);
    assert.equal(browserStatus.started, false);
    assert.equal(browserStatus.browserProcessGroupCount, 0);
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

// Tickets 112 and PR-7FQXRXFY, 22 Dec 2026: a browser-test run started right after Preview switched to its test target
// ended with "apiRequestContext.get: socket hang up ... Project tests were not started", every time with two workers:
// the sign-in's first GET of the Preview's address came while it did not answer yet. Each worker's sign-in waits for
// the address to answer, as long as a server takes to come up, and then signs in.
test("each worker's sign-in waits for a Preview address that hangs up at first, then writes its state", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-storage-hangup-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "browser-storage-hangup-session";
  const commandService = createReadyPreviewCommandService({
    previewUrl: "https://preview.example.test/home?vibe64_preview_token=identity-token",
    async selectPreviewIdentity() {
      return { grant: "grant:ada@example.com", ok: true, requestedIdentity: { mode: "identity", name: "admin" } };
    }
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    await writeFile(fakePreviewHangupsPath(runtimeRoot), "4");
    const prepared = await prepareAgentPreviewCommand({
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      wrapperHostDir: path.join(root, "commands")
    });
    const commandEnv = { ...process.env, ...prepared.env };
    const outputs = [0, 1].map((worker) => path.join(root, `storage-state-${worker}.json`));
    await Promise.all(outputs.map((outputPath, worker) => execFileAsync(prepared.hostWrapperPath, [
      "browser", "storage-state", "default", "--output", outputPath, ...(worker ? ["--worker", String(worker)] : [])
    ], { env: commandEnv })));
    for (const outputPath of outputs) {
      assert.equal(JSON.parse(await readFile(outputPath, "utf8")).cookies[0].value, "ada@example.com", outputPath);
    }
    assert.equal(await readFile(fakePreviewHangupsPath(runtimeRoot), "utf8"), "0", "every hang-up was waited out");
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});

test("Playwright state preserves host and application cookies without starting Chromium", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-request-state-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "request-state-session";
  const outputPath = path.join(root, "storage-state.json");
  const requests = [];
  let invalidExchangeStatus = null;
  const server = http.createServer(async (request, response) => {
    requests.push([request.method, request.url]);
    if (request.method === "GET") {
      response.writeHead(401, { "Set-Cookie": "preview_session=host; Path=/; HttpOnly" });
      response.end('<script src="/must-not-load.js"></script>');
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    if (invalidExchangeStatus !== null) {
      response.writeHead(invalidExchangeStatus, { "Content-Type": "text/html" });
      response.end("<html>Unexpected application page with private details</html>");
      return;
    }
    const authorized = request.url === PREVIEW_IDENTITY_CONTROL_PATH &&
      request.headers.cookie?.includes("preview_session=host") &&
      JSON.parse(body).grant === "request-state-grant";
    response.writeHead(authorized ? 200 : 403, {
      "Content-Type": "application/json",
      ...(authorized ? { "Set-Cookie": "app_session=ada; Path=/; HttpOnly; SameSite=Lax" } : {})
    });
    response.end(JSON.stringify({ ok: authorized }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previewUrl = `http://127.0.0.1:${server.address().port}/home?vibe64_preview_token=test`;
  const commandService = createReadyPreviewCommandService({
    previewUrl,
    async selectPreviewIdentity() {
      return { ok: true, grant: "request-state-grant", requestedIdentity: { mode: "identity" } };
    }
  });
  try {
    const { playwrightModule } = await createFakePlaywrightRuntime(runtimeRoot);
    const playwrightPath = createRequire(import.meta.url).resolve("playwright");
    await writeFile(path.join(playwrightModule, "index.js"), `
exports.request = require(${JSON.stringify(playwrightPath)}).request;
exports.chromium = { launch() { throw new Error("Storage state must not start Chromium."); } };
`, "utf8");
    const prepared = await prepareAgentPreviewCommand({
      commandService, env: packEnv(runtimeRoot), sessionId,
      wrapperHostDir: path.join(root, "commands")
    });
    await execFileAsync(prepared.hostWrapperPath, ["browser", "storage-state", "default", "--output", outputPath], {
      env: { ...process.env, ...prepared.env }
    });
    const state = JSON.parse(await readFile(outputPath, "utf8"));
    assert.deepEqual(state.cookies.map(({ name, value, httpOnly }) => ({ name, value, httpOnly })), [
      { name: "preview_session", value: "host", httpOnly: true },
      { name: "app_session", value: "ada", httpOnly: true }
    ]);
    // The first GET waits for the Preview to answer before the grant is asked for; the sign-in's own GET sets its cookie.
    assert.deepEqual(requests, [
      ["GET", "/home?vibe64_preview_token=test"],
      ["GET", "/home?vibe64_preview_token=test"],
      ["POST", PREVIEW_IDENTITY_CONTROL_PATH]
    ]);
    assert.deepEqual(state.origins, []);
    for (const status of [404, 200]) {
      invalidExchangeStatus = status;
      await assert.rejects(
        execFileAsync(prepared.hostWrapperPath, ["browser", "storage-state", "default", "--output", outputPath], {
          env: { ...process.env, ...prepared.env }
        }),
        (error) => {
          assert.ok(error.stderr.includes(`Preview identity exchange failed (HTTP ${status}).`));
          assert.doesNotMatch(error.stderr, /private details|request-state-grant/u);
          return true;
        }
      );
      assert.deepEqual(JSON.parse(await readFile(outputPath, "utf8")), state);
    }
  } finally {
    await commandService.closeAllForSession(sessionId);
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("agent preview wrapper captures the authenticated page from a long workspace path", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-screenshot-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const blockedPlaywright = path.join(root, "guard-bin", "playwright");
  const outputPath = path.join(root, "current page.png");
  const previewUrl = "https://preview.example.test/home?vibe64_preview_token=private-token";
  const sessionId = "screenshot-wrapper-session";
  const commandService = createReadyPreviewCommandService({
    previewUrl,
    terminalId: () => "launch-terminal-screenshot"
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    await mkdir(path.dirname(blockedPlaywright), {
      recursive: true
    });
    await writeFile(blockedPlaywright, "#!/bin/sh\nexit 99\n", "utf8");
    await chmod(blockedPlaywright, 0o755);

    const prepared = await prepareAgentPreviewCommand({
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      wrapperHostDir: path.join(root, "workspace-path-".repeat(8), "wrappers")
    });

    const executed = await execFileAsync(prepared.hostWrapperPath, [
      "screenshot",
      "--output",
      outputPath
    ], {
      env: {
        ...process.env,
        ...prepared.env,
        PATH: `${path.dirname(blockedPlaywright)}:${process.env.PATH}`
      }
    });

    const capture = JSON.parse(executed.stdout);
    assert.equal(capture.outputPath, outputPath);
    assert.equal(
      capture.sha256,
      crypto.createHash("sha256").update(FAKE_SCREENSHOT_BYTES).digest("hex")
    );
    assert.equal(capture.byteLength, FAKE_SCREENSHOT_BYTES.length);
    assert.equal(capture.width, 2);
    assert.equal(capture.height, 2);
    assert.equal(capture.totalPixels, 4);
    assert.equal(capture.sampledPixels, 4);
    assert.equal(capture.samplingStep, 1);
    assert.equal(capture.luminance, 0.75);
    assert.equal(capture.darkPixelThreshold, 0.1);
    assert.equal(capture.darkPixelPercentage, 25);
    assert.equal(capture.title, "Fake preview");
    assert.equal(capture.domTextSummary, "Home Ready Core services are available.");
    assert.equal(capture.domTextLength, 39);
    assert.match(capture.url, /^https:\/\/preview\.example\.test\/home\?/u);
    assert.match(capture.url, /vibe64_preview_token=%5Bredacted%5D/u);
    assert.equal(Number.isNaN(Date.parse(capture.capturedAt)), false);
    assert.doesNotMatch(executed.stdout, /private-token/u);
    assert.equal(executed.stderr, "");
    assert.deepEqual(await readFile(outputPath), FAKE_SCREENSHOT_BYTES);

    await assert.rejects(
      execFileAsync(prepared.hostWrapperPath, [
        "screenshot",
        "--output",
        outputPath
      ], {
        env: {
          ...process.env,
          ...prepared.env
        }
      }),
      (error) => {
        assert.match(error.stderr, /screenshot path already exists/u);
        // The refusal is one sentence, not the worker's internal frames.
        assert.doesNotMatch(error.stderr, /\n\s+at /u);
        return true;
      }
    );
    assert.deepEqual(await readFile(outputPath), FAKE_SCREENSHOT_BYTES);

    const automaticCaptures = [];
    for (let index = 0; index < 2; index += 1) {
      const automatic = await execFileAsync(prepared.hostWrapperPath, [
        "screenshot"
      ], {
        env: {
          ...process.env,
          ...prepared.env,
          TMPDIR: root
        }
      });
      automaticCaptures.push(JSON.parse(automatic.stdout));
    }
    assert.notEqual(automaticCaptures[0].outputPath, automaticCaptures[1].outputPath);
    for (const automaticCapture of automaticCaptures) {
      assert.equal(path.dirname(automaticCapture.outputPath), root);
      assert.match(
        path.basename(automaticCapture.outputPath),
        /^vibe64-page-screenshot-wrapper-session-.+-[a-f0-9]{12}\.png$/u
      );
      assert.equal(automaticCapture.sha256, capture.sha256);
      assert.deepEqual(await readFile(automaticCapture.outputPath), FAKE_SCREENSHOT_BYTES);
    }
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("managed preview browser inspects auxiliary localhost apps and recovers killed processes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-browser-recovery-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const previewUrl = "https://preview.example.test/app?vibe64_preview_token=recovery-token";
  const sessionId = "browser-recovery-session";
  let terminalId = "launch-terminal-1";
  const commandService = createReadyPreviewCommandService({
    previewUrl,
    terminalId: () => terminalId
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    const prepared = await prepareAgentPreviewCommand({
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      wrapperHostDir: root
    });
    const commandEnv = {
      ...process.env,
      ...prepared.env
    };
    const evalCode = "state.count = (state.count || 0) + 1; return { childPid: browser.childPid, count: state.count, launchId: browser.launchId };";

    const first = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env: commandEnv,
      input: evalCode
    })).stdout);
    const firstMetadata = JSON.parse(await readFile(prepared.hostBrowserMetadataPath, "utf8"));
    assert.deepEqual(firstMetadata.browserProcessGroups, [{
      groupId: first.result.childPid,
      startTimeTicks: firstMetadata.browserProcessGroups[0].startTimeTicks
    }]);
    assert.deepEqual(first.result, {
      childPid: first.result.childPid,
      count: 1,
      launchId: 1
    });

    const second = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env: commandEnv,
      input: evalCode
    })).stdout);
    assert.deepEqual(second.result, {
      childPid: first.result.childPid,
      count: 2,
      launchId: 1
    });

    const auxiliaryUrl = "http://127.0.0.1:8181/view-jobs/11514";
    const auxiliaryPage = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env: commandEnv,
      input: `await page.goto(${JSON.stringify(auxiliaryUrl)}, { waitUntil: "load" }); return page.url();`
    })).stdout);
    assert.equal(auxiliaryPage.result, auxiliaryUrl);
    assert.equal(auxiliaryPage.url, auxiliaryUrl);

    process.kill(firstMetadata.pid, "SIGKILL");
    await eventually(() => !processRunning(firstMetadata.pid), "the killed browser worker has exited");
    const afterWorkerKill = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env: commandEnv,
      input: evalCode
    })).stdout);
    const recoveredMetadata = JSON.parse(await readFile(prepared.hostBrowserMetadataPath, "utf8"));
    assert.notEqual(recoveredMetadata.pid, firstMetadata.pid);
    assert.equal(processRunning(first.result.childPid), false);
    assert.deepEqual(afterWorkerKill.result, {
      childPid: afterWorkerKill.result.childPid,
      count: 1,
      launchId: 1
    });

    terminalId = "launch-terminal-2";
    const afterPreviewKill = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env: commandEnv,
      input: evalCode
    })).stdout);
    assert.deepEqual(afterPreviewKill.result, {
      childPid: afterPreviewKill.result.childPid,
      count: 2,
      launchId: 2
    });
    assert.notEqual(afterPreviewKill.result.childPid, afterWorkerKill.result.childPid);
    assert.equal(processRunning(afterWorkerKill.result.childPid), false);
    const status = JSON.parse((await execFileAsync(prepared.hostWrapperPath, ["browser", "status"], {
      env: commandEnv
    })).stdout);
    assert.equal(status.previewInstance, "dev:launch-terminal-2");
    assert.equal(status.running, true);

    process.kill(recoveredMetadata.pid, "SIGKILL");
    await eventually(() => !processRunning(recoveredMetadata.pid), "the killed browser worker has exited");
    assert.equal(processRunning(afterPreviewKill.result.childPid), true);
    await commandService.closeAllForSession(sessionId);
    for (let attempt = 0; attempt < 20 && processRunning(recoveredMetadata.pid); attempt += 1) {
      await wait(25);
    }
    assert.equal(processRunning(recoveredMetadata.pid), false);
    assert.equal(processRunning(afterPreviewKill.result.childPid), false);
    await assert.rejects(stat(prepared.hostBrowserSocketPath), {
      code: "ENOENT"
    });
    await assert.rejects(stat(prepared.hostBrowserMetadataPath), {
      code: "ENOENT"
    });
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("managed preview browser recovers a stale ownership record through its session owner", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-stale-owner-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "stale-browser-session";
  const selectors = [];
  const commandService = createReadyPreviewCommandService({
    previewUrl: "https://preview.example.test/recovered",
    async stopOwnedExecutions(selector) {
      selectors.push(selector);
      return { ok: true, scopeEmpty: true, supported: true };
    }
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    const prepared = await prepareAgentPreviewCommand({
      commandService,
      env: packEnv(runtimeRoot),
      project: { slug: "browser-project" },
      sessionId,
      wrapperHostDir: root
    });
    await writeFile(prepared.hostBrowserMetadataPath, JSON.stringify({
      executionId: "foreign-execution-must-not-be-stopped",
      signature: "previous-service-token"
    }));
    const results = await Promise.all(Array.from({ length: 3 }, async () => {
      const result = await execFileAsync(prepared.hostWrapperPath, ["browser", "ensure"], {
        env: { ...process.env, ...prepared.env }
      });
      return JSON.parse(result.stdout);
    }));
    const [result] = results;
    assert.equal(result.started, true);
    assert.equal(new Set(results.map((entry) => entry.pid)).size, 1);
    assert.deepEqual(selectors, [{
      kind: "browser",
      ownerId: sessionId,
      projectSlug: "browser-project",
      sessionId
    }]);
    const metadata = JSON.parse(await readFile(prepared.hostBrowserMetadataPath, "utf8"));
    assert.equal(metadata.pid, result.pid);
    assert.notEqual(metadata.executionId, "foreign-execution-must-not-be-stopped");
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});

test("managed preview browser can retry recovery after cleanup fails", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-retry-cleanup-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "retry-browser-session";
  let scopeEmpty = false;
  const commandService = createReadyPreviewCommandService({
    previewUrl: "https://preview.example.test/retry",
    async stopOwnedExecutions() {
      return { supported: true, scopeEmpty };
    }
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    const prepared = await prepareAgentPreviewCommand({
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      wrapperHostDir: root
    });
    await writeFile(prepared.hostBrowserMetadataPath, "stale state");
    const env = { ...process.env, ...prepared.env };
    await assert.rejects(
      execFileAsync(prepared.hostWrapperPath, ["browser", "ensure"], { env }),
      /no valid execution ownership record/u
    );
    scopeEmpty = true;
    const result = await execFileAsync(prepared.hostWrapperPath, ["browser", "ensure"], { env });
    assert.equal(JSON.parse(result.stdout).started, true);
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});

test("closing a session whose browser does not drain fails, says why, and keeps the worker for the next close", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-undrained-"));
  const sessionId = "undrained-browser-session";
  let scopeEmpty = false;
  let cleanups = 0;
  const commandService = createReadyPreviewCommandService({
    previewUrl: "https://preview.example.test/undrained",
    async stopOwnedExecutions() {
      cleanups += 1;
      return { supported: true, scopeEmpty };
    }
  });
  try {
    // A worker of an earlier editor left its metadata: only its session owner's cleanup can prove it gone.
    const metadataPath = path.join(root, "browser.json");
    await writeFile(metadataPath, "stale state");
    commandService.registerBrowserWorker(sessionId, {
      metadataPath,
      project: { slug: "shop" },
      socketPath: path.join(root, "browser.sock"),
      token: "generation-1"
    });
    const refused = await commandService.closeAllForSession(sessionId);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "vibe64_execution_cleanup_required");
    assert.equal(refused.closed, 0, "a worker that did not stop is not counted as closed");
    scopeEmpty = true;
    assert.deepEqual(await commandService.closeAllForSession(sessionId), { closed: 1, ok: true });
    assert.equal(cleanups, 2, "the next close stops the worker the first could not");
    assert.deepEqual(await commandService.closeAllForSession(sessionId), { closed: 0, ok: true });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("stopping a browser worker keeps every retired generation it could not stop yet, for the next stop", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-retired-"));
  const generation = (name) => ({
    executionId: `${name}-execution`,
    metadataPath: path.join(root, `${name}.json`),
    sessionId: "retired-browser-session",
    socketPath: path.join(root, `${name}.sock`),
    token: name
  });
  const stopped = [];
  let failing = "second-execution";
  const stopExecution = async (executionId) => {
    stopped.push(executionId);
    return executionId === failing ? { error: `${executionId} still runs.`, scopeEmpty: false } : { scopeEmpty: true };
  };
  const stopOwnedExecutions = async () => assert.fail("every generation has its own execution");
  try {
    const descriptor = {
      ...generation("current"),
      retiredDescriptors: [generation("first"), generation("second"), generation("third")]
    };
    const refused = await stopRegisteredBrowserWorker(descriptor, { stopExecution, stopOwnedExecutions });
    assert.equal(refused.code, "vibe64_execution_cleanup_required");
    assert.deepEqual(stopped, ["first-execution", "second-execution"]);
    failing = "";
    stopped.length = 0;
    assert.equal((await stopRegisteredBrowserWorker(descriptor, { stopExecution, stopOwnedExecutions })).ok, true);
    assert.deepEqual(stopped, ["second-execution", "third-execution", "current-execution"],
      "the generations after the one that failed are still stopped");
    assert.deepEqual(descriptor.retiredDescriptors, []);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("managed preview browser preserves stale files when owner cleanup is unproven", async () => {
  for (const proof of [{ supported: false, scopeEmpty: true }, { supported: true, scopeEmpty: false }]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-unproven-"));
    const sessionId = "unproven-browser-session";
    let starts = 0;
    const commandService = createReadyPreviewCommandService({
      previewUrl: "https://preview.example.test/blocked",
      async runManagedCommand() {
        starts += 1;
        throw new Error("Must not start a replacement.");
      },
      async stopOwnedExecutions() {
        return proof;
      }
    });
    try {
      const prepared = await prepareAgentPreviewCommand({ env: process.env, commandService, sessionId, wrapperHostDir: root });
      await writeFile(prepared.hostBrowserMetadataPath, "invalid metadata");
      await assert.rejects(execFileAsync(prepared.hostWrapperPath, ["browser", "ensure"], {
        env: { ...process.env, ...prepared.env }
      }), /no valid execution ownership record/u);
      assert.equal(starts, 0);
      assert.equal(await readFile(prepared.hostBrowserMetadataPath, "utf8"), "invalid metadata");
    } finally {
      await commandService.closeAllForSession(sessionId);
      await rm(root, { force: true, recursive: true });
    }
  }
});

test("managed preview browser does not replace an unrelated listener after owner cleanup", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-foreign-listener-"));
  const sessionId = "foreign-listener-session";
  const listener = http.createServer((request, response) => {
    response.writeHead(403);
    response.end("unrelated listener");
  });
  let starts = 0;
  const commandService = createReadyPreviewCommandService({
    previewUrl: "https://preview.example.test/blocked",
    async runManagedCommand() {
      starts += 1;
      throw new Error("Must not start a replacement.");
    },
    async stopOwnedExecutions() {
      return { supported: true, scopeEmpty: true };
    }
  });
  try {
    const prepared = await prepareAgentPreviewCommand({ env: process.env, commandService, sessionId, wrapperHostDir: root });
    await new Promise((resolve) => listener.listen(prepared.hostBrowserSocketPath, resolve));
    await writeFile(prepared.hostBrowserMetadataPath, "unrelated metadata");
    await assert.rejects(execFileAsync(prepared.hostWrapperPath, ["browser", "ensure"], {
      env: { ...process.env, ...prepared.env }
    }), /unverified listener/u);
    assert.equal(starts, 0);
    assert.equal(listener.listening, true);
    assert.equal((await stat(prepared.hostBrowserSocketPath)).isSocket(), true);
    assert.equal(await readFile(prepared.hostBrowserMetadataPath, "utf8"), "unrelated metadata");
  } finally {
    await new Promise((resolve) => listener.close(resolve));
    await commandService.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});

test("managed preview browser drains the previous control generation before replacement", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-browser-upgrade-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "browser-upgrade-session";
  const commandService = createReadyPreviewCommandService({
    previewUrl: "https://preview.example.test/upgrade?vibe64_preview_token=upgrade-token"
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    const preparationOptions = {
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      wrapperHostDir: root
    };
    const prepared = await prepareAgentPreviewCommand(preparationOptions);
    const firstCommandEnv = {
      ...process.env,
      ...prepared.env
    };
    const currentContractVersion = prepared.env[VIBE64_AGENT_PREVIEW_COMMAND_CONTRACT_VERSION_ENV];
    const firstGeneration = prepared.controlGenerationId;
    const firstBrowser = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env: firstCommandEnv,
      input: "return { childPid: browser.childPid };"
    })).stdout);
    const firstMetadata = JSON.parse(await readFile(prepared.hostBrowserMetadataPath, "utf8"));
    assert.equal(firstMetadata.contractVersion, currentContractVersion);

    await commandService.releaseControlForSession(sessionId);
    assert.equal(processRunning(firstMetadata.pid), false);
    assert.equal(processRunning(firstBrowser.result.childPid), false);

    const replacement = await prepareAgentPreviewCommand(preparationOptions);
    assert.notEqual(replacement.controlGenerationId, firstGeneration);
    const replacementEnv = {
      ...process.env,
      ...replacement.env
    };
    const currentStatus = JSON.parse((await execFileAsync(prepared.hostWrapperPath, ["browser", "ensure"], {
      env: replacementEnv
    })).stdout);
    const currentMetadata = JSON.parse(await readFile(prepared.hostBrowserMetadataPath, "utf8"));
    assert.equal(currentStatus.contractVersion, currentContractVersion);
    assert.equal(currentMetadata.contractVersion, currentContractVersion);
    assert.notEqual(currentMetadata.pid, firstMetadata.pid);
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("managed preview browser exits after idle expiry and loss of its Vibe64 control lease", async () => {
  for (const mode of ["idle", "control-loss"]) {
    const root = await mkdtemp(path.join(os.tmpdir(), `vibe64-preview-browser-${mode}-`));
    const runtimeRoot = path.join(root, "runtime-packs");
    const sessionId = `browser-${mode}-session`;
    const commandService = createReadyPreviewCommandService({
      previewUrl: "https://preview.example.test/lease?vibe64_preview_token=lease-token"
    });
    try {
      await createFakePlaywrightRuntime(runtimeRoot);
      const prepared = await prepareAgentPreviewCommand({
        browserControlHealthFailureLimit: 2,
        browserControlHealthIntervalMs: 30,
        // The idle period starts when the worker starts, so it must outlast
        // the wrapper's start-up handshake before the first command.
        browserIdleTimeoutMs: mode === "idle" ? 1000 : 10_000,
        commandService,
        env: packEnv(runtimeRoot),
        sessionId,
        wrapperHostDir: root
      });
      const ensured = JSON.parse((await execFileAsync(prepared.hostWrapperPath, ["browser", "ensure"], {
        env: {
          ...process.env,
          ...prepared.env
        }
      })).stdout);
      if (mode === "control-loss") {
        await commandService.releaseControlForSession(sessionId);
      }
      for (let attempt = 0; attempt < 200 && processRunning(ensured.pid); attempt += 1) {
        await wait(25);
      }
      assert.equal(processRunning(ensured.pid), false, `${mode} worker should exit`);
      await assert.rejects(stat(prepared.hostBrowserMetadataPath), {
        code: "ENOENT"
      });
    } finally {
      await commandService.closeAllForSession(sessionId);
      await rm(root, {
        force: true,
        recursive: true
      });
    }
  }
});

async function waitForProcessState(pid, state, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (processState(pid) !== state && Date.now() < deadline) {
    await wait(25);
  }
  return processState(pid);
}

test("managed preview browser keeps running briefly after a command, then stops until the next one", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-browser-stopped-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "browser-stopped-session";
  const commandService = createReadyPreviewCommandService({
    previewUrl: "https://preview.example.test/stopped?vibe64_preview_token=stopped-token"
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    const prepared = await prepareAgentPreviewCommand({
      browserSuspendAfterMs: 1500,
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      wrapperHostDir: root
    });
    const commandEnv = {
      ...process.env,
      ...prepared.env
    };
    const evalCode = "state.count = (state.count || 0) + 1; " +
      "return { childPid: browser.childPid, count: state.count, during: browser.processState() };";

    const first = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env: commandEnv,
      input: evalCode
    })).stdout);
    assert.notEqual(first.result.during, "T");
    // A short wait outside the browser still finds the page running.
    assert.notEqual(processState(first.result.childPid), "T", "the browser keeps running after its command");
    assert.equal(await waitForProcessState(first.result.childPid, "T"), "T", "the browser stops once the grace period passes");

    // Status reads the worker without running its browser.
    const status = JSON.parse((await execFileAsync(prepared.hostWrapperPath, ["browser", "status"], {
      env: commandEnv
    })).stdout);
    assert.equal(status.running, true);
    assert.equal(processState(first.result.childPid), "T");

    const second = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env: commandEnv,
      input: evalCode
    })).stdout);
    assert.equal(second.result.childPid, first.result.childPid);
    assert.equal(second.result.count, 2);
    assert.notEqual(second.result.during, "T");
    assert.notEqual(processState(first.result.childPid), "T");
    assert.equal(await waitForProcessState(first.result.childPid, "T"), "T");

    // A worker lost while its browser is stopped leaves that browser stopped;
    // session cleanup still ends it at once rather than waiting for SIGKILL.
    const metadata = JSON.parse(await readFile(prepared.hostBrowserMetadataPath, "utf8"));
    process.kill(metadata.pid, "SIGKILL");
    for (let attempt = 0; attempt < 40 && processRunning(metadata.pid); attempt += 1) {
      await wait(25);
    }
    await commandService.closeAllForSession(sessionId);
    assert.equal(processRunning(first.result.childPid), false);
    // Continued for its SIGTERM, it ended on that, not on the SIGKILL a drain sends after 3 s.
    assert.equal(
      await readFile(path.join(fakeBrowserSignalsRoot(runtimeRoot), String(first.result.childPid)), "utf8"),
      "SIGTERM",
      "a stopped browser drains on SIGTERM"
    );
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("managed preview browser idles out after its last command ends, never during one", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-browser-idle-end-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "browser-idle-end-session";
  const commandService = createReadyPreviewCommandService({
    previewUrl: "https://preview.example.test/idle?vibe64_preview_token=idle-token"
  });
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    const prepared = await prepareAgentPreviewCommand({
      browserIdleTimeoutMs: 2000,
      // The browser is stopped when the idle period ends, so closing it must
      // continue it first.
      browserSuspendAfterMs: 500,
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      wrapperHostDir: root
    });
    const commandEnv = {
      ...process.env,
      ...prepared.env
    };
    // jskit-test: fixed-wait - the run time of the browser command this test sends (4.5 s, past the 2 s idle period), which the idle timer must not cut short
    const evalCode = (delayMs) => `await new Promise((resolve) => setTimeout(resolve, ${delayMs})); ` +
      "state.count = (state.count || 0) + 1; return { childPid: browser.childPid, count: state.count };";

    // One command runs longer than the idle period.
    const first = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env: commandEnv,
      input: evalCode(4500)
    })).stdout);
    const metadata = JSON.parse(await readFile(prepared.hostBrowserMetadataPath, "utf8"));
    const second = JSON.parse((await execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env: commandEnv,
      input: evalCode(0)
    })).stdout);
    assert.equal(second.result.count, 2, "the long command did not expire the browser");
    assert.equal(second.result.childPid, first.result.childPid);
    assert.equal(JSON.parse(await readFile(prepared.hostBrowserMetadataPath, "utf8")).pid, metadata.pid);

    // Status probes are not use: without further commands the worker and its
    // stopped browser exit once the idle period passes.
    const idleDeadline = Date.now() + 8000;
    while (processRunning(metadata.pid) && Date.now() < idleDeadline) {
      await execFileAsync(prepared.hostWrapperPath, ["browser", "status"], {
        env: commandEnv
      });
      await wait(100);
    }
    assert.equal(processRunning(metadata.pid), false, "the idle worker exits");
    assert.equal(processRunning(first.result.childPid), false, "the idle worker closes its browser");
    await assert.rejects(stat(prepared.hostBrowserMetadataPath), {
      code: "ENOENT"
    });
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

// A wrapper and the editor's browser start each read a worker's status with a 2 s limit, and start a new worker when it
// gives none: a status queued behind a long command (an eval that waits, a sign-in waiting for its Preview) read as a
// worker that had gone, and the next browser command restarted it, killing the first command's work.
test("a browser worker running a long command still answers status at once", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-browser-busy-"));
  const runtimeRoot = path.join(root, "runtime-packs");
  const sessionId = "browser-busy-status-session";
  const commandService = createReadyPreviewCommandService({
    previewUrl: "https://preview.example.test/busy?vibe64_preview_token=busy-token"
  });
  // The long command waits for this server's answer, which the test gives once status has answered.
  let arrived;
  const arrival = new Promise((resolve) => { arrived = resolve; });
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  const gate = http.createServer((request, response) => {
    arrived();
    void released.then(() => response.end("released"));
  });
  await new Promise((resolve) => gate.listen(0, "127.0.0.1", resolve));
  let first = Promise.resolve();
  try {
    await createFakePlaywrightRuntime(runtimeRoot);
    const prepared = await prepareAgentPreviewCommand({
      commandService,
      env: packEnv(runtimeRoot),
      sessionId,
      wrapperHostDir: root
    });
    const commandEnv = { ...process.env, ...prepared.env };
    const gateUrl = `http://127.0.0.1:${gate.address().port}/hold`;
    first = execWithInput(prepared.hostWrapperPath, ["browser", "eval"], {
      env: commandEnv,
      input: `const answer = await fetch(${JSON.stringify(gateUrl)}); return { text: await answer.text() };`
    });
    await arrival;
    const metadata = JSON.parse(await readFile(prepared.hostBrowserMetadataPath, "utf8"));
    const status = JSON.parse((await execFileAsync(prepared.hostWrapperPath, ["browser", "status"], {
      env: commandEnv
    })).stdout);
    assert.equal(status.running, true, "a worker running a command answers status");
    assert.equal(status.pid, metadata.pid);
    release();
    assert.equal(JSON.parse((await first).stdout).result.text, "released", "the long command finished in the same worker");
    assert.equal(JSON.parse(await readFile(prepared.hostBrowserMetadataPath, "utf8")).pid, metadata.pid);
  } finally {
    release();
    await first.catch(() => null);
    gate.closeAllConnections();
    await new Promise((resolve) => gate.close(resolve));
    await commandService.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});

test("agent preview command preparation does not rewrite an unchanged wrapper file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-command-"));
  try {
    const options = {
      commandService: { logger: silentLogger,
        registerBrowserWorker() {},
        async run() {
          return {
            exitCode: 0,
            ok: true,
            stdout: ""
          };
        }
      },
      env: process.env,
      sessionId: "idempotent-wrapper-session",
      wrapperHostDir: root
    };
    const first = await prepareAgentPreviewCommand(options);
    const firstStat = await stat(first.hostWrapperPath);
    const second = await prepareAgentPreviewCommand(options);
    const secondStat = await stat(second.hostWrapperPath);

    assert.equal(second.hostWrapperPath, first.hostWrapperPath);
    assert.equal(secondStat.mtimeMs, firstStat.mtimeMs);
  } finally {
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

test("agent preview preparation repairs one missing cached socket and fences its old generation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-command-repair-"));
  const sessionId = "preview-repair-session";
  const commandService = createReadyPreviewCommandService({
    previewUrl: "https://preview.example.test/repair"
  });
  try {
    const options = {
      commandService,
      env: process.env,
      sessionId,
      wrapperHostDir: root
    };
    const first = await prepareAgentPreviewCommand(options);
    await rm(first.hostSocketPath, { force: true });

    const [left, right] = await Promise.all([
      prepareAgentPreviewCommand(options),
      prepareAgentPreviewCommand(options)
    ]);

    assert.notEqual(left.controlGenerationId, first.controlGenerationId);
    assert.equal(right.controlGenerationId, left.controlGenerationId);
    assert.equal((await stat(left.hostSocketPath)).isSocket(), true);
    await assert.rejects(execFileAsync(first.hostWrapperPath, ["status", "--json"], {
      env: {
        ...process.env,
        ...first.env
      }
    }), (error) => {
      assert.match(error.stderr, /vibe64_agent_control_unavailable/u);
      return true;
    });
    const current = await execFileAsync(left.hostWrapperPath, ["status", "--json"], {
      env: {
        ...process.env,
        ...left.env
      }
    });
    assert.equal(JSON.parse(current.stdout).ready, true);
  } finally {
    await commandService.closeAllForSession(sessionId);
    await rm(root, {
      force: true,
      recursive: true
    });
  }
});

// 23 Dec 2026: the Preview command's servers recorded no project and its close stopped every browser worker of the id, so
// closing one project's session closed the Preview control of another project's session of the same id.
test("two projects' sessions of one id each keep their own Preview control and browser worker when the other closes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-projects-"));
  const inProject = (slug, operation) => runWithProjectRequestContext({ slug }, operation);
  const commandService = createReadyPreviewCommandService({ previewUrl: "https://preview.example.test/" });
  const sessionId = "same-second-session";
  const prepare = (slug) => inProject(slug, () => prepareAgentPreviewCommand({
    commandService, env: process.env, project: { slug }, sessionId, wrapperHostDir: path.join(root, slug)
  }));
  const health = (prepared) => requestUnixJsonCommand({ path: "/agent-preview-command/health", socketPath: prepared.hostSocketPath,
    body: { generationId: prepared.controlGenerationId, sessionId, token: prepared.env[VIBE64_AGENT_PREVIEW_COMMAND_TOKEN_ENV] } });
  try {
    const shop = await prepare("shop");
    const blog = await prepare("blog");
    assert.equal((await health(shop)).statusCode, 200);

    // Shop's close stops shop's one browser worker and closes shop's control only.
    assert.deepEqual(await inProject("shop", () => commandService.closeAllForSession(sessionId)), { closed: 1, ok: true });
    const blogHealth = await health(blog).catch((error) => ({ error: error.code }));
    assert.equal(blogHealth.statusCode, 200, `blog's Preview control answered ${JSON.stringify(blogHealth)}`);
    await assert.rejects(health(shop), { code: "ENOENT" });
    // Blog's worker is still registered, so blog's own close stops it.
    assert.deepEqual(await inProject("blog", () => commandService.closeAllForSession(sessionId)), { closed: 1, ok: true });
  } finally {
    await inProject("shop", () => commandService.closeAllForSession(sessionId));
    await inProject("blog", () => commandService.closeAllForSession(sessionId));
    await rm(root, { force: true, recursive: true });
  }
});

// The catch-up review (23 Dec 2026): the Preview commands took the project of whichever browser worker registered first
// for a session id, so blog's status read shop's Preview state and blog's identities saved into shop. A command that
// reaches a session's control runs in the project that control was prepared in.
test("two projects' sessions of one id each read their own Preview state and save their own identities through their control", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-project-commands-"));
  const inProject = (slug, operation) => runWithProjectRequestContext({ slug }, operation);
  const uiReads = [];
  const saves = [];
  let inContext = "";
  const commandService = createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    project: {
      async runInProjectContext(slug, operation) {
        inContext = slug;
        try {
          return await operation();
        } finally {
          inContext = "";
        }
      },
      projectInspectionEnvironment: async () => ({}),
      async savePreviewApplicationIdentities(input) {
        saves.push([inContext, input.sessionId]);
        return { ok: true, identities: input.identities };
      }
    },
    readSessionUiState({ projectSlug }) {
      uiReads.push(projectSlug);
      return null;
    },
    launchTarget: {
      async launchStatus() {
        return { activeTerminal: { id: "launch-terminal", running: true, status: "running" }, lastOutputTarget: { id: "dev" },
          outputTargets: [{ id: "dev", identityTypes: ["email"] }], previewTarget: { available: true, href: "https://preview.example.test/" } };
      }
    }
  });
  const sessionId = "same-second-session";
  const prepare = (slug) => inProject(slug, () => prepareAgentPreviewCommand({
    commandService, env: process.env, project: { slug }, sessionId, wrapperHostDir: path.join(root, slug)
  }));
  try {
    await prepare("shop");
    const blog = await prepare("blog");
    const env = { ...process.env, ...blog.env };
    await execFileAsync(blog.hostWrapperPath, ["status", "--json"], { env });
    assert.deepEqual(uiReads, ["blog"], "blog's status reads blog's Preview state");
    const identities = [{ name: "admin", type: "email", value: "admin@example.com" }];
    await execWithInput(blog.hostWrapperPath, ["identities", "save"], { env, input: JSON.stringify(identities) });
    assert.deepEqual(saves, [["blog", sessionId]], "blog's identities save into blog");
  } finally {
    await inProject("shop", () => commandService.closeAllForSession(sessionId));
    await inProject("blog", () => commandService.closeAllForSession(sessionId));
    await rm(root, { force: true, recursive: true });
  }
});

// Same review: the browser test runs were keyed by session id alone, and Preview's stop stopped every worker of the id.
test("another project's session of the same id never stops this one's browsers or interrupts its browser test", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-project-runs-"));
  const inProject = (slug, operation) => runWithProjectRequestContext({ slug }, operation);
  const suites = Promise.withResolvers();
  const commandService = createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    project: { runInProjectContext: (_slug, operation) => operation(), projectInspectionEnvironment: async () => ({}) },
    readBrowserSuites: async () => {
      await suites.promise;
      return { suites: [] };
    },
    launchTarget: { previewTestRunAdmission: () => null, launchStatus: async () => ({}) }
  });
  const sessionId = "same-second-session";
  const worker = (slug) => ({ project: { slug }, socketPath: path.join(root, `${slug}-browser.sock`),
    metadataPath: path.join(root, `${slug}-browser.json`), managedNodePath: "/runtime/node",
    workerScriptPath: `/runtime/${slug}-worker`, worktreePath: root, runtimeRoot: "/runtime" });
  commandService.registerBrowserWorker(sessionId, worker("shop"));
  commandService.registerBrowserWorker(sessionId, worker("blog"));
  try {
    // Blog's browser test runs, reading its Stack's suites.
    const blogRun = commandService.playwrightRun(sessionId, { browserSocketPath: worker("blog").socketPath,
      managedNodePath: "/runtime/node", workerScriptPath: "/runtime/blog-worker", parentExecutionId: "execution-1",
      runner: "suite", args: ["e2e"] }, { projectSlug: "blog" });
    assert.equal(commandService.playwrightStatus(sessionId, "blog").run?.state, "starting");
    assert.equal(commandService.playwrightStatus(sessionId, "shop").run, null, "shop has no browser test of its own");
    assert.deepEqual(await inProject("shop", () => commandService.stopBrowsersForSession(sessionId)), { ok: true, closed: 1 },
      "shop's Preview stop stops shop's browser only");
    const closing = inProject("shop", () => commandService.closeAllForSession(sessionId));
    assert.equal(commandService.playwrightStatus(sessionId, "blog").run?.state, "starting", "blog's browser test runs on");
    assert.deepEqual(await closing, { closed: 1, ok: true });
    // An interrupt turns a run "stopping" at once (its signal's abort): still "starting" once shop's close has ended, so
    // nothing in that close interrupted blog's run, early or late.
    assert.equal(commandService.playwrightStatus(sessionId, "blog").run?.state, "starting",
      "shop's close interrupted none of blog's browser test");
    suites.resolve();
    assert.equal((await blogRun).code, "vibe64_browser_suite_undeclared");
    assert.deepEqual(await inProject("blog", () => commandService.closeAllForSession(sessionId)), { closed: 1, ok: true });
  } finally {
    suites.resolve();
    await rm(root, { force: true, recursive: true });
  }
});

// Same review: a control first prepared outside any project's request was replaced, with new credentials, the next time
// its own project prepared it, so an agent holding the first credentials was refused.
test("a Preview control prepared in no project keeps its credentials when its project prepares it next, and becomes that project's", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-project-adopt-"));
  const inProject = (slug, operation) => runWithProjectRequestContext({ slug }, operation);
  const commandService = createReadyPreviewCommandService({ previewUrl: "https://preview.example.test/" });
  const sessionId = "adopted-session";
  const health = (prepared) => requestUnixJsonCommand({ path: "/agent-preview-command/health", socketPath: prepared.hostSocketPath,
    body: { generationId: prepared.controlGenerationId, sessionId, token: prepared.env[VIBE64_AGENT_PREVIEW_COMMAND_TOKEN_ENV] } });
  try {
    const first = await prepareAgentPreviewCommand({ commandService, env: process.env, sessionId, wrapperHostDir: root });
    const again = await inProject("shop", () => prepareAgentPreviewCommand({
      commandService, env: process.env, project: { slug: "shop" }, sessionId, wrapperHostDir: root
    }));
    assert.equal(again.controlGenerationId, first.controlGenerationId, "the healthy control is kept");
    assert.equal(again.env[VIBE64_AGENT_PREVIEW_COMMAND_TOKEN_ENV], first.env[VIBE64_AGENT_PREVIEW_COMMAND_TOKEN_ENV]);
    assert.equal((await health(first)).statusCode, 200, "the first credentials still work");
    // It is shop's now: another project's close of the same id keeps it, shop's closes it.
    await inProject("blog", () => commandService.closeAllForSession(sessionId));
    assert.equal((await health(first)).statusCode, 200, "blog's close kept shop's control");
    await inProject("shop", () => commandService.closeAllForSession(sessionId));
    await assert.rejects(health(first), { code: "ENOENT" });
  } finally {
    await inProject("shop", () => commandService.closeAllForSession(sessionId));
    await rm(root, { force: true, recursive: true });
  }
});

// Security pass, 24 Dec 2026: the browser worker's token was sha256 of the session, generation and control token, all
// three in the session's Preview control file, which every session's work can read; so another session could drive this
// session's signed-in Preview browser (eval, storage-state, screenshot). The editor now keys it with a secret of its own.
test("another session that reads a Preview control file cannot work out its browser worker's token, which stays the same for the generation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-worker-token-"));
  const service = createReadyPreviewCommandService({ previewUrl: "https://preview.example.test/" });
  const registered = [];
  const commandService = { ...service, registerBrowserWorker(sessionId, descriptor) {
    registered.push(descriptor);
    return service.registerBrowserWorker(sessionId, descriptor);
  } };
  const sessionId = "worker-token-session";
  const options = { commandService, env: process.env, sessionId, wrapperHostDir: root };
  try {
    const first = await prepareAgentPreviewCommand(options);
    const again = await prepareAgentPreviewCommand(options);
    assert.equal(again.controlGenerationId, first.controlGenerationId);
    assert.equal(registered.length, 2);
    assert.equal(registered[1].token, registered[0].token, "a running worker of the generation keeps its token");
    const workerToken = registered[0].token;
    assert.match(workerToken, /^[a-f0-9]{64}$/u);

    const controlText = await readFile(agentControlFilePath(root, "preview"), "utf8");
    const control = JSON.parse(controlText);
    assert.equal(control.sessionId, sessionId);
    const derived = crypto.createHash("sha256")
      .update(["vibe64-preview-browser", control.sessionId, control.generationId, control.token].join("\n"))
      .digest("hex");
    assert.notEqual(derived, workerToken, "the control file's fields give the worker's token");
    assert.equal(controlText.includes(workerToken), false);
    assert.equal(readFileSync(first.hostWrapperPath, "utf8").includes(workerToken), false);
  } finally {
    await service.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});

const BROWSER_TOKEN_CLIENT = `
const http = require("node:http");
const [socketPath, body] = process.argv.slice(1);
const request = http.request({ socketPath, path: "/agent-preview-command/browser-token", method: "POST" }, (response) => {
  let text = "";
  response.on("data", (chunk) => { text += chunk; });
  response.on("end", () => process.stdout.write(JSON.stringify({ status: response.statusCode, text })));
});
request.on("error", (error) => process.stdout.write(JSON.stringify({ error: error.message })));
request.end(body);
`;

test("on a managed host, a Preview browser worker's token goes only to the editor and its own session's work", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-preview-browser-token-"));
  const service = createReadyPreviewCommandService({ previewUrl: "https://preview.example.test/" });
  let descriptor = null;
  const commandService = { ...service, registerBrowserWorker(sessionId, registered) {
    descriptor = registered;
    return service.registerBrowserWorker(sessionId, registered);
  } };
  const sessionId = "browser-token-session";
  let uninstall = () => {};
  try {
    const prepared = await prepareAgentPreviewCommand({ commandService, env: process.env, sessionId, wrapperHostDir: root });
    const credentials = {
      browserSocketPath: prepared.hostBrowserSocketPath,
      generationId: prepared.controlGenerationId,
      sessionId,
      token: prepared.env[VIBE64_AGENT_PREVIEW_COMMAND_TOKEN_ENV]
    };
    uninstall = installVibe64ManagedExecutionProvider({ runCommand: async () => ({ ok: false }), stopExecution: async () => ({ ok: true }) });

    // Work outside the session's units, holding every credential its control file gives, gets no token.
    const { stdout } = await execFileAsync(process.execPath, ["-e", BROWSER_TOKEN_CLIENT, prepared.hostSocketPath,
      JSON.stringify(credentials)], { timeout: 30_000 });
    const stranger = JSON.parse(stdout);
    assert.equal(stranger.status, 403, stdout);
    assert.equal(JSON.parse(stranger.text).code, "vibe64_agent_control_peer_refused");
    assert.equal(stranger.text.includes(descriptor.token), false);

    // The editor (and so its session's units, which the peer check admits) gets the registered worker's token.
    const own = await requestUnixJsonCommand({ path: "/agent-preview-command/browser-token", socketPath: prepared.hostSocketPath,
      body: credentials });
    assert.equal(own.statusCode, 200, JSON.stringify(own.payload));
    assert.deepEqual(own.payload, { ok: true, token: descriptor.token });

    const unknown = await requestUnixJsonCommand({ path: "/agent-preview-command/browser-token", socketPath: prepared.hostSocketPath,
      body: { ...credentials, browserSocketPath: path.join(root, "other.sock") } });
    assert.equal(unknown.payload.ok, false);
    assert.equal(unknown.payload.code, "vibe64_managed_browser_not_registered");
    assert.equal(JSON.stringify(unknown.payload).includes(descriptor.token), false);
  } finally {
    uninstall();
    await service.closeAllForSession(sessionId);
    await rm(root, { force: true, recursive: true });
  }
});
