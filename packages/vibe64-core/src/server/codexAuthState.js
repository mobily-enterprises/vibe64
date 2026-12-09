import { codexAuthOutputRequiresReconnect } from "@jskit-ai/assistant-core/server/codex-configuration";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { writeJsonFileAtomic } from "./atomicFile.js";
import { trustedStatePath } from "./trustedSessionRecords.js";

import {
  CODEX_RECONNECT_REQUIRED_CODE,
  CODEX_RECONNECT_REQUIRED_MESSAGE
} from "../shared/codexAuth.js";

const CODEX_AUTH_MARKER_RELATIVE_PATH = Object.freeze(["auth", "codex", "status.json"]);
const CODEX_AUTH_STATUS_RELATIVE_PATH = Object.freeze(["auth", "codex", "auth-status.json"]);
// Whether the workspace's Codex sign-in is the owner's personal subscription (theirs alone) or an API key the team may
// use: the editor records it when the person signs in, from how they chose to sign in, in its private state
// (trustedSessionRecords.js), since Codex's own auth.json is where the session's AI runs and writes. Until 3 Dec 2026
// it was read from auth.json's auth_mode; a sign-in from before then has no record, and is the owner's alone until
// they sign in again.
const CODEX_SIGN_IN_RELATIVE_PATH = Object.freeze(["auth", "codex", "sign-in.json"]);
const CODEX_SIGN_IN_KINDS = Object.freeze(["subscription", "api-key"]);
const CODEX_AUTH_STATE_SIGNATURE_VERSION = 1;
const CODEX_AUTH_RECONNECTING_CODE = "vibe64_codex_reconnecting";
const CODEX_AUTH_RECONNECTING_MESSAGE = "Codex is reconnecting with the current account.";

function requireCodexAuthSystemRoot(systemRoot = "") {
  const normalizedRoot = String(systemRoot || "").trim();
  if (!normalizedRoot || !path.isAbsolute(normalizedRoot)) {
    throw new Error("A Vibe64 system root is required for Codex auth state.");
  }
  return path.resolve(normalizedRoot);
}

function codexAuthFilePath(systemRoot = "", options = {}) {
  const {
    relativePath = []
  } = options;
  return path.join(requireCodexAuthSystemRoot(systemRoot), ...relativePath);
}

function codexAuthMarkerPath(systemRoot = "") {
  return codexAuthFilePath(systemRoot, {
    relativePath: CODEX_AUTH_MARKER_RELATIVE_PATH
  });
}

function codexAuthStatusPath(systemRoot = "") {
  return codexAuthFilePath(systemRoot, {
    relativePath: CODEX_AUTH_STATUS_RELATIVE_PATH
  });
}

function hashCodexAuthState(value = "") {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, 24);
}

async function readCodexAuthMarkerText(markerPath = "") {
  try {
    return await readFile(markerPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return "";
    }
    throw error;
  }
}

