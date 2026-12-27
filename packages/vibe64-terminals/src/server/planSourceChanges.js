// What the session's source looks like at one moment, and which of its files changed since: the facts behind
// the plan's "Updated 47 min ago · 12 files changed since" and the plan check at the end of a turn. A source state
// holds, for the session's source and each connected copy, its HEAD and the files Git reports changed or untracked
// there, each with its modification time and size (or "deleted"). A file changed since a state when HEAD moved
// over it, when it is changed now and was not then or changed again (another time or size), or when it was changed
// then and is not now (committed or put back). Vibe64 never reads more into it: which plan item a change belongs
// to is the AI's to judge.
import { lstat } from "node:fs/promises";
import path from "node:path";
import { sessionConnectedCopies } from "@local/vibe64-core/server/projectRepository";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { runSourceCommand } from "@local/vibe64-runtime/server/sourceCommand";
import { carryWorkPlanMark, readWorkPlanMark } from "./assistantWorkPlan.js";

const GIT_TIMEOUT_MS = 15_000;
const STATUS_BUFFER_BYTES = 16 * 1024 * 1024;
// The changed files a state records per repository; past it the state is cut and counts say "or more".
const RECORDED_FILES = 1000;
const COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

/**
 * The repositories a session's source is made of: its own and each connected copy, by name ("" for its own).
 * @param {{ metadata?: Record<string, string> }} session
 */
function sourceRepositories(session) {
  const source = sessionSourcePath(session);
  if (!source) return [];
  let copies = [];
  try {
    copies = sessionConnectedCopies(session);
  } catch {
    // Unreadable copy records are Save's and Update's to report; the session's own source still counts.
  }
  return [{ name: "", root: source }, ...copies.map((copy) => ({ name: copy.name, root: copy.path }))];
}

function git(root, args) {
  // No optional locks: reading the status never rewrites the session's index.
  return runSourceCommand("git", ["--no-optional-locks", "-C", root, ...args], {
    cwd: root,
    gitSafeDirectories: [root],
    maxBuffer: STATUS_BUFFER_BYTES,
    runtimes: ["git"],
    timeout: GIT_TIMEOUT_MS
  });
}

/**
 * HEAD and the changed and untracked paths of `git status --porcelain=v2 -z --branch`.
 * @param {string} output
 */
function parseStatus(output) {
  const fields = output.split("\0");
  let head = "";
  const paths = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (field.startsWith("# branch.oid ")) {
      const oid = field.slice("# branch.oid ".length).trim();
      head = COMMIT_ID.test(oid) ? oid : "";
    } else if (field.startsWith("1 ")) {
      paths.push(field.split(" ").slice(8).join(" "));
    } else if (field.startsWith("2 ")) {
      paths.push(field.split(" ").slice(9).join(" "));
      // A rename or copy is followed by the path it came from.
      paths.push(fields[index + 1]);
      index += 1;
    } else if (field.startsWith("u ")) {
      paths.push(field.split(" ").slice(10).join(" "));
    } else if (field.startsWith("? ")) {
      paths.push(field.slice(2));
    }
  }
  return { head, paths: [...new Set(paths.filter(Boolean))].sort() };
}

/** A changed file's signature: its modification time and size, or "deleted". */
async function fileSignature(root, relativePath) {
  const info = await lstat(path.join(root, relativePath)).catch((error) => error?.code === "ENOENT" ? null : Promise.reject(error));
  return info ? `${info.mtimeMs}:${info.size}` : "deleted";
}

/**
 * One repository now: its HEAD and each file Git reports changed or untracked there, with its signature; cut past
 * RECORDED_FILES files, unreadable when Git does not answer.
 * @param {{ name: string, root: string }} repository
 */
