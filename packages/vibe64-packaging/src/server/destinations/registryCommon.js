// Shared mechanics of the registry destinations (npm, PyPI, GitHub Releases):
// the exact files of an artifact set, a scrubbed tool environment, tool runs
// whose output never repeats a credential, and HTTP reads held to an outbound
// address policy and a size cap.
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { canonicalJson, sha256 } from "../canonical.js";
import { publishError } from "../errors.js";
import { passthroughEnvironment, runPackagingTool } from "../stages.js";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { OUTBOUND_ADDRESS_REFUSED, createOutboundFetch } from "@local/vibe64-core/server/outboundFetch";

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
// The most a registry's answer is read to: a JSON or HTML page (an npm packument of a long-lived package runs to tens
// of MB), and a file downloaded to compare or hash (a previous tarball, a release asset).
const MAX_ANSWER_BYTES = 64 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const FOLLOWED_METHODS = Object.freeze(["GET", "HEAD"]);

/**
 * A request that failed, or stalled past its timeout (`signal`'s, whose abort can reach the body as a reset connection),
 * naming the host it could not reach.
 */
function unreachable(host, error, signal) {
  const timedOut = error?.name === "TimeoutError" || (signal?.aborted && signal.reason?.name === "TimeoutError");
  const reason = timedOut ? "it took too long to answer" : error?.cause?.code || error?.name || "network error";
  return publishError("VIBE64_PUBLISH_REGISTRY_UNREACHABLE", `Could not reach ${host}: ${reason}.`);
}

/**
 * The response with its body failing as the request does: a stall after the headers (a slow registry, a large
 * download) says which host did not answer, never a bare abort, whether the body is read whole (text, json) or as it
 * arrives (answerBytes).
 */
function guardBody(response, host, signal) {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(unreachable(host, error, signal));
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * What a registry's refusal status means to the person: a refused sign-in (expired or without access) is told apart
 * from an outage, and an outage says to try again. `doing` finishes "when ...", such as "listing releases of x".
 * @param {string} registry the registry's name, such as "GitHub"
 * @param {number} status
 * @param {string} doing
 */
function registryStatusMessage(registry, status, doing) {
  if (status === 401 || status === 403) {
    return `${registry} refused the sign-in when ${doing} (${status}). It may have expired or lack access: add it again.`;
  }
  return `${registry} answered ${status} when ${doing}.${status === 429 || status >= 500 ? " Try again later." : ""}`;
}

/**
 * The addresses a registry request may reach, by vibe64-core's outbound policies, checked on the address each
 * connection is made to, so on every redirect too. By default everything but where clouds answer their metadata
 * (`notMetadata`): the person's own registry or index often runs on their computer or network (a Verdaccio on
 * 127.0.0.1). A host whose registry addresses must be public addresses passes `public`.
 */
const DEFAULT_ADDRESS_POLICY = "notMetadata";
// readable-check: allow no-process-state - per-process: one outbound fetch (its connection pool) per address policy, built from code
const outboundFetches = new Map();

function outboundFetchOf(addressPolicy, lookup) {
  if (lookup) return createOutboundFetch({ policy: addressPolicy, lookup });
  if (!outboundFetches.has(addressPolicy)) outboundFetches.set(addressPolicy, createOutboundFetch({ policy: addressPolicy }));
  return outboundFetches.get(addressPolicy);
}

function requestFailure(error, address, signal) {
  if (error?.code === OUTBOUND_ADDRESS_REFUSED) {
    return publishError("VIBE64_PUBLISH_REGISTRY_ADDRESS_REFUSED", String(error.cause?.message || `${address.host} is not an address Vibe64 connects to.`));
  }
  return unreachable(address.host, error, signal);
}

/**
 * One request, its failure naming the host it could not reach. Every connection, the first and each redirect's, goes
 * through the outbound fetch of `addressPolicy`, which resolves the name itself and connects only to an address the
 * policy allows. Redirects are followed for GET and HEAD, at most REDIRECTS of them, and one to another origin carries
 * no sign-in. `sameOrigin` follows only redirects within the address's own origin and answers a redirect elsewhere as
 * it came (7 Dec 2026: a Python index sends a project it lacks to public PyPI, whose files were then read as the
 * index's own).
 * @param {string | URL} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: string | Uint8Array, accept?: string,
 *   timeoutMs?: number, sameOrigin?: boolean, addressPolicy?: string, lookup?: Function }} [options]
 */
async function httpRequest(url, options = {}) {
  const {
    method = "GET", headers = {}, body, accept = "application/json", timeoutMs = HTTP_TIMEOUT_MS, sameOrigin = false,
    addressPolicy = DEFAULT_ADDRESS_POLICY, lookup
  } = options;
  const outboundFetch = outboundFetchOf(addressPolicy, lookup);
  const signal = AbortSignal.timeout(timeoutMs);
  let address = new URL(url);
  let sent = { accept, "user-agent": "vibe64-publish", ...headers };
  for (let redirects = 0; ; redirects += 1) {
    let response;
    try {
      response = await outboundFetch(address, { method, headers: sent, body, redirect: "manual", signal });
    } catch (error) {
      throw requestFailure(error, address, signal);
    }
    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (!location || redirects >= REDIRECTS || !FOLLOWED_METHODS.includes(method.toUpperCase())) {
      return guardBody(response, address.host, signal);
    }
    const next = new URL(location, address);
    if (!["http:", "https:"].includes(next.protocol) || (sameOrigin && next.origin !== address.origin)) {
      return guardBody(response, address.host, signal);
    }
    await response.body?.cancel();
    if (next.origin !== address.origin) {
      sent = Object.fromEntries(Object.entries(sent).filter(([name]) => !["authorization", "cookie"].includes(name.toLowerCase())));
    }
    address = next;
  }
}

/**
 * An answer's body, refused once it passes `maxBytes`, by its declared length before any of it is read, or as it
 * arrives.
 * @param {Response} response
 * @param {number} maxBytes
 * @param {string} host
 */
async function answerBytes(response, maxBytes, host) {
  const tooLarge = () => publishError(
    "VIBE64_PUBLISH_REGISTRY_ANSWER_TOO_LARGE",
    `${host} answered with more than ${Math.floor(maxBytes / (1024 * 1024))} MB, more than Vibe64 reads.`
  );
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  if (!response.body) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function httpJson(url, options = {}) {
  const response = await httpRequest(url, options);
  const text = (await answerBytes(response, options.maxBytes ?? MAX_ANSWER_BYTES, new URL(url).host)).toString("utf8");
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
 * A file a registry serves (a previous tarball, a release asset), read whole to at most `maxBytes`.
 */
async function httpBytes(url, options = {}) {
  const response = await httpRequest(url, options);
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status, ok: false, bytes: Buffer.alloc(0) };
  }
  const bytes = await answerBytes(response, options.maxBytes ?? MAX_DOWNLOAD_BYTES, new URL(url).host);
  return { status: response.status, ok: true, bytes };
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
  DEFAULT_ADDRESS_POLICY,
  httpBytes,
  httpJson,
  httpRequest,
  httpUrl,
  namedFilesChecksum,
  noReadBackCredentials,
  readCredentialText,
  registryStatusMessage,
  runTool,
  settingsOf,
  toolEnvironment,
  withToolHome
};