async function readCodexAuthStatus(systemRoot = "") {
  const statusPath = codexAuthStatusPath(systemRoot);
  const text = await readCodexAuthMarkerText(statusPath);
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function codexSignInPath(systemRoot = "") {
  return trustedStatePath(requireCodexAuthSystemRoot(systemRoot), ...CODEX_SIGN_IN_RELATIVE_PATH);
}

/**
 * The kind of the workspace's Codex sign-in the editor recorded ("subscription" or "api-key"), or "" without one.
 * @param {string} systemRoot
 */
async function readCodexSignInKind(systemRoot = "") {
  try {
    const kind = JSON.parse(await readFile(codexSignInPath(systemRoot), "utf8"))?.kind;
    return CODEX_SIGN_IN_KINDS.includes(kind) ? kind : "";
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return "";
    throw error;
  }
}

/**
 * Records the kind of the sign-in that just finished, from the way the person chose to sign in.
 * @param {string} systemRoot
 * @param {"subscription" | "api-key"} kind
 */
async function recordCodexSignInKind(systemRoot = "", kind = "") {
  if (!CODEX_SIGN_IN_KINDS.includes(kind)) throw new Error(`Unknown Codex sign-in kind: ${kind}`);
  const record = { version: 1, kind, recordedAt: new Date().toISOString() };
  await writeJsonFileAtomic(codexSignInPath(systemRoot), record, { directoryMode: 0o700, fileMode: 0o600 });
}

/** Forgets the sign-in's kind, when the person signs out. @param {string} systemRoot */
async function clearCodexSignInKind(systemRoot = "") {
  await rm(codexSignInPath(systemRoot), { force: true });
}

async function readCodexLoginId(systemRoot = "") {
  return codexLoginIdFromMarker(await readCodexAuthMarkerText(codexAuthMarkerPath(systemRoot)));
}

function codexLoginIdFromMarker(text = "") {
  let marker;
  try {
    marker = JSON.parse(text);
  } catch {
    return "";
  }
  return marker?.connected === true && typeof marker.loginId === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(marker.loginId)
    ? marker.loginId
    : "";
}

// readable-check: allow no-process-state - per-process: each Codex sign-in marker's login generation, read from the marker file and confirmed by one stat of it on every read
const codexLoginGenerations = new Map();

/**
 * Each Codex sign-in starts a new login generation. A running app-server keeps
 * the credentials it started with, so the runtime identity includes it: new
 * work starts beside a previous account's runtime instead of replacing it.
 * Runtime identities are computed synchronously; one stat confirms the cached
 * marker, whose atomic rewrite on every sign-in replaces its inode.
 */
function currentCodexLoginGeneration(systemRoot = "") {
  const markerPath = codexAuthMarkerPath(systemRoot);
  let stats;
  try {
    stats = statSync(markerPath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    codexLoginGenerations.delete(markerPath);
    return "";
  }
  const signature = `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
  const cached = codexLoginGenerations.get(markerPath);
  if (cached?.signature === signature) return cached.generation;
  const loginId = codexLoginIdFromMarker(readFileSync(markerPath, "utf8"));
  const generation = loginId ? hashCodexAuthState(`login\0${loginId}`) : "";
  codexLoginGenerations.set(markerPath, { signature, generation });
  return generation;
}

async function clearCodexAuthStatus(systemRoot = "") {
  await rm(codexAuthStatusPath(systemRoot), {
    force: true
  });
}

async function writeCodexAuthRecord(statusPath, status) {
  await writeJsonFileAtomic(statusPath, status, { directoryMode: 0o700, fileMode: 0o600 });
  return status;
}

async function writeCodexAuthStatus(systemRoot = "", status = {}) {
  return writeCodexAuthRecord(codexAuthStatusPath(systemRoot), status);
}

async function writeCodexAuthMarker(systemRoot = "", marker = {}) {
  return writeCodexAuthRecord(codexAuthMarkerPath(systemRoot), marker);
}

async function markCodexAuthReconnecting(systemRoot = "", options = {}) {
  const {
    reason = "codex-auth-change"
  } = options;
  const status = {
    code: CODEX_AUTH_RECONNECTING_CODE,
    generation: randomUUID(),
    message: CODEX_AUTH_RECONNECTING_MESSAGE,
    reason: String(reason || "codex-auth-change"),
    status: "reconnecting",
    updatedAt: new Date().toISOString(),
    version: 1
  };
  await writeCodexAuthStatus(systemRoot, status);
  return status;
}

async function markCodexReconnectRequired(systemRoot = "", options = {}) {
  const {
    reason = "codex-command"
  } = options;
  return writeCodexAuthStatus(systemRoot, {
    code: CODEX_RECONNECT_REQUIRED_CODE,
    message: CODEX_RECONNECT_REQUIRED_MESSAGE,
    reason: String(reason || "codex-command"),
    status: "reconnect_required",
    updatedAt: new Date().toISOString(),
    version: 1
  });
}

async function codexAuthStateSignature({
  systemRoot = ""
} = {}) {
  const markerPath = codexAuthMarkerPath(systemRoot);
  const authStatusPath = codexAuthStatusPath(systemRoot);
  const resolvedSystemRoot = requireCodexAuthSystemRoot(systemRoot);
  const markerText = await readCodexAuthMarkerText(markerPath);
  const authStatusText = await readCodexAuthMarkerText(authStatusPath);
  const state = markerText
    ? `present\0${resolvedSystemRoot}\0${markerText}\0${authStatusText}`
    : `missing\0${resolvedSystemRoot}\0${authStatusText}`;
  return `v${CODEX_AUTH_STATE_SIGNATURE_VERSION}:${hashCodexAuthState(state)}`;
}

export {
  CODEX_AUTH_RECONNECTING_CODE,
  CODEX_AUTH_RECONNECTING_MESSAGE,
  CODEX_RECONNECT_REQUIRED_CODE,
  CODEX_RECONNECT_REQUIRED_MESSAGE,
  clearCodexAuthStatus,
  codexAuthOutputRequiresReconnect,
  codexAuthMarkerPath,
  codexAuthStateSignature,
  codexAuthStatusPath,
  currentCodexLoginGeneration,
  markCodexAuthReconnecting,
  markCodexReconnectRequired,
  readCodexAuthStatus,
  clearCodexSignInKind,
  readCodexLoginId,
  readCodexSignInKind,
  recordCodexSignInKind,
  writeCodexAuthMarker
};
