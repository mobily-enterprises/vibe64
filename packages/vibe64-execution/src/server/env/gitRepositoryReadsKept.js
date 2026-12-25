// What gitRepositoryConfigCheck.js's Git printed where an editor command runs (the repository's config, and where Git
// finds its repository), kept while nothing it read can have changed. Each of those reads starts Git, and every editor
// Git command had two of them before it (25 Dec 2026, editorLoad.unit.test.js: at 10 busy sessions the editor's event
// loop spent a fifth of its time starting them, and plan reads waited 12 s, against 119 ms before the check). A kept
// answer is used only while every file and folder that decides it is as it was: the folders from where the command
// runs up to the filesystem's root, each one's `.git`, `.git/HEAD` and HEAD (where Git looks for a repository, above
// its top too, since one that stops being a repository sends Git to the one above), the Git folders and their config,
// config.worktree, commondir, gitdir, HEAD, objects and refs, the Git folder a `.git` file names and the common folder a
// commondir names, each as written (a link on the way to them is followed when it is stamped), every config file Git
// read or could read, and each include's target, present or not. Each is followed as Git follows it (its real path) and
// known by its content: a file's identity and the sha256 of its bytes, a folder's or a device's identity alone, since
// times and sizes miss a rewrite in place. A file over FILE_READ_LIMIT is never read: it is known by its size, and keeps
// no answer, so Git's own timed read decides at every command. Nothing is kept where
// the answer depends on more than those files: an includeIf.onbranch (the branch lives in refs, and reftable's are not
// files a stamp can see), a repository whose refs are not files, or an include Git resolves where this cannot (`~user/`,
// `%(prefix)/`). And only for a command run in the same real folder, with the same options before its operation and the
// same Git settings. An answer is kept for use only once a read found those files unchanged from before its Git ran to
// after, so a change while Git read is never kept as the answer from before it. A file that is neither a regular file,
// a folder nor /dev/null (a FIFO or a device, which can give each Git that opens it a different text) is named in the
// answer, kept or not, for the check to refuse.
// The stamps are taken with synchronous calls: a few small files' bytes, in microseconds, where the same calls through
// the thread pool wait behind every large read the editor has queued there, at each of a file's six steps (25 Dec 2026,
// editorLoad.unit.test.js at 10 busy sessions: 785 ms a stamp, 1.3 s before each editor Git command).
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { gitRepositoryLayout } from "./gitRepositoryLayout.js";

const KEPT_LIMIT = 256;
/** @type {Map<string, { files: string[], stamp: string, reads: object, usable: boolean }>} */
// readable-check: allow no-process-state - per-process: what this process's Git printed, kept while the files that decide it keep their content
const kept = new Map();
/** @type {Map<string, Promise<unknown>>} */
// readable-check: allow no-process-state - per-process: the read of each key this process's Git is running now, which a command that arrives meanwhile waits for
const reading = new Map();
// Include keys: include.path and includeIf.<condition>.path.
const INCLUDE_KEY = /^include(?:if\..*)?\.path$/u;
// The one device Git may read as a config file: it is always empty (the editor's own global config).
const NULL_DEVICE = "/dev/null";
// The largest file a stamp reads whole: config files and Git's own small files are far smaller.
const FILE_READ_LIMIT = 1024 * 1024;

// Git settings that only say what a command writes or how it matches paths, never which config or repository Git reads:
// a checkpoint's own index and dates differ at every command.
const NOT_READ_SETTINGS = new Set(["GIT_AUTHOR_DATE", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_DATE",
  "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_NAME", "GIT_GLOB_PATHSPECS", "GIT_ICASE_PATHSPECS", "GIT_INDEX_FILE",
  "GIT_LITERAL_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_REFLOG_ACTION"]);

/** The settings of `env` Git may read its config and repository by: every GIT_ one but those, and its homes. */
function gitSettings(env) {
  return Object.keys(env)
    .filter((name) => (name.startsWith("GIT_") && !NOT_READ_SETTINGS.has(name)) || ["HOME", "XDG_CONFIG_HOME"].includes(name))
    .sort().map((name) => [name, String(env[name])]);
}

