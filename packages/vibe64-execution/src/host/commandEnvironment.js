// What a person's command runs with: its allowed folders, its environment and PATH, the usage recorder
// preload, and environment files.

import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync
} from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  HOST_SETTINGS_ROOT,
  MANAGED_ROOT,
  safeUsername,
  workspaceFromDaemonUsername,
  workspaceTempRoot
} from "./hostAccounts.js";
import { canonicalPath, openRootOwnedDirectory, readOwnedFile, relativePathParts } from "./hostFiles.js";

const ALLOWED_COMMANDS = new Set([
  "bash",
  "gh",
  "git"
]);
const SAFE_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const BLOCKED_ENV_NAMES = new Set([
  "BASH_ENV",
  "ENV",
  "GCONV_PATH",
  "GETCONF_DIR",
  "GLIBC_TUNABLES",
  "HOSTALIASES",
  "LOCALDOMAIN",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "LOCPATH",
  "MALLOC_TRACE",
  "NIS_PATH",
  "NLSPATH",
  "NODE_OPTIONS",
  "RESOLV_HOST_CONF",
  "RES_OPTIONS",
  "TZDIR"
]);
// The system folders root's own steps run with, and the PATH a person's command or service starts with when
// neither its caller nor the host's helper settings name one.
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
// The host's settings for this helper, in EnvironmentFile syntax and in a file only root can change: PATH, the
// folders commands and services start with when their caller names none, VIBE64_STAGING_AREA_ROOT, the
// folder staging accounts have their areas below, the account database and numbers the helper's accounts get,
// and where its service units and sudo rules go (hostSettings.js). A missing file names none of them.
const HELPER_SETTINGS_FILE = path.join(HOST_SETTINGS_ROOT, "exec-helper.env");
const HELPER_SETTINGS_LIMIT_BYTES = 16384;
// A staging account's setup cache, `app/cache` beside its home and temporary folder, which every one of its commands
// gets as VIBE64_SETUP_CACHE_DIR.
const SETUP_CACHE_ENV = "VIBE64_SETUP_CACHE_DIR";
const STAGING_SETUP_CACHE_FOLDER = "cache";

function runUserCommand(targetUser, command, args, options, spawn = spawnSync) {
  // The caller's command PATH must only take effect after runuser drops root.
  // No new privileges: sudo, su and other setuid programs cannot raise the
  // person's command back above that person.
  return spawn("/usr/bin/setpriv", [
    "--no-new-privs", "--", "/usr/sbin/runuser",
    "-u", targetUser.username, "--", "/usr/bin/env", "--",
    `PATH=${options.env.PATH}`, command, ...args
  ], {
    ...options,
    env: { ...options.env, PATH: SYSTEM_PATH }
  });
}

function managedExecutionRuntimeBase(owner = {}) {
  const workspace = workspaceFromDaemonUsername(safeUsername(owner.username));
  return `/run/vibe64-${workspace}`;
}

/**
 * The folder the workspace's agent providers keep their runtimes in (Codex's app-server, OpenCode): below the
 * folder the host's settings name, VIBE64_AGENT_RUNTIME_ROOT, as <root>/<workspace>, on a host whose /run may not
 * start programs; else the daemon's runtime folder's vibe64/agent-providers. The editor names the same folder to
 * the providers (VIBE64_AGENT_RUNTIME_DIR), and only commands of the daemon's own runtime there pass.
 * @param {string} ownerUsername the workspace's daemon
 * @param {Record<string, string>} [settings]
 */
function agentProviderRuntimeRoot(ownerUsername = "", settings = helperSettings()) {
  const configured = String(settings.VIBE64_AGENT_RUNTIME_ROOT || "").trim();
  if (!configured) {
    return path.join(managedExecutionRuntimeBase({ username: ownerUsername }), "vibe64", "agent-providers");
  }
  if (!path.isAbsolute(configured) || path.resolve(configured) !== configured || configured === "/") {
    throw new Error("Vibe64 exec helper settings name a VIBE64_AGENT_RUNTIME_ROOT that is not an absolute, normalized folder.");
  }
  return path.join(configured, workspaceFromDaemonUsername(safeUsername(ownerUsername)));
}

function readEnvironmentFile(file = "") {
  return parseEnvironmentFile(readFileSync(file, "utf8"));
}

