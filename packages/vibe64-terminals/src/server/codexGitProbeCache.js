import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

// The probe of what Git finds for a command in the session's temporary folder (codexGitCommandPlaces.js's
// probeRepository) is a whole run in the gateway, about half a second of every such call (7 Dec 2026). Its answer is
// reused only while everything Git's discovery reads for it is the same, compared by identity and content, never by
// size or time, which whoever writes the files can put back:
// - each folder discovery passes through, from the start's real path up to the first ceiling: its device, inode,
//   owner and mode, and the same of its .git, HEAD, objects, refs and commondir (or that each is absent);
// - in the repository found, a real .git folder or a bare one: the content of its HEAD and config, the identity of its
//   objects and refs, and its config.worktree's content or absence.
// Anything else discovery could follow is not reused: a .git file or link, a worktree's commondir, a config naming an
// include, a file too large to read whole, or options other than -C. Those are probed every time, as before.
const MAX_ENTRIES = 512;
const MAX_FILE_BYTES = 64 * 1024;
const ENTRY_NAMES = Object.freeze([".git", "HEAD", "objects", "refs", "commondir"]);

class Uncacheable extends Error {}

function identity(entry) {
  if (!entry) return "-";
  const kind = entry.isDirectory() ? "d" : entry.isFile() ? "f" : entry.isSymbolicLink() ? "l" : "o";
  return `${kind}:${entry.dev}:${entry.ino}:${entry.uid}:${entry.mode}`;
}

async function entryOf(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw new Uncacheable();
  }
}

async function contentOf(file, { optional = false } = {}) {
  const entry = await entryOf(file);
  if (!entry) {
    if (optional) return "-";
    throw new Uncacheable();
  }
  if (!entry.isFile() || entry.size > MAX_FILE_BYTES) throw new Uncacheable();
  const bytes = await readFile(file).catch(() => {
    throw new Uncacheable();
  });
  if (bytes.length > MAX_FILE_BYTES) throw new Uncacheable();
  return `${identity(entry)}:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** What Git reads of a repository it found at `gitDir`; its config must name no include, which could lead anywhere. */
async function repositoryInputs(gitDir) {
  const config = path.join(gitDir, "config");
  const configEntry = await entryOf(config);
  if (configEntry && configEntry.isFile() && configEntry.size <= MAX_FILE_BYTES) {
    const text = await readFile(config, "utf8").catch(() => "");
    if (/include/iu.test(text)) throw new Uncacheable();
  }
  return [
    await contentOf(path.join(gitDir, "HEAD")),
    await contentOf(config, { optional: true }),
    await contentOf(path.join(gitDir, "config.worktree"), { optional: true }),
    identity(await entryOf(path.join(gitDir, "objects"))),
    identity(await entryOf(path.join(gitDir, "refs")))
  ];
}

/**
 * The key of a probe's answer, or "" when it is not one this cache reuses.
 * @param {{ cwd: string, fromSession?: (given: string) => string, globalArgs: string[], lookupEnv: Record<string, string> }} request
 *   fromSession: a path the command names, as this editor finds it (codexGitCommandPlaces.js's places.fromSession): on a
 *   managed host the probe runs where /tmp is the session's temporary folder, so a -C there is keyed by that folder
 */
async function discoveryKey({ cwd, fromSession = (given) => given, globalArgs, lookupEnv }) {
  let start = cwd;
  for (let index = 0; index < globalArgs.length; index += 2) {
    if (globalArgs[index] !== "-C" || typeof globalArgs[index + 1] !== "string") return "";
    start = path.resolve(start, fromSession(globalArgs[index + 1]));
  }
  const ceilings = new Set(String(lookupEnv.GIT_CEILING_DIRECTORIES || "").split(":").filter(Boolean));
  try {
    const real = await realpath(start).catch(() => {
      throw new Uncacheable();
    });
    const inputs = [JSON.stringify({ start, real, lookupEnv: Object.entries(lookupEnv).sort() })];
    // GIT_DIR names the repository Git reads, whatever discovery finds: its own folder, never one that leads elsewhere.
    if (lookupEnv.GIT_DIR) {
      const named = path.resolve(start, lookupEnv.GIT_DIR);
      const entry = await entryOf(named);
      if (!entry?.isDirectory() || await entryOf(path.join(named, "commondir"))) throw new Uncacheable();
      inputs.push(named, identity(entry), ...await repositoryInputs(named));
    }
    for (let folder = real; !ceilings.has(folder); folder = path.dirname(folder)) {
      const entries = await Promise.all(ENTRY_NAMES.map((name) => entryOf(path.join(folder, name))));
      inputs.push(folder, identity(await entryOf(folder)), ...entries.map(identity));
      const [dotGit, head, objects, refs, commondir] = entries;
      if (commondir) throw new Uncacheable();
      if (dotGit) {
        if (!dotGit.isDirectory()) throw new Uncacheable();
        if (await entryOf(path.join(folder, ".git", "commondir"))) throw new Uncacheable();
        inputs.push(...await repositoryInputs(path.join(folder, ".git")));
        break;
      }
      if (head && objects && refs) {
        inputs.push(...await repositoryInputs(folder));
        break;
      }
      if (folder === path.dirname(folder)) break;
    }
    return createHash("sha256").update(inputs.join("\n")).digest("hex");
  } catch (error) {
    if (error instanceof Uncacheable) return "";
    throw error;
  }
}

/**
 * Probes reused by their discovery key: `probe` runs only when the key is new or can't be made, and an answer is kept
 * only when the key read before the probe is the key read after it, so a change during the probe is never kept.
 */
function createProbeCache({ maxEntries = MAX_ENTRIES } = {}) {
  const answers = new Map();
  return async function cachedProbe(request, probe) {
    const key = await discoveryKey(request);
    if (key && answers.has(key)) {
      const answer = answers.get(key);
      answers.delete(key);
      answers.set(key, answer);
      return [...answer];
    }
    const answer = await probe();
    if (key && answer.ok && await discoveryKey(request) === key) {
      answers.set(key, [...answer.found]);
      if (answers.size > maxEntries) answers.delete(answers.keys().next().value);
    }
    return answer.found;
  };
}

export { createProbeCache, discoveryKey };