/**
 * `file` as Git would open it: its real path, its identity, and for a regular file its bytes (opened without waiting,
 * read only once its open file is regular, and only up to FILE_READ_LIMIT: `bytes` null over it). Throws as the file
 * system does (ENOENT and the like).
 * @param {string} file
 * @returns {{ real: string, info: import("node:fs").BigIntStats, bytes: Buffer | null }}
 */
function openedAsGit(file) {
  const real = realpathSync.native(file);
  const info = statSync(real, { bigint: true });
  if (!info.isFile()) return { real, info, bytes: null };
  const descriptor = openSync(real, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW | constants.O_NOCTTY);
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || opened.size > FILE_READ_LIMIT) return { real, info: opened, bytes: null };
    // One byte more than it held at its fstat: a file that grew since is read to the limit at most, then known by size.
    const buffer = Buffer.alloc(Number(opened.size) + 1);
    let length = 0;
    for (let bytesRead = -1; bytesRead && length < buffer.length;) {
      bytesRead = readSync(descriptor, buffer, length, buffer.length - length, length);
      length += bytesRead;
    }
    if (length < buffer.length) return { real, info: opened, bytes: buffer.subarray(0, length) };
    return { real, info: opened, bytes: null };
  } finally {
    closeSync(descriptor);
  }
}

/**
 * What `file` is now: its real path and, for a regular file, its identity and the sha256 of its bytes; a folder's or
 * /dev/null's identity; or why it has none (ENOENT and the like). `irregular` for anything else, which is never opened;
 * `large` for a file over FILE_READ_LIMIT (or one that grew while read), known by its identity and size alone.
 * @param {string} file @returns {{ stamp: string[], irregular: boolean, large: boolean }}
 */
function fileStamp(file) {
  try {
    const { real, info, bytes } = openedAsGit(file);
    // Fields, never one joined string: a real path may hold any character but NUL, a newline or a space included.
    const identity = [file, real, ...[info.dev, info.ino, info.mode, info.uid, info.gid].map(String)];
    const known = info.isDirectory() || (info.isCharacterDevice() && real === NULL_DEVICE);
    if (known) return { stamp: identity, irregular: false, large: false };
    if (!info.isFile()) return { stamp: identity, irregular: true, large: false };
    if (!bytes) return { stamp: [...identity, "too large", String(info.size)], irregular: false, large: true };
    return { stamp: [...identity, createHash("sha256").update(bytes).digest("hex")], irregular: false, large: false };
  } catch (error) {
    return { stamp: [file, String(error?.code || "unreadable")], irregular: false, large: false };
  }
}

/**
 * Every file's stamp, the first file that is irregular ("" for none), and whether none is too large to keep an answer
 * by. @param {string[]} files
 */
function stampOf(files) {
  const stamps = files.map(fileStamp);
  return {
    stamp: JSON.stringify(stamps.map(({ stamp }) => stamp)),
    irregular: files.find((file, index) => stamps[index].irregular) || "",
    keepable: !stamps.some(({ large }) => large)
  };
}

/** A small file's text, "" for one that is not there, not a regular file or too large. @param {string} file */
function smallText(file) {
  try {
    return openedAsGit(file).bytes?.toString("utf8") || "";
  } catch {
    return "";
  }
}

/**
 * Where Git looks for a repository from `folder`: each folder from it up to the filesystem's root, with its `.git`,
 * `.git/HEAD` and HEAD.
 */
function discoveryFiles(folder) {
  const files = [];
  for (let current = folder; ; current = path.dirname(current)) {
    files.push(current, path.join(current, ".git"), path.join(current, ".git", "HEAD"), path.join(current, "HEAD"));
    if (path.dirname(current) === current) return files;
  }
}

/**
 * The Git folders as written where Git reads them: what each `.git` file from `folder` up to `top` names (`gitdir:`,
 * a relative one from its folder), and what each Git folder's commondir names from it, joined as Git joins them and
 * never normalized, so their stamps follow every link on the way.
 * @param {string} folder @param {string} top @param {string[]} gitFolders
 */
