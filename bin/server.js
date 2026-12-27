#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import open, { apps } from "open";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  projectSlugFromName
} from "@local/vibe64-core/server/studioProjectContext";
import {
  VIBE64_SYSTEM_ROOT_ENV,
  resolveDefaultLocalEditorSystemRoot
} from "@local/vibe64-core/server/studioRoots";
import { createAccountGitIdentityStore, fillAccountGitIdentities } from "@local/vibe64-core/server/accountGitIdentities";
import { readHomeGitIdentity } from "@local/vibe64-execution/server/gitIdentityEnv";
import { shellQuote } from "@local/vibe64-execution/server";
import { startServer } from "../server.js";
import { isEntrypointExecution } from "./cliEntrypoint.js";
import {
  VIBE64_LOCAL_RUNTIME_NAMESPACE,
  VIBE64_RUNTIME_NAMESPACE_ENV
} from "@local/studio-terminal-core/server/studioRuntimeIdentity";
import {
  VIBE64_RUNTIME_MODE_LOCAL
} from "../server/lib/runtimeProfile.js";
import { loadEnvFile } from "../server/lib/envFile.js";
import { OPEN_FLAGS, startupArgumentRefusalText, startupTargetArg } from "./startupArguments.js";

const SERVER_ENTRYPOINT = fileURLToPath(import.meta.url);
const DEFAULT_LOCAL_EDITOR_BROWSER_PORT = 3001;

function openFlagGiven(args, value) {
  return args.some((arg) => OPEN_FLAGS.get(String(arg || "").trim().toLowerCase()) === value);
}

function shouldOpenBrowser(args = process.argv.slice(2)) {
  return openFlagGiven(args, true);
}

function shouldSuppressBrowserOpen(args = process.argv.slice(2)) {
  return openFlagGiven(args, false);
}

function isDirectServerExecution({ entrypointPath = SERVER_ENTRYPOINT, ...options } = {}) {
  return isEntrypointExecution({ entrypointPath, ...options });
}

function parseStartupArgs(args = process.argv.slice(2)) {
  const target = startupTargetArg(args);
  const targetRoot = target ? path.resolve(target) : process.cwd();
  const startupSlug = localStartupSlugForTargetRoot(targetRoot);
  return {
    openOnStart: shouldOpenStartupBrowser(args, {
      targetRoot
    }),
    startupSlug,
    targetRoot
  };
}

function shouldOpenStartupBrowser(args = process.argv.slice(2), {
  targetRoot = ""
} = {}) {
  if (shouldSuppressBrowserOpen(args)) {
    return false;
  }
  if (shouldOpenBrowser(args)) {
    return true;
  }
  return Boolean(String(targetRoot || "").trim());
}

function localStartupSlugForTargetRoot(targetRoot = "") {
  const slug = projectSlugFromName(path.basename(path.resolve(targetRoot)));
  return slug || "local-project";
}

async function openBrowser(url) {
  try {
    await open(url, {
      app: {
        name: apps.browser,
        arguments: ["--new-window"]
      }
    });
  } catch {
    try {
      await open(url);
    } catch (error) {
      console.warn(`Could not open browser automatically: ${error.message}`);
    }
  }
}

function serverStartOptions({
  env = process.env,
  openOnStart = false,
  startupSlug = "",
  targetRoot = ""
} = {}) {
  const envPortConfigured = Boolean(String(env.PORT || "").trim());
  return {
    browserLifecycleShutdown: true,
    port: openOnStart === true && !envPortConfigured ? DEFAULT_LOCAL_EDITOR_BROWSER_PORT : undefined,
    runtimeMode: VIBE64_RUNTIME_MODE_LOCAL,
    strictPort: envPortConfigured,
    startupSlug,
    targetRoot
  };
}

function applyLocalCliRuntimeNamespace({
  env = process.env
} = {}) {
  const configured = String(env[VIBE64_RUNTIME_NAMESPACE_ENV] || "").trim();
  if (configured) {
    return configured;
  }
  env[VIBE64_RUNTIME_NAMESPACE_ENV] = VIBE64_LOCAL_RUNTIME_NAMESPACE;
  return VIBE64_LOCAL_RUNTIME_NAMESPACE;
}

/**
 * Vibe64 started by this command (npx vibe64, npm start, npm run server) runs as
 * production, with NODE_ENV=production as JSKIT requires there, unless its
 * environment or the app root's .env already names one: a Vibe64 session gives
 * every command APP_ENV=development, and the server behind `npm run dev` is
 * started with it.
 * Returns the APP_ENV it runs with.
 */
