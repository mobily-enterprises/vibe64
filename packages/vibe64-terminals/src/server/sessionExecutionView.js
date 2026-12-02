// What a session's execution sees of the workspace daemon's state, on a host whose exec helper starts each execution in
// a unit of its own: the `view` of its request, which the helper checks and turns into the unit's own folders
// (vibe64-execution's host/executionView.js). Everywhere else a request's view changes nothing.
//
// Every session runs as the daemon, so a session's command could read every other session's and project's folders,
// the session helpers' folder (every session's helper programs and attachments) and the agents' runtime folder (their
// sign-ins). A viewed execution sees the daemon's home and the workspace's folders empty, and these hidden too, but for
// what is bound back:
// - writable: its own folders (its session's source, its run's output) and its managed databases' folders;
// - read-only: its own helper programs, its session's attachments, the folder of its session's control sockets (which
//   its helper programs connect to: a client needs no write access to a socket's folder) and its other managed
//   resources' folders (its speech token's). The one unit that listens on a socket there itself, its session's Preview
//   browser worker, names that folder writable instead.
// The helper adds its session's temporary folder, the package caches, the Git identity and the host's tools. The session
// helpers' and agents' runtime folders are hidden, and the session's attachments named, where the editor's env names
// them (a managed host's, outside the daemon's home: editorHiddenRoots, which the command gateway hides from every view
// of the daemon's commands, this one's too); by default they lie in the daemon's state folder, hidden with its home.

import path from "node:path";

import { editorHiddenRoots } from "@local/vibe64-execution/server/editorHiddenRoots";
import { VIBE64_CODEX_ATTACHMENTS_ROOT_ENV, codexAttachmentHostRoot } from "@local/vibe64-runtime/server/codexAttachmentPaths";
import { attachmentHostDirectory } from "./codexAttachmentFolders.js";
import { unixCommandSocketFolder } from "./unixJsonCommand.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */

const absolute = (value) => typeof value === "string" && path.isAbsolute(value);

/**
 * A session execution's view.
 * @param {object} options
 * @param {RuntimeEnv} [options.env] the editor's env, which names its session helpers' and agents' runtime folders; a
 *   caller without it hides none of them itself (the command gateway adds them to every view)
 * @param {string} options.sessionId
 * @param {string[]} [options.attachmentRoots] the roots its session's attachments are kept under (its source, its
 *   project's context root): each names a folder of that session's alone
 * @param {{ read?: string[], write?: string[] }} [options.resourceFolders] its managed resources' folders
 *   (projectExecutionEnv.js's resourceFolders)
 * @param {string[]} [options.read] its own read-only folders
 * @param {string[]} [options.write] its own writable folders
 * @param {string} [options.controlFolder] its session's control folder (its wrappers' folder), whose sockets' folder
 *   (unixCommandSocketFolder) it names
 * @param {"read" | "write"} [options.sockets] how it names that folder: "write" only for a unit that listens there
 * @returns {{ hide: string[], read: string[], write: string[] }}
 */
function sessionExecutionView({
  attachmentRoots = [],
  controlFolder = "",
  env,
  read = [],
  resourceFolders = {},
  sessionId,
  sockets = "read",
  write = []
}) {
  if (!["read", "write"].includes(sockets)) {
    throw new TypeError(`A session's view names its control sockets' folder "read" or "write", not ${JSON.stringify(sockets)}.`);
  }
  const helpers = String(env?.[VIBE64_CODEX_ATTACHMENTS_ROOT_ENV] || "").trim() ? codexAttachmentHostRoot({ env }) : "";
  const socketFolder = absolute(controlFolder) ? unixCommandSocketFolder(controlFolder, { env }) : "";
  const unique = (folders) => [...new Set(folders.filter(absolute).map((folder) => path.resolve(folder)))];
  return {
    hide: editorHiddenRoots(env),
    read: unique([
      ...read,
      ...(helpers && sessionId
        ? attachmentRoots.filter(absolute).map((root) => attachmentHostDirectory(root, sessionId, "", { env }))
        : []),
      ...(sockets === "read" ? [socketFolder] : []),
      ...(resourceFolders.read || [])
    ]),
    write: unique([...write, ...(sockets === "write" ? [socketFolder] : []), ...(resourceFolders.write || [])])
  };
}

export { sessionExecutionView };
