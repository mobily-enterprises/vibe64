import { mkdir } from "node:fs/promises";
import path from "node:path";

import { resolveDefaultLocalEditorSystemRoot } from "@local/vibe64-core/server/studioRoots";
// The command gateway hides the folder this env names from every view of the daemon's commands (editorHiddenRoots).
import { VIBE64_CODEX_ATTACHMENTS_ROOT_ENV } from "@local/vibe64-execution/server/editorHiddenRoots";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

function configuredRoot(env = {}) {
  return String(env[VIBE64_CODEX_ATTACHMENTS_ROOT_ENV] || "").trim();
}

/**
 * Live session state: each session's agent command helpers, their runs and
 * pending uploads. Agents keep these paths for their whole lifetime, so the
 * root is daemon state, never temporary space that a host may age out. The
 * server names it below its system root at startup and passes it in every
 * caller's env; an env that names none uses the local state root.
 * @param {object} options
 * @param {RuntimeEnv} options.env the env that names the attachment root
 */
function codexAttachmentHostRoot({ env }) {
  return path.resolve(
    configuredRoot(env) ||
    path.join(resolveDefaultLocalEditorSystemRoot({ env }), "attachments")
  );
}

/**
 * Names the attachment root below the system root in env, unless env already names one.
 * @param {string} systemRoot
 * @param {RuntimeEnv} env
 */
function configureCodexAttachmentHostRoot(systemRoot, env) {
  if (!configuredRoot(env)) {
    env[VIBE64_CODEX_ATTACHMENTS_ROOT_ENV] = path.join(path.resolve(systemRoot), "attachments");
  }
  return env[VIBE64_CODEX_ATTACHMENTS_ROOT_ENV];
}

/**
 * @param {object} options
 * @param {RuntimeEnv} options.env the env that names the attachment root
 */
async function prepareCodexAttachmentRoot({ env }) {
  await mkdir(codexAttachmentHostRoot({ env }), {
    recursive: true
  });
}

export {
  VIBE64_CODEX_ATTACHMENTS_ROOT_ENV,
  codexAttachmentHostRoot,
  configureCodexAttachmentHostRoot,
  prepareCodexAttachmentRoot
};