async function repositoryState({ name, root }) {
  const result = await git(root, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--no-renames"]);
  if (!result.ok) return { name, unreadable: true };
  const { head, paths } = parseStatus(result.stdout);
  const recorded = paths.slice(0, RECORDED_FILES);
  const signatures = await Promise.all(recorded.map((file) => fileSignature(root, file)));
  const files = Object.fromEntries(recorded.map((file, index) => [file, signatures[index]]));
  return { name, head, files, ...(paths.length > recorded.length ? { cut: true } : {}) };
}

/**
 * The session's source now: when it was read, and each repository's HEAD and changed files.
 * @param {{ metadata?: Record<string, string> }} session
 * @returns {Promise<{ at: string, repositories: object[] } | null>} null when the session has no source
 */
async function readSourceState(session) {
  const repositories = sourceRepositories(session);
  if (!repositories.length) return null;
  // Taken before Git reads anything: a file written while the state is read counts as changed after it.
  const at = new Date().toISOString();
  return { at, repositories: await Promise.all(repositories.map(repositoryState)) };
}

// A turn's record keeps each content id this long: enough to tell one file's contents apart, small in the request.
const CONTENT_ID_LENGTH = 16;
// Paths per Git call, well under any command line's limit.
const PATHS_PER_CALL = 200;
const chunks = (list) => Array.from({ length: Math.ceil(list.length / PATHS_PER_CALL) }, (_, index) =>
  list.slice(index * PATHS_PER_CALL, (index + 1) * PATHS_PER_CALL));

/**
 * What each file of a repository's working tree holds now, by content: Git's blob id for a regular file (shortened),
 * "deleted" for one that is gone, its signature for anything else (a symbolic link).
 * @param {string} root @param {string[]} files
 * @returns {Promise<Record<string, string>>}
 */
async function workingContents(root, files) {
  const kinds = await Promise.all(files.map((file) => lstat(path.join(root, file))
    .then((info) => (info.isFile() ? "file" : `${info.mtimeMs}:${info.size}`))
    .catch((error) => (error?.code === "ENOENT" ? "deleted" : Promise.reject(error)))));
  const contents = Object.fromEntries(files.map((file, index) => [file, kinds[index]]));
  for (const group of chunks(files.filter((file) => contents[file] === "file"))) {
    const result = await git(root, ["hash-object", "--no-filters", "--", ...group]);
    if (!result.ok) throw new Error(`Git could not read ${group.length} changed files of the session's source.`);
    result.stdout.trim().split("\n").forEach((id, index) => {
      contents[group[index]] = id.slice(0, CONTENT_ID_LENGTH);
    });
  }
  return contents;
}

/** What each of `files` held at commit `head`, by blob id (shortened), or "deleted" for a file the commit has not. */
async function committedContents(root, head, files) {
  const contents = Object.fromEntries(files.map((file) => [file, "deleted"]));
  if (!head) return contents;
  for (const group of chunks(files)) {
    const result = await git(root, ["ls-tree", "-r", "-z", "--full-tree", head, "--", ...group]);
    if (!result.ok) throw new Error(`Git could not read commit ${head} of the session's source.`);
    for (const entry of result.stdout.split("\0").filter(Boolean)) {
      const [meta, file] = entry.split("\t");
      contents[file] = meta.split(" ")[2].slice(0, CONTENT_ID_LENGTH);
    }
  }
  return contents;
}

/**
 * The session's source as an implementation turn starts, for telling afterwards which files the turn itself changed
 * (turnChangedFiles): each repository's HEAD and what each changed or untracked file holds, by content. Null for a
 * session with no source.
 * @param {{ metadata?: Record<string, string> }} session
 */
async function turnSourceStart(session) {
  const repositories = sourceRepositories(session);
  if (!repositories.length) return null;
  return {
    repositories: await Promise.all(repositories.map(async ({ name, root }) => {
      const result = await git(root, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--no-renames"]);
      if (!result.ok) return { name, unreadable: true };
      const { head, paths } = parseStatus(result.stdout);
      const recorded = paths.slice(0, RECORDED_FILES);
      const cut = paths.length > recorded.length ? { cut: true } : {};
      return { name, head, files: await workingContents(root, recorded), ...cut };
    }))
  };
}

/**
 * The files an implementation turn changed itself, since its start (turnSourceStart): each file changed now whose
 * content differs from what it held as the turn started (its recorded content, or its content at the HEAD of then).
 * A Save that committed files the turn found, and HEAD moved by Save or Update, change no file's content, so they are
 * never the turn's; a file that is no longer changed is not either. `more`: a repository could not be read, a file
 * the start did not record (past its limit) changed, or more files are changed now than a list keeps. Null when there
 * is nothing to compare.
 * @param {Awaited<ReturnType<typeof turnSourceStart>>} start
 * @param {{ metadata?: Record<string, string> }} session
 * @returns {Promise<{ files: string[], more: boolean } | null>}
 */
async function turnChangedFiles(start, session) {
  if (!Array.isArray(start?.repositories)) return null;
  const changed = [];
  let more = false;
  for (const { name, root } of sourceRepositories(session)) {
    const earlier = start.repositories.find((repository) => repository.name === name);
    const result = await git(root, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--no-renames"]);
    if (!earlier || earlier.unreadable || !result.ok) {
      more = true;
      continue;
    }
    const all = parseStatus(result.stdout).paths;
    // Past RECORDED_FILES the list is cut, so it may leave out files the turn changed.
    if (all.length > RECORDED_FILES) more = true;
    const paths = all.slice(0, RECORDED_FILES);
    const unrecorded = paths.filter((file) => !(file in earlier.files));
    const [now, committed] = await Promise.all([workingContents(root, paths), committedContents(root, earlier.head, unrecorded)]);
    for (const file of paths) {
      if (now[file] === (earlier.files[file] ?? committed[file])) continue;
      if (earlier.cut && !(file in earlier.files)) more = true;
      else changed.push(name ? `connected/${name}/${file}` : file);
    }
  }
  return { files: changed.sort(), more };
}

/**
 * The session's source now, from its source descriptor (which leaves the connected copies out) and the session's
 * connected copies record.
 * @param {{ readMetadataValue: (sessionId: string, name: string) => Promise<string | undefined> }} store
 * @param {string} sessionId
 * @param {{ metadata?: Record<string, string> }} descriptor
 */
async function sessionSourceState(store, sessionId, descriptor) {
  const copies = await store.readMetadataValue(sessionId, "connected_copies") || "";
  return readSourceState({ ...descriptor, sessionId, metadata: { ...descriptor.metadata, connected_copies: copies } });
}

// What one commit's move to another touched never changes, so each repository asks Git once per pair of commits: the
// plan view reads its count again on every plan change, and HEAD stays where the AI's last commit left it.
const HEAD_CHANGES_KEPT = 256;
// readable-check: allow no-process-state - per-process: Git's answer for each pair of commits, which never changes
const headChangesRead = new Map();

/** The paths HEAD's move from one commit to another changed, or null when Git can't tell (a commit is gone). */
function headChanges(root, from, to) {
  if (!from || !to || from === to) return Promise.resolve([]);
  const key = [root, from, to].join("\0");
  const kept = headChangesRead.get(key);
  if (kept) return kept;
  const read = git(root, ["diff", "--name-only", "-z", "--no-renames", from, to, "--"])
    .then((result) => result.ok ? result.stdout.split("\0").filter(Boolean) : null);
  headChangesRead.set(key, read);
  // Only an answer is kept: Git asked again may find a commit it could not read.
  const forget = () => {
    if (headChangesRead.get(key) === read) headChangesRead.delete(key);
  };
  read.then((paths) => paths === null && forget(), forget);
  while (headChangesRead.size > HEAD_CHANGES_KEPT) headChangesRead.delete(headChangesRead.keys().next().value);
  return read;
}

/**
 * The files of the session's source that changed since an earlier state, and whether there may be more than counted
 * (a state was cut, a repository unreadable, or HEAD moved from a commit Git no longer has).
 * @param {{ at: string, repositories: object[] } | null} before
 * @param {{ metadata?: Record<string, string> }} session
 * @returns {Promise<{ files: string[], more: boolean } | null>} null when there is nothing to compare
 */
async function sourceChangesSince(before, session) {
  if (!before?.repositories) return null;
  const now = await readSourceState(session);
  if (!now) return null;
  const changed = new Set();
  let more = false;
  const roots = new Map(sourceRepositories(session).map((repository) => [repository.name, repository.root]));
  const earlierOf = (current) => before.repositories.find((repository) => repository.name === current.name);
  // Every repository's HEAD move is read at once.
  const moves = await Promise.all(now.repositories.map((current) => {
    const earlier = earlierOf(current);
    return earlier && !current.unreadable && !earlier.unreadable
      ? headChanges(roots.get(current.name), earlier.head, current.head) : [];
  }));
  for (const [index, current] of now.repositories.entries()) {
    const earlier = earlierOf(current);
    const prefix = current.name ? `connected/${current.name}/` : "";
    if (current.unreadable || earlier?.unreadable) {
      more = true;
      continue;
    }
    const add = (file) => changed.add(prefix + file);
    const previousFiles = earlier?.files || {};
    if (earlier) {
      const moved = moves[index];
      if (moved === null) more = true;
      else moved.forEach(add);
    }
    for (const [file, signature] of Object.entries(current.files)) {
      if (previousFiles[file] === signature) continue;
      // A file the earlier, cut state did not record may have been changed then already: only a later write counts.
      if (earlier?.cut && !(file in previousFiles) && signature !== "deleted" &&
          Number(signature.split(":")[0]) <= Date.parse(before.at)) continue;
      add(file);
    }
    for (const file of Object.keys(previousFiles)) {
      if (!(file in current.files)) add(file);
    }
    if (current.cut || earlier?.cut) more = true;
  }
  return { files: [...changed].sort(), more };
}

// The plan view's count is read again at most this often per plan: each change event reads the summary.
const PLAN_CHANGES_TTL_MS = 5_000;
const PLAN_CHANGES_KEPT = 256;
// readable-check: allow no-process-state - per-process: each plan's changed-file count, kept for five seconds
const planChangesRead = new Map();

/**
 * How many of the session's files changed since the AI last brought the current plan up to date (its mark), or null
 * when no mark records the source then.
 * @param {object} context the plan's context, with the session and its metadata
 * @returns {Promise<{ files: number, more: boolean } | null>}
 */
async function planChangesSinceMark(context) {
  const mark = await readWorkPlanMark(context);
  if (!mark?.source) return null;
  const key = [context.runtime.stateRoot || "", context.session.sessionId, context.routingConversationId || "", mark.at, mark.source.at]
    .join("\0");
  const kept = planChangesRead.get(key);
  if (kept && kept.until > Date.now()) return kept.read;
  const carried = mark.carried?.files || [];
  const read = sourceChangesSince(mark.source, context.session).then((changes) => changes && {
    files: new Set([...carried, ...changes.files]).size,
    more: changes.more || Boolean(mark.carried?.more)
  });
  planChangesRead.set(key, { until: Date.now() + PLAN_CHANGES_TTL_MS, read });
  read.catch(() => planChangesRead.delete(key));
  while (planChangesRead.size > PLAN_CHANGES_KEPT) planChangesRead.delete(planChangesRead.keys().next().value);
  return read;
}

/**
 * Update brings main's commits into the session, which are no work of the session's: the plan's count of files changed
 * since its last update must not take them for the session's (8 Dec 2026: "2881 files changed since the plan's last
 * update", nearly all from another session's save). Runs `update`; once it succeeds, the Main chat plan's mark goes on
 * from the source Update left, carrying the files the session itself had changed since the mark before it. An Update
 * that fails, or a mark the AI wrote meanwhile, moves nothing. Never fails Update for the count's sake.
 * @param {{ runtime: object, session: { sessionId: string, metadata?: Record<string, string> } }} context
 * @param {() => Promise<T>} update
 * @returns {Promise<T>} what `update` answers
 * @template T
 */
async function carryPlanMarkOverUpdate(context, update) {
  const mark = await readWorkPlanMark(context).catch(() => null);
  const own = mark?.source ? await sourceChangesSince(mark.source, context.session).catch(() => null) : null;
  const result = await update();
  if (own) {
    const carried = {
      files: [...new Set([...(mark.carried?.files || []), ...own.files])].sort(),
      more: own.more || Boolean(mark.carried?.more)
    };
    const after = await readSourceState(context.session).catch(() => null);
    if (after) await carryWorkPlanMark(context, mark, after, carried).catch(() => {});
  }
  return result;
}

export {
  carryPlanMarkOverUpdate, parseStatus, planChangesSinceMark, readSourceState, repositoryState, sessionSourceState, sourceChangesSince,
  turnChangedFiles, turnSourceStart
};
