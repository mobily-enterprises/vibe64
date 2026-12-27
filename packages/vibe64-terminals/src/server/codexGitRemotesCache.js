import { createHash } from "node:crypto";
import { access, constants, lstat, open, readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { resolveVibe64CommandEnvironment, vibe64ManagedExecutionProvider } from "@local/vibe64-execution/server";
import { discoveryKey } from "./codexGitProbeCache.js";

// The temporary folder's `git remote -v` (codexGitCommandPlaces.js's remoteLocations) is a whole run in the gateway,
// about 400 ms of every push, fetch, pull and ls-remote there (17 Dec 2026). On a managed host its answer is reused
// while everything Git reads for it is the same, compared by identity and content:
// - what the probe's key covers (codexGitProbeCache.js): where discovery starts and what it finds, or the repository
//   GIT_DIR names, with its HEAD, config and config.worktree;
// - the environment the gateway gives that Git (resolveVibe64CommandEnvironment, the gateway's own resolver): its
//   HOME, XDG_CONFIG_HOME, PATH and every GIT_* variable, the command scope's config among them;
// - the Git program its PATH finds, and the system and global config files that Git reads, as `git var` run through
//   the gateway (that Git, with that environment) names them, asked once per program and environment.
// Never reused: off a managed host (a person's own computer runs whichever git their PATH finds, wrappers and shims
// included), a Git program that is not a binary, an environment naming GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM,
// GIT_CONFIG_NOSYSTEM, GIT_CONFIG_PARAMETERS or GIT_COMMON_DIR, any config (a file or the command scope) naming an
// include, and a config file that is a link or under one, not a regular file, over 64 KiB or unreadable.
const MAX_ENTRIES = 512;
const MAX_FILE_BYTES = 64 * 1024;
const UNKEYED_ENV_NAMES = Object.freeze(["GIT_COMMON_DIR", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_SYSTEM"]);

class Uncacheable extends Error {}

function identity(entry) {
  return `${entry.dev}:${entry.ino}:${entry.uid}:${entry.mode}:${entry.size}:${entry.mtimeMs}`;
}

/** A config file's identity and content, or its absence; never one that is a link, under one, or names an include. */
async function configFileInput(file) {
  let entry;
  try {
    entry = await lstat(file);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return `${file}:-`;
    throw new Uncacheable();
  }
  if (!entry.isFile() || entry.size > MAX_FILE_BYTES || await realpath(file).catch(() => "") !== file) throw new Uncacheable();
  const bytes = await readFile(file).catch(() => {
    throw new Uncacheable();
  });
  if (bytes.length > MAX_FILE_BYTES || /include/iu.test(bytes.toString("utf8"))) throw new Uncacheable();
  return `${file}:${identity(entry)}:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** The Git program `env`'s PATH finds, as the gateway's spawn finds it: a binary, by its real path and identity. */
async function gitProgram(env) {
  for (const folder of String(env.PATH || "").split(path.delimiter).filter((entry) => path.isAbsolute(entry))) {
    const candidate = path.join(folder, "git");
    if (!await access(candidate, constants.X_OK).then(() => true, () => false)) continue;
    const real = await realpath(candidate);
    const handle = await open(real, "r");
    try {
      const magic = Buffer.alloc(4);
      await handle.read(magic, 0, 4, 0);
      if (!magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) throw new Uncacheable();
    } finally {
      await handle.close();
    }
    return { input: `${real}:${identity(await lstat(real))}` };
  }
  throw new Uncacheable();
}

// `git var`'s answers by the program (its real path and identity) and the environment they were asked with: a gateway
// run each, made once. The shell names that HOME, and the AI writes the shell, so only the newest MAX_ENTRIES are kept.
// readable-check: allow no-process-state - per-process: config file paths a given Git binary reports, fixed for that binary and environment
const configFileAnswers = new Map();

/**
 * The config files the gateway's Git reads for `env`: `git var`'s system and global ones.
 * @param {(args: string[]) => Promise<{ ok?: boolean, stdout?: string, outputEncoding?: string }>} runGit runs that
 *   Git through the gateway, as the `remote -v` it keys
 */
async function configFiles(program, env, runGit) {
  const varEnv = Object.fromEntries(["HOME", "XDG_CONFIG_HOME", "PATH"].filter((name) => env[name]).map((name) => [name, env[name]]));
  const memo = `${program.input}\n${JSON.stringify(varEnv)}`;
  if (configFileAnswers.has(memo)) {
    const answer = configFileAnswers.get(memo);
    configFileAnswers.delete(memo);
    configFileAnswers.set(memo, answer);
    return answer;
  }
  const files = [];
  for (const name of ["GIT_CONFIG_SYSTEM", "GIT_CONFIG_GLOBAL"]) {
    const answer = await runGit(["var", name]).catch(() => null);
    if (answer?.ok !== true) throw new Uncacheable();
    const text = Buffer.from(answer.stdout || "", answer.outputEncoding === "base64" ? "base64" : "utf8").toString("utf8");
    files.push(...text.split("\n").filter(Boolean));
  }
  if (!files.length || !files.every((file) => path.isAbsolute(file))) throw new Uncacheable();
  configFileAnswers.set(memo, files);
  if (configFileAnswers.size > MAX_ENTRIES) configFileAnswers.delete(configFileAnswers.keys().next().value);
  return files;
}

/**
 * The key of a `remote -v` answer, or "" when it is not one this cache reuses.
 * @param {{ cwd: string, globalArgs: string[], lookupEnv: Record<string, string> }} request what the probe's key reads
 * @param {Record<string, string>} env the environment the gateway runs that Git with
 * @param {(args: string[]) => Promise<{ ok?: boolean, stdout?: string, outputEncoding?: string }>} runGit runs that Git
 *   through the gateway
 */
async function remotesKey(request, env, runGit) {
  const discovered = await discoveryKey(request);
  if (!discovered) return "";
  try {
    if (UNKEYED_ENV_NAMES.some((name) => Object.hasOwn(env, name))) throw new Uncacheable();
    const keyed = Object.entries(env).filter(([name]) => name.startsWith("GIT_") || ["HOME", "PATH", "XDG_CONFIG_HOME"].includes(name)).sort();
    if (keyed.some(([name, value]) => /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(name) && /include/iu.test(value))) throw new Uncacheable();
    const program = await gitProgram(env);
    const files = await Promise.all((await configFiles(program, env, runGit)).map(configFileInput));
    return createHash("sha256").update([discovered, JSON.stringify(keyed), program.input, ...files].join("\n")).digest("hex");
  } catch (error) {
    if (error instanceof Uncacheable) return "";
    throw error;
  }
}

/**
 * `remote -v` answers reused by their key, on a managed host only: `list` runs when the key is new or can't be made,
 * and an answer is kept only when it was read (not null) and the key read before it is the key read after it.
 * @param {object} [options]
 * @param {() => boolean} [options.managedHost]
 * @param {(gatewayRequest: object) => Promise<Record<string, string>>} [options.resolveEnvironment]
 */
function createRemotesCache({
  managedHost = () => Boolean(vibe64ManagedExecutionProvider()),
  maxEntries = MAX_ENTRIES,
  resolveEnvironment = resolveVibe64CommandEnvironment
} = {}) {
  const answers = new Map();
  /**
   * @param {{ cwd: string, globalArgs: string[], lookupEnv: Record<string, string>, gatewayRequest: object, runGit: (args: string[]) => Promise<object> }} request
   * @param {() => Promise<Map<string, { fetch: string[], push: string[] }> | null>} list
   */
  return async function cachedRemotes(request, list) {
    if (!managedHost()) return list();
    const keyOf = async () => remotesKey(request, await resolveEnvironment(request.gatewayRequest), request.runGit);
    const key = await keyOf();
    if (key && answers.has(key)) {
      const answer = answers.get(key);
      answers.delete(key);
      answers.set(key, answer);
      return new Map(answer.map(([name, remote]) => [name, { fetch: [...remote.fetch], push: [...remote.push] }]));
    }
    const remotes = await list();
    if (key && remotes && await keyOf() === key) {
      answers.set(key, [...remotes].map(([name, remote]) => [name, { fetch: [...remote.fetch], push: [...remote.push] }]));
      if (answers.size > maxEntries) answers.delete(answers.keys().next().value);
    }
    return remotes;
  };
}

export { createRemotesCache, remotesKey };