/**
 * The host's settings for this helper, or none when it has no settings file.
 * @param {string} [file]
 * @param {number} [ownerUid] the only account that may own the file and its folder
 * @returns {Record<string, string>}
 */
function helperSettings(file = HELPER_SETTINGS_FILE, ownerUid = 0) {
  let directory;
  try {
    directory = openRootOwnedDirectory(path.dirname(file), ownerUid);
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
  try {
    return parseEnvironmentFile(readOwnedFile(directory, path.basename(file), {
      maxBytes: HELPER_SETTINGS_LIMIT_BYTES, othersMayWrite: false, uid: ownerUid
    }));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  } finally {
    closeSync(directory);
  }
}

/**
 * The PATH commands and services start with when their caller names none: the host's, else the system folders.
 * @param {Record<string, string>} [settings]
 */
function helperCommandPath(settings = helperSettings()) {
  const configured = String(settings.PATH || "").trim();
  if (!configured) return SYSTEM_PATH;
  if (configured.split(":").some((folder) => !path.isAbsolute(folder))) {
    throw new Error("Vibe64 exec helper settings name a PATH folder that is not absolute.");
  }
  return configured;
}

// Staging environment files keep systemd's EnvironmentFile= syntax: comment
// lines, NAME=value with surrounding blanks trimmed, single quotes taken
// literally, double quotes in which a backslash escapes only " \ ` $ and a line
// end, and outside quotes a backslash escaping the next character. Quoted and
// unquoted parts join, and an assignment whose name is not a valid environment
// name is skipped.
function parseEnvironmentFile(text = "") {
  const environment = {};
  const blank = (character) => " \t\n\r".includes(character);
  const lineEnd = (character) => character === "\n" || character === "\r";
  let state = "pre-key";
  let key = "";
  let value = "";
  let valueEnd = 0;
  const keep = (characters) => {
    value += characters;
    valueEnd = value.length;
  };
  const assign = () => {
    const name = key.trim();
    if (SAFE_ENV_NAME_PATTERN.test(name)) environment[name] = value.slice(0, valueEnd);
    key = "";
    value = "";
    valueEnd = 0;
    state = "pre-key";
  };
  for (const character of String(text)) {
    if (state === "pre-key") {
      if (character === "#" || character === ";") state = "comment";
      else if (!blank(character)) {
        key = character;
        state = "key";
      }
    } else if (state === "key") {
      if (lineEnd(character)) {
        key = "";
        state = "pre-key";
      } else if (character === "=") state = "pre-value";
      else key += character;
    } else if (state === "pre-value" || state === "value") {
      if (lineEnd(character)) assign();
      else if (character === "\\") state = "value-escape";
      else if (state === "pre-value" && character === "'") state = "single";
      else if (state === "pre-value" && character === "\"") state = "double";
      else if (!blank(character)) {
        keep(character);
        state = "value";
      } else if (state === "value") value += character;
    } else if (state === "value-escape") {
      if (!lineEnd(character)) keep(character);
      state = "value";
    } else if (state === "single") {
      if (character === "'") state = "pre-value";
      else keep(character);
    } else if (state === "double") {
      if (character === "\"") state = "pre-value";
      else if (character === "\\") state = "double-escape";
      else keep(character);
    } else if (state === "double-escape") {
      if ("\"\\`$".includes(character)) keep(character);
      else if (!lineEnd(character)) keep(`\\${character}`);
      state = "double";
    } else if (state === "comment") {
      if (character === "\\") state = "comment-escape";
      else if (lineEnd(character)) state = "pre-key";
    } else {
      state = "comment";
    }
  }
  if (state !== "pre-key" && state !== "key" && state !== "comment" && state !== "comment-escape") assign();
  return environment;
}

function resolveAllowedCwd(cwd = "", ownerUsername = "", {
  operation = "",
  settings = undefined,
  targetUser = {}
} = {}) {
  if (operation === "health-status") {
    return workspaceTempRoot(ownerUsername);
  }
  if (operation === "workspace-cache-command") {
    const root = path.join(targetUser.home, ".local/state/vibe64/cache-maintenance");
    const resolved = canonicalPath(cwd);
    const parts = relativePathParts(root, resolved);
    if (targetUser.username !== ownerUsername || canonicalPath(root) !== root || resolved !== cwd ||
        parts.length !== 1 || !/^[a-z][a-z0-9-]*-[A-Za-z0-9]{6}$/u.test(parts[0])) {
      throw new Error("Cache maintenance requires an owned workspace scratch directory.");
    }
    return resolved;
  }
  const normalized = String(cwd || "").trim();
  if (!normalized) {
    return "/";
  }
  if (
    operation === "account-auth-terminal" ||
    operation === "account-status" ||
    operation === "github-api-command"
  ) {
    return resolveAllowedUserHomePath(normalized, targetUser);
  }
  if (
    operation === "vibe64-command" &&
    targetUser.username === ownerUsername
  ) {
    const resolved = canonicalPath(normalized);
    const ownerProjectStateRoot = path.join(
      targetUser.home,
      ".local",
      "state",
      "vibe64",
      "projects"
    );
    if (existsSync(ownerProjectStateRoot)) {
      const stateRoot = canonicalPath(ownerProjectStateRoot);
      if (resolved === stateRoot || resolved.startsWith(`${stateRoot}${path.sep}`)) {
        return resolved;
      }
    }
    const ownerColleagueRoot = path.join(targetUser.home, ".local", "state", "vibe64", "colleague");
    if (existsSync(ownerColleagueRoot)) {
      const parts = relativePathParts(canonicalPath(ownerColleagueRoot), resolved);
      const scope = parts.at(-1) || "";
      const learnThread = parts.length === 4 && parts[1] === "learn" &&
        /^(lobby|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/u.test(parts[2]);
      // Develop: <learner>/<scope>. Learn threads keep their runtime beside
      // their file: <learner>/learn/<attemptId|lobby>/<scope>.
      if ((parts.length === 2 || learnThread) && /^[A-Za-z0-9_-]+$/u.test(parts[0]) && /^colleague_[a-f0-9]{32}$/u.test(scope)) {
        return resolved;
      }
    }
    // Official Learning catalogue/topic sources are fetched into one exact
    // private scratch directory beside the training namespace, then verified.
    const ownerTrainingSourcesRoot = path.join(targetUser.home, ".local", "state", "vibe64", "training-sources");
    if (existsSync(ownerTrainingSourcesRoot)) {
      const parts = relativePathParts(canonicalPath(ownerTrainingSourcesRoot), resolved);
      if (parts.length === 1 && /^(catalogue|topic)-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(parts[0])) {
        return resolved;
      }
    }
  }
  if (operation === "codex-app-server" || operation === "opencode-app-server") {
    const resolved = canonicalPath(normalized);
    const targetUid = Number(targetUser.uid);
    const runtimeRoots = [agentProviderRuntimeRoot(ownerUsername, settings)];
    if (Number.isSafeInteger(targetUid) && targetUid >= 0) {
      runtimeRoots.push(path.join("/run/user", String(targetUid), "vibe64", "agent-providers"));
    }
    for (const runtimeRootPath of runtimeRoots) {
      if (!existsSync(runtimeRootPath)) continue;
      const runtimeRoot = canonicalPath(runtimeRootPath);
      const parts = relativePathParts(runtimeRoot, resolved);
      const providerRoot = parts[0];
      const allowedProviderRoot = operation === "opencode-app-server"
        ? providerRoot === "opencode"
        : providerRoot === "codex-app-server" ||
          /^codex-app-server-[a-f0-9]{12}$/u.test(providerRoot);
      const exactCodexRoot = operation === "codex-app-server" && parts.length === 1;
      const exactProviderWorkspace = parts.length === 2 && parts[1] === "workspace";
      if (allowedProviderRoot && (exactCodexRoot || exactProviderWorkspace)) {
        return resolved;
      }
    }
  }
  // A session's commands may also start in its own temporary folder.
  const sessionTempCwd = sessionTempFolderCwd(normalized, targetUser, ownerUsername);
  if (sessionTempCwd) return sessionTempCwd;
  return resolveAllowedProjectPath(normalized, ownerUsername);
}

function resolveAllowedProjectPath(candidatePath = "", ownerUsername = "") {
  const normalized = String(candidatePath || "").trim();
  if (!normalized) {
    throw new Error("Vibe64 exec helper rejected an empty managed project path.");
  }
  const resolved = canonicalPath(normalized);
  const allowedProjectsRoot = canonicalPath(path.join("/var/lib/vibe64", workspaceFromDaemonUsername(ownerUsername), "projects"));
  if (resolved.startsWith(`${allowedProjectsRoot}${path.sep}`)) {
    return resolved;
  }
  throw new Error("Vibe64 exec helper rejected a command path outside the owner project root.");
}

function resolveAllowedUserHomePath(candidatePath = "", targetUser = {}) {
  const normalized = String(candidatePath || "").trim();
  const home = String(targetUser.home || "").trim();
  if (!normalized || !home) {
    throw new Error("Vibe64 exec helper rejected an empty user command path.");
  }
  const resolved = canonicalPath(normalized);
  const allowedHome = canonicalPath(home);
  if (resolved === allowedHome || resolved.startsWith(`${allowedHome}${path.sep}`)) {
    return resolved;
  }
  throw new Error("Vibe64 exec helper rejected a command path outside the target user home.");
}

// The only NODE_OPTIONS this helper sets: a usage recording launch's preload,
// accepted as a regular file reached through no symbolic link inside the
// recorder runtime of the installation this helper belongs to: the usage
// recording package beside the helper's own package, or in a node_modules
// folder above the helper's real location.
function usageRecordingNodeOptions(preload = "", helperPath = process.argv[1]) {
  const requested = String(preload);
  try {
    const helper = realpathSync(helperPath);
    const candidates = [path.resolve(path.dirname(helper), "../../../vibe64-usage-recording/runtime/node")];
    for (let directory = path.dirname(helper); ; directory = path.dirname(directory)) {
      candidates.push(path.join(directory, "node_modules/@local/vibe64-usage-recording/runtime/node"));
      if (path.dirname(directory) === directory) break;
    }
    const roots = candidates.filter((candidate) => existsSync(candidate)).map((candidate) => realpathSync(candidate));
    if (path.isAbsolute(requested) && !/[\s"'\\]/u.test(requested) && path.resolve(requested) === requested &&
        realpathSync(requested) === requested && statSync(requested).isFile() &&
        roots.some((root) => requested.startsWith(`${root}${path.sep}`))) {
      return `--import=${requested}`;
    }
  } catch {
    // Refused below like any other path.
  }
  throw new Error("Vibe64 exec helper rejected a usage recording preload outside its runtime.");
}

// A session's own temporary folder, which the editor names as the TMPDIR of
// the session's commands: `v64s-` and 12 hex digits (sessionTempPath), directly
// in the workspace's temporary folder, which is the editor's own TMPDIR, a real
// folder reached through no link. Anything else, and any command of another
// user, keeps the workspace's temporary folder.
const SESSION_TEMP_FOLDER_NAME_PATTERN = /^v64s-[0-9a-f]{12}$/u;

function sessionTempDirectory(requested = "", targetUser = {}, ownerUsername = "", { managedRoot = MANAGED_ROOT } = {}) {
  const value = typeof requested === "string" ? requested : "";
  if (!value || targetUser.stagingAccount || targetUser.username !== ownerUsername ||
      !path.isAbsolute(value) || path.resolve(value) !== value) {
    return "";
  }
  try {
    const tempRoot = canonicalPath(path.join(managedRoot, workspaceFromDaemonUsername(safeUsername(ownerUsername)), "tmp"));
    return path.dirname(value) === tempRoot && SESSION_TEMP_FOLDER_NAME_PATTERN.test(path.basename(value)) &&
      canonicalPath(value) === value && lstatSync(value).isDirectory() ? value : "";
  } catch {
    return "";
  }
}

// `cwd` as it really is, when it is in one of the workspace's sessions'
// temporary folders and the command is the workspace's own, which may start
// there; "" otherwise.
function sessionTempFolderCwd(cwd = "", targetUser = {}, ownerUsername = "", { managedRoot = MANAGED_ROOT } = {}) {
  if (targetUser.stagingAccount || targetUser.username !== ownerUsername) return "";
  try {
    const tempRoot = canonicalPath(path.join(managedRoot, workspaceFromDaemonUsername(safeUsername(ownerUsername)), "tmp"));
    const resolved = canonicalPath(cwd);
    const parts = relativePathParts(tempRoot, resolved);
    return parts.length >= 1 && SESSION_TEMP_FOLDER_NAME_PATTERN.test(parts[0]) ? resolved : "";
  } catch {
    return "";
  }
}

function helperChildEnv(input = {}, targetUser = {}, ownerUsername = "", operation = "", settings = undefined) {
  const env = {
    TERM: process.env.TERM || "xterm-256color"
  };
  for (const [key, value] of Object.entries(input)) {
    if (!SAFE_ENV_NAME_PATTERN.test(key) || BLOCKED_ENV_NAMES.has(key) || key.startsWith("LD_") || key.startsWith("DYLD_")) {
      continue;
    }
    env[key] = String(value);
  }
  // Read only when the caller names no PATH: a release runner, inside its sandbox, cannot read the settings.
  env.PATH ||= helperCommandPath();
  if (operation === "opencode-app-server") {
    const providerRoot = path.join(agentProviderRuntimeRoot(ownerUsername, settings), "opencode");
    for (const name of [
      "HOME",
      "XDG_CACHE_HOME",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "XDG_STATE_HOME"
    ]) {
      const requested = String(input[name] || "").trim();
      if (!path.isAbsolute(requested) || relativePathParts(providerRoot, requested).length === 0) {
        throw new Error(`Vibe64 exec helper rejected OpenCode ${name} outside its provider runtime.`);
      }
      env[name] = path.resolve(requested);
    }
  } else {
    env.HOME = targetUser.home;
    // The editor resolved the command's folders for this login (the host's tool homes where they name one, as a
    // home that cannot start programs needs), so a person's or the daemon's command keeps what it names; the home's
    // own folders are only the fallback when it names none. A staging account's stay in its own area.
    for (const [name, folder] of [
      ["XDG_CACHE_HOME", ".cache"],
      ["XDG_CONFIG_HOME", ".config"],
      ["XDG_DATA_HOME", path.join(".local", "share")]
    ]) {
      if (targetUser.stagingAccount || !path.isAbsolute(env[name] || "")) {
        env[name] = path.join(targetUser.home, folder);
      }
    }
  }
  env.LOGNAME = targetUser.username;
  env.USER = targetUser.username;
  // An application has its own temporary folder in its area, beside its home (its unit's TMPDIR too), and no
  // access to the workspace's. A session's AI commands have the session's own.
  env.TMPDIR = targetUser.stagingAccount
    ? path.join(path.dirname(targetUser.home), "tmp")
    : sessionTempDirectory(input.TMPDIR, targetUser, ownerUsername) || workspaceTempRoot(ownerUsername);
  // Its setup cache, beside them, outlives every release: Workspace setup, Prepare and Build keep content-keyed
  // downloads and tools there (the Workspace setup contract). A session's commands have the one the editor names.
  if (targetUser.stagingAccount) env[SETUP_CACHE_ENV] = path.join(path.dirname(targetUser.home), STAGING_SETUP_CACHE_FOLDER);
  env.JAVA_TOOL_OPTIONS = javaTemporaryOptions(env);
  return env;
}

/**
 * A JVM ignores TMPDIR: its temporary files, among them the native libraries a Java library unpacks to load
 * (SQLite's JDBC driver, Netty, Jansi), go to java.io.tmpdir, /tmp, and JNA's to ~/.cache. Where /tmp and the homes
 * are noexec (mobilynet) each load fails with "failed to map segment from shared object". Every JVM a command
 * starts, Maven's and Gradle's forked ones too, reads JAVA_TOOL_OPTIONS: these name the environment's TMPDIR, and its
 * own JAVA_TOOL_OPTIONS come after them, so a -D they name wins.
 * @param {{ JAVA_TOOL_OPTIONS?: string, TMPDIR: string }} env
 */
function javaTemporaryOptions(env = {}) {
  return [`-Djava.io.tmpdir=${env.TMPDIR}`, `-Djna.tmpdir=${env.TMPDIR}`, env.JAVA_TOOL_OPTIONS].filter(Boolean).join(" ");
}

export {
  agentProviderRuntimeRoot,
  ALLOWED_COMMANDS,
  helperChildEnv,
  helperCommandPath,
  helperSettings,
  javaTemporaryOptions,
  managedExecutionRuntimeBase,
  parseEnvironmentFile,
  readEnvironmentFile,
  resolveAllowedCwd,
  resolveAllowedUserHomePath,
  runUserCommand,
  sessionTempDirectory,
  sessionTempFolderCwd,
  STAGING_SETUP_CACHE_FOLDER,
  usageRecordingNodeOptions
};