function applyLocalCliAppEnvironment({
  env = process.env
} = {}) {
  const configured = String(env.APP_ENV || "").trim();
  if (configured) {
    return configured;
  }
  env.APP_ENV = "production";
  env.NODE_ENV = "production";
  return env.APP_ENV;
}

// Earlier macOS versions kept data in the Linux state folder. Moving it is the
// person's decision, so startup only says how and changes nothing.
function macosDataMoveMessage({
  env = process.env,
  exists = existsSync,
  home = os.homedir(),
  platform = process.platform
} = {}) {
  if (platform !== "darwin" || String(env[VIBE64_SYSTEM_ROOT_ENV] || "").trim()) {
    return "";
  }
  const current = resolveDefaultLocalEditorSystemRoot({ env, home, platform: "darwin" });
  const previous = resolveDefaultLocalEditorSystemRoot({ env, home, platform: "linux" });
  if (exists(current) || !exists(previous)) {
    return "";
  }
  return [
    `Vibe64 now keeps its data in ${current}.`,
    "Move your existing data there, then start Vibe64 again:",
    `  mv ${shellQuote(previous)} ${shellQuote(current)}`
  ].join("\n");
}

// The local CLI owns the person's default state folder, so it exists before
// the first write there (pressing L, installing a course). An explicitly
// configured root is left to whoever provisioned it. Making it makes the
// install's one account: its Account Git identity, whom the person's commits
// name, is filled once then from their own Git config (vibe64-core's
// accountGitIdentities.js); from then on only Account changes it.
async function prepareLocalSystemRoot({
  env = process.env,
  exists = existsSync,
  fillGitIdentity = fillLocalAccountGitIdentity,
  home = os.homedir(),
  makeDirectory = mkdir,
  platform = process.platform
} = {}) {
  if (String(env[VIBE64_SYSTEM_ROOT_ENV] || "").trim()) {
    return "";
  }
  const root = resolveDefaultLocalEditorSystemRoot({ env, home, platform });
  const made = !exists(root);
  await makeDirectory(root, { recursive: true, mode: 0o700 });
  if (made) await fillGitIdentity({ env, home, systemRoot: root });
  return root;
}

/**
 * Fills the local account's Account Git identity record from the person's own Git config, unless it has one. A Git
 * config with no name leaves none: their commits name "local via Vibe64" until they save one in Account.
 * @param {{ env: NodeJS.ProcessEnv, home: string, systemRoot: string }} input
 */
async function fillLocalAccountGitIdentity({ env, home, systemRoot }) {
  return fillAccountGitIdentities({
    people: [{ home, personKey: "local" }],
    readGitIdentity: (person) => readHomeGitIdentity(person.home, { searchPath: env.PATH }),
    store: createAccountGitIdentityStore({ systemRoot })
  });
}

async function main() {
  const dataMoveMessage = macosDataMoveMessage();
  if (dataMoveMessage) {
    console.error(dataMoveMessage);
    process.exitCode = 1;
    return;
  }
  const {
    openOnStart,
    startupSlug,
    targetRoot
  } = parseStartupArgs();
  applyLocalCliRuntimeNamespace();
  // The app root's .env may name the environment too, so it loads first.
  loadEnvFile();
  applyLocalCliAppEnvironment();
  await prepareLocalSystemRoot();
  const app = await startServer(serverStartOptions({
    openOnStart,
    startupSlug,
    targetRoot
  }));
  const url = app.vibe64Url;
  if (url) {
    console.log(`Vibe64 is running at ${url}`);
    if (openOnStart) {
      await openBrowser(url);
    }
    return;
  }
  if (app.vibe64Listen?.transport === "socket") {
    console.log(`Vibe64 is listening on Unix socket ${app.vibe64Listen.socketPath}`);
    if (openOnStart) {
      console.warn("Cannot open a browser for a Unix socket listener. Set VIBE64_PUBLIC_ORIGIN or PORT.");
    }
  }
}

if (isDirectServerExecution()) {
  main().catch((error) => {
    const refusal = startupArgumentRefusalText(error);
    if (refusal) {
      console.error(refusal);
    } else {
      console.error("Failed to start Vibe64 server:", error);
    }
    process.exitCode = 1;
  });
}

export {
  applyLocalCliAppEnvironment,
  fillLocalAccountGitIdentity,
  applyLocalCliRuntimeNamespace,
  isDirectServerExecution,
  macosDataMoveMessage,
  parseStartupArgs,
  prepareLocalSystemRoot,
  serverStartOptions,
  shouldOpenBrowser
};
