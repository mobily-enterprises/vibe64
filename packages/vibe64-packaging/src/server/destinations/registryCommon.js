// Shared mechanics of the registry destinations (npm, PyPI, GitHub Releases):
// the exact files of an artifact set, a scrubbed tool environment, tool runs
// whose output never repeats a credential, and small HTTP reads.
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { canonicalJson, sha256 } from "../canonical.js";
import { publishError } from "../errors.js";
import { passthroughEnvironment, runPackagingTool } from "../stages.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

const HTTP_TIMEOUT_MS = 30_000;

/**
 * Every artifact file by its upload name (its base name), with checksum and size.
 */
function artifactFiles(artifacts) {
  const files = artifacts.manifest.files.map((file) => ({
    name: path.posix.basename(file.path),
    path: path.join(artifacts.directory, "files", file.path),
    sha256: file.sha256,
    size: file.size
  }));
  const names = new Set();
  for (const file of files) {
    if (names.has(file.name)) {
      throw publishError(
        "VIBE64_PUBLISH_ARTIFACT_NAME_DUPLICATE",
        `Two built files are both named ${file.name}; uploads need distinct names.`
      );
    }
    names.add(file.name);
  }
  return files.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * One checksum for a set of named files, comparable with what a registry reports.
 */
function namedFilesChecksum(files) {
  return sha256(canonicalJson([...files]
    .map(({ name, sha256: checksum }) => ({ name, sha256: checksum }))
    .sort((left, right) => left.name.localeCompare(right.name))));
}

function settingsOf(target) {
  const settings = target?.settings;
  if (settings !== undefined && (settings === null || typeof settings !== "object" || Array.isArray(settings))) {
    throw publishError("VIBE64_PUBLISH_TARGET_INVALID", `Target ${target?.id} has invalid settings.`);
  }
  return settings || {};
}

function httpUrl(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw publishError("VIBE64_PUBLISH_TARGET_ADDRESS_INVALID", `${label} must be an http or https address.`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw publishError("VIBE64_PUBLISH_TARGET_ADDRESS_HAS_USER", `${label} must be an http or https address without a user name.`);
  }
  return url.href.endsWith("/") ? url.href : `${url.href}/`;
}

function commandPrefix(value, fallback, label) {
  const argv = value === undefined ? fallback : value;
  if (!Array.isArray(argv) || !argv.length || argv.some((part) => typeof part !== "string" || !part)) {
    throw publishError("VIBE64_PUBLISH_TARGET_COMMAND_INVALID", `${label} must be a non-empty argv list.`);
  }
  return argv;
}

/**
 * Publishing tools see PATH and locale, a private HOME, and nothing they could
 * mistake for an ambient login.
 * @param {{ home: string, baseEnvironment: import("../stages.js").BaseEnvironment, extra?: Record<string, string> }} input
 */
function toolEnvironment({ home, baseEnvironment, extra = {} }) {
  return {
    ...passthroughEnvironment(baseEnvironment),
    HOME: home,
    TMPDIR: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    NO_COLOR: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...extra
  };
}

/**
 * Runs `operation` with a throwaway home for one tool, made in `tempRoot`: the caller's own temporary folder, which on a
 * managed host is one no session reaches (the process's TMPDIR there is the workspace's, which every session reads and
 * writes), else, when the caller names none, the process's.
 * @template T
 * @param {(home: string) => Promise<T>} operation
 * @param {{ tempRoot?: string }} [options]
 * @returns {Promise<T>}
 */
async function withToolHome(operation, { tempRoot = os.tmpdir() } = {}) {
  const home = await mkdtemp(path.join(tempRoot, "vibe64-publish-tool-"));
  try {
    return await operation(home);
  } finally {
    await removeTree(home);
  }
}

function redact(text, secrets = []) {
  let value = String(text || "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 6) value = value.split(secret).join("[credential]");
  }
  return value;
}

/**
 * Runs one tool; failures carry its redacted output, never a credential.
 */
async function runTool(
  { argv, cwd, env, stdin = null, secrets = [], failureCode, failureMessage },
  { runCommand = runPackagingTool } = {}
) {
  const result = await runCommand({ command: argv[0], args: argv.slice(1), cwd, env, stdin });
  const output = redact(`${result?.stdout || ""}${result?.stderr || ""}${result?.error || ""}`, secrets).trim();
  if (result?.ok !== true) {
    throw publishError(failureCode, failureMessage, { exitCode: result?.exitCode ?? null, output: output.slice(-8000) });
  }
  return { stdout: redact(result.stdout, secrets), stderr: redact(result.stderr, secrets), output };
}

async function readCredentialText(file, label) {
  const value = (await readFile(file, "utf8")).trim();
  if (!value) throw publishError("VIBE64_PUBLISH_CREDENTIAL_EMPTY", `${label} is empty.`);
  return value;
}

const REDIRECTS = 10;

/**
 * One request, its failure naming the host it could not reach. `sameOrigin` follows only redirects within the
 * address's own origin and answers a redirect elsewhere as it came (7 Dec 2026: a Python index sends a project it
 * lacks to public PyPI, whose files were then read as the index's own).
 */
async function httpRequest(url, options = {}) {
  const { method = "GET", headers = {}, body, accept = "application/json", timeoutMs = HTTP_TIMEOUT_MS, sameOrigin = false } = options;
  const signal = AbortSignal.timeout(timeoutMs);
  let address = new URL(url);
  for (let redirects = 0; ; redirects += 1) {
    let response;
    try {
      response = await fetch(address, {
        method,
        headers: { accept, "user-agent": "vibe64-publish", ...headers },
        body,
        redirect: sameOrigin ? "manual" : "follow",
        signal
      });
    } catch (error) {
      throw publishError(
        "VIBE64_PUBLISH_REGISTRY_UNREACHABLE",
        `Could not reach ${address.host}: ${error?.cause?.code || error?.name || "network error"}.`
      );
    }
    const location = sameOrigin && response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (!location) return response;
    const next = new URL(location, address);
    if (next.origin !== address.origin || redirects >= REDIRECTS) return response;
    await response.body?.cancel();
    address = next;
  }
}

async function httpJson(url, options = {}) {
  const response = await httpRequest(url, options);
  const text = await response.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, ok: response.ok, headers: response.headers, json, text };
}

/**
 * The read-back credentials of a destination that reads back without signing in.
 */
function noReadBackCredentials() {
  return [];
}

export {
  artifactFiles,
  commandPrefix,
  httpJson,
  httpRequest,
  httpUrl,
  namedFilesChecksum,
  noReadBackCredentials,
  readCredentialText,
  runTool,
  settingsOf,
  toolEnvironment,
  withToolHome
};