function writtenGitFolders(folder, top, gitFolders) {
  const named = [];
  for (let current = folder; ; current = path.dirname(current)) {
    const gitdir = /^gitdir: (.+)$/mu.exec(smallText(path.join(current, ".git")).trimEnd())?.[1] || "";
    if (gitdir) named.push(path.isAbsolute(gitdir) ? gitdir : `${current}/${gitdir}`);
    if (current === top || path.dirname(current) === current) break;
  }
  const common = [...gitFolders, ...named].map((gitFolder) => {
    const written = smallText(`${gitFolder}/commondir`).trim();
    return written && !path.isAbsolute(written) ? `${gitFolder}/${written}` : written;
  });
  return [...named, ...common.filter(Boolean)];
}

/**
 * Where an include's path leads, as Git's interpolate_path resolves it: `~` and `~/` from the command's HOME, an
 * absolute path as it is, a relative one from its config file's folder (Git refuses one from no file); null for a form
 * this does not resolve (`~user/`, which Git finds in the system's user list, and `%(prefix)/`, its own install).
 */
function includeTarget(value, origin, home) {
  if (!value) return "";
  if (value === "~" || value.startsWith("~/")) return home ? path.join(home, value.slice(1)) : null;
  if (value.startsWith("~") || value.startsWith("%(prefix)/")) return null;
  if (path.isAbsolute(value)) return value;
  return origin ? path.resolve(path.dirname(origin), value) : "";
}

/**
 * Each config file Git read (`file:` origins, a relative one from where Git ran and from its top), each include's
 * target, and whether the answer depends on more than files: an includeIf.onbranch, refs that are not files, or an
 * include this cannot resolve. @param {string} config GIT_REPOSITORY_CONFIG_READ_ARGS's -z output
 * @param {string[]} bases @param {string} home
 */
function configFiles(config, bases, home) {
  const fields = String(config || "").split("\0");
  const files = [];
  let keepable = true;
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [, origin, item] = fields.slice(index, index + 3);
    const newline = item.indexOf("\n");
    const key = (newline >= 0 ? item.slice(0, newline) : item).toLowerCase();
    const value = newline >= 0 ? item.slice(newline + 1) : "";
    if (key.startsWith("includeif.onbranch:")) keepable = false;
    if (key === "extensions.refstorage" && value.trim().toLowerCase() !== "files") keepable = false;
    const named = origin.startsWith("file:") ? origin.slice("file:".length) : "";
    const read = !named ? [""] : path.isAbsolute(named) ? [named] : bases.map((base) => path.resolve(base, named));
    for (const file of read) {
      if (file) files.push(file);
      if (!INCLUDE_KEY.test(key) || newline < 0) continue;
      const target = includeTarget(value, file, home);
      if (target === null) keepable = false;
      else if (target) files.push(target);
    }
  }
  return { files, keepable };
}

/**
 * Every file and folder whose change could change what Git printed for a command run in `folder`, and whether files
 * alone decide it.
 * @param {string} folder the real folder the command runs in
 * @param {Record<string, string>} env
 * @param {{ config: string, layout: string }} reads
 */
function decidingFiles(folder, env, { config, layout }) {
  const home = env.HOME || os.homedir();
  const configHome = env.XDG_CONFIG_HOME || (home ? path.join(home, ".config") : "");
  const found = gitRepositoryLayout(layout);
  const gitFolders = found ? [...new Set([found.gitDir, found.commonDir])] : [path.join(folder, ".git")];
  const read = configFiles(config, [...new Set([folder, found?.top || folder])], env.HOME || "");
  const files = [
    ...discoveryFiles(folder),
    ...writtenGitFolders(folder, found?.top || folder, gitFolders),
    ...gitFolders.flatMap((gitFolder) => ["", "config", "config.worktree", "commondir", "gitdir", "HEAD", "objects", "refs"]
      .map((name) => path.join(gitFolder, name))),
    env.GIT_CONFIG_GLOBAL || (home ? path.join(home, ".gitconfig") : ""),
    configHome ? path.join(configHome, "git", "config") : "",
    env.GIT_CONFIG_SYSTEM || "/etc/gitconfig",
    ...read.files
  ];
  return { files: [...new Set(files.filter(Boolean))].sort(), keepable: read.keepable };
}

