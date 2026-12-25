// A session with a typed gradle connection has its own Gradle user home, in its source, whose init.d
// holds the script that includes each connected checkout: Gradle reads init.d by itself, so every
// Gradle command of the session (Preview, tests, the AI's, a terminal's) builds the checkouts
// without passing a flag. The gradle adapter writes that home; this module names it, and every
// command whose folder is in such a session gets it as GRADLE_USER_HOME. The session's Gradle downloads
// into that home and reads no read-only cache of Vibe64's (GRADLE_RO_DEP_CACHE): an earlier Vibe64 filled
// one from the machine's Gradle home, which every session of every project and person can write. A managed
// session with no gradle connection gets a home of its own too, in its clone's Git folder (SESSION_GRADLE_HOME),
// so no session's Gradle reads or writes the login's home, which every other session writes.
import { existsSync, lstatSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { normalizeAbsolutePath } from "../normalize.js";
import { vibe64Host } from "../hostProfile.js";

/** The session's Gradle user home, relative to its source root. */
const CONNECTED_GRADLE_HOME = ".development/gradle-home";
/** The connection's init script, relative to that home. */
const CONNECTED_GRADLE_INIT = "init.d/vibe64-connected.init.gradle.kts";
/**
 * The Gradle user home of a managed session with no gradle connection, relative to its source: in the clone's own Git
 * folder, beside Vibe64's checkpoints, so nothing Gradle writes there reaches a commit, a checkpoint or the session's
 * archive, and no other person's session can reach it (their sessions' folders are hidden from it).
 */
const SESSION_GRADLE_HOME = ".git/vibe64-gradle-home";

/**
 * The folder where an earlier Vibe64 published its read-only dependency caches (one for every project directly in it,
 * then one for each project): the host's shared cache, else the server login's cache folder. The gradle adapter removes
 * them, and no command is given one.
 */
function connectedGradleReadOnlyCacheBase() {
  const shared = normalizeAbsolutePath(vibe64Host().sharedCacheRoot);
  const own = normalizeAbsolutePath(process.env.XDG_CACHE_HOME) || path.join(os.homedir(), ".cache");
  return shared ? path.join(shared, "gradle-ro-dep-cache") : path.join(own, "vibe64", "gradle-ro-dep-cache");
}

/** The nearest folder at or above `cwd` that holds `.git`: the tree the command runs in. */
function treeRoot(cwd) {
  let dir = normalizeAbsolutePath(cwd);
  while (dir) {
    if (existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return "";
    dir = parent;
  }
  return "";
}

/**
 * The managed session source a tree belongs to: the tree itself (`<project>/sessions/active/<id>/source`) or the source
 * beside a connected copy of the session (`<id>/connected/<name>`), when that source is a clone with a Git folder of its
 * own; "" for any other tree (a project's own checkout, where one person works).
 * @param {string} root
 */
function managedSessionSource(root) {
  const connectedCopy = path.basename(path.dirname(root)) === "connected";
  const sessionFolder = connectedCopy ? path.dirname(path.dirname(root)) : path.dirname(root);
  const managed = (connectedCopy || path.basename(root) === "source") &&
    path.basename(path.dirname(sessionFolder)) === "active" && path.basename(path.dirname(path.dirname(sessionFolder))) === "sessions";
  const source = path.join(sessionFolder, "source");
  try {
    return managed && lstatSync(path.join(source, ".git")).isDirectory() ? source : "";
  } catch {
    return "";
  }
}

/**
 * The Gradle environment of a command that runs in `cwd`: the session's own Gradle user home once
 * the gradle adapter has written its init script there; else, in a managed session, the session's own
 * home with no connection (SESSION_GRADLE_HOME); nothing otherwise.
 * @param {string} cwd
 * @returns {Record<string, string>}
 */
function sessionGradleEnv(cwd) {
  const root = treeRoot(cwd);
  if (!root) return {};
  const home = path.join(root, CONNECTED_GRADLE_HOME);
  if (existsSync(path.join(home, CONNECTED_GRADLE_INIT))) return { GRADLE_USER_HOME: home };
  const source = managedSessionSource(root);
  return source ? { GRADLE_USER_HOME: path.join(source, SESSION_GRADLE_HOME) } : {};
}

/**
 * `env` without what an earlier environment still names (an agent started while the session was connected, or before
 * this Vibe64, carries it in its own): an earlier Vibe64's read-only cache, filled from a home every session could
 * write, and a session's Gradle home whose connection is gone, which Gradle would make again, outside the session's Git
 * exclude, so a Save could commit its caches: a managed session's commands then get its home with no connection
 * (SESSION_GRADLE_HOME). A read-only cache of the person's own stays.
 * @param {Record<string, string>} env
 * @returns {Record<string, string>}
 */
function withoutStaleConnectedGradleHome(env) {
  const { GRADLE_RO_DEP_CACHE: cache, ...withoutCache } = env;
  const kept = cache && !String(cache).startsWith(`${connectedGradleReadOnlyCacheBase()}/`) ? env : withoutCache;
  const home = String(kept.GRADLE_USER_HOME || "");
  if (!home.endsWith(`/${CONNECTED_GRADLE_HOME}`) || existsSync(path.join(home, CONNECTED_GRADLE_INIT))) return kept;
  const { GRADLE_USER_HOME: _home, ...rest } = kept;
  const source = managedSessionSource(home.slice(0, -`/${CONNECTED_GRADLE_HOME}`.length));
  return source ? { ...rest, GRADLE_USER_HOME: path.join(source, SESSION_GRADLE_HOME) } : rest;
}

export {
  CONNECTED_GRADLE_HOME,
  CONNECTED_GRADLE_INIT,
  connectedGradleReadOnlyCacheBase,
  sessionGradleEnv,
  withoutStaleConnectedGradleHome
};