/**
 * The files that decide a command's answer in `folder` when it is a repository's own top folder with a `.git` folder
 * and no include: what a first read stamps before its Git runs, so it proves its answer as a second read would, when
 * Git's answer turns out to depend on exactly these (25 Dec 2026, editorLoad.unit.test.js: at 10 busy sessions every
 * session's first commands each started two reads more, in the burst of writes the window opens with). Any other
 * folder, or an answer that depends on more, is proven by a second read, as before.
 * @param {string} folder the real folder the command runs in
 * @param {Record<string, string>} env
 */
function plainRepositoryFiles(folder, env) {
  // Git's own layout answer is one line a path, so a folder whose path holds a line break is never proven this way.
  if (/[\r\n]/u.test(folder)) return null;
  const gitFolder = path.join(folder, ".git");
  try {
    if (!statSync(gitFolder).isDirectory()) return null;
  } catch {
    return null;
  }
  return decidingFiles(folder, env, { config: "", layout: `${gitFolder}\n${gitFolder}\nfalse\n${folder}\n` }).files;
}

/** Whether two file lists name the same files in the same order. @param {string[]} a @param {string[]} b */
function sameList(a, b) {
  return a.length === b.length && a.every((file, index) => file === b[index]);
}

function remember(id, entry) {
  kept.delete(id);
  kept.set(id, entry);
  while (kept.size > KEPT_LIMIT) kept.delete(kept.keys().next().value);
}

/**
 * What `read` answers (Git's config read and its layout read, where the command runs), kept while nothing that decides
 * it changed, with `irregular`: a file that decides it and is neither a regular file, a folder nor /dev/null, for the
 * check to refuse ("" for none; a kept answer has none). A read that throws keeps nothing; a command that names its
 * repository itself (no layout read, `keep` false) or runs in a folder that is not there keeps nothing either.
 * @param {{ folder: string, cwd: string, args: string[], env: Record<string, string>, keep?: boolean }} where folder:
 *   where Git runs (the command's -C applied); args: Git's own options before its operation
 * @param {() => Promise<{ config: string, layout: string }>} read
 * @returns {Promise<{ config: string, layout: string, irregular: string }>}
 */
async function keptGitRepositoryReads({ folder, cwd, args, env, keep = true }, read) {
  let real = "";
  try {
    real = realpathSync.native(folder);
  } catch {
    // A folder that is not there keeps nothing.
  }
  if (!real) return { ...(await read()), irregular: "" };
  const id = JSON.stringify([real, folder, cwd, args, gitSettings(env), process.env.PATH || env.PATH || ""]);
  // A read of the same key running now: wait for it, then use what it kept only as any later command would (a usable
  // answer whose files are as they were), else read anew. A burst of commands in one folder starts one read, not one each.
  const running = keep ? reading.get(id) : undefined;
  if (running) await running.catch(() => null);
  const entry = keep ? kept.get(id) : undefined;
  // What the read is proven against: the kept answer's files, or for a first read the files of a plain repository.
  const proving = entry ? entry.files : keep ? plainRepositoryFiles(real, env) : null;
  const before = proving ? stampOf(proving) : null;
  if (entry?.usable && before.stamp === entry.stamp) return { ...entry.reads, irregular: "" };
  const pending = read();
  if (keep) reading.set(id, pending);
  let reads;
  try {
    reads = await pending;
  } finally {
    if (reading.get(id) === pending) reading.delete(id);
  }
  const { files, keepable } = decidingFiles(real, env, reads);
  const after = stampOf(files);
  const answer = { ...reads, irregular: after.irregular };
  if (!keep || !keepable || !after.keepable || after.irregular) {
    kept.delete(id);
    return answer;
  }
  const unchanged = Boolean(proving) && before.keepable && !before.irregular && sameList(proving, files) &&
    before.stamp === after.stamp;
  // A read that ran beside the one that made the kept answer usable never makes it unusable again while it holds.
  const current = kept.get(id);
  if (!unchanged && current?.usable && current.stamp === after.stamp && sameList(current.files, files)) return answer;
  remember(id, { files, stamp: after.stamp, reads, usable: unchanged });
  return answer;
}

export { keptGitRepositoryReads };
