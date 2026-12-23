// Read coverage: which of a session's files (paths or globs, named from its source's root) its agents received in full,
// partly or not at all, as each file is at a commit (`at`: a commit of the session's source) or, by default, in the
// working tree. A read counts for a file when the lines it received are that file's lines there, whenever it was read:
// a file is received in full when such reads cover its first line to its last (an empty file: one read of it). Each read
// comes with its evidence (engine, agent, transcript, time, range, the file's line count then, a hash of its lines) and
// whether it matches the file. A window (since a marker, a time or a turn) and a brief filter narrow which reads count:
// who read and when. It knows nothing of plans, passes or Genesis: its consumers judge.
//
// It sees only what this session's agents recorded: reads in other sessions, or in transcripts an engine no longer keeps,
// are not there, and an engine with no reader and no recorded hook read (OpenCode before its hook) is named, never
// counted.
//
// Reads come from the engines' own hooks, recorded as they happen in the session's read log (readCoverageHooks.js), and
// from the engines' transcripts (readCoverageReads.js), both indexed once: the index, `index.json` in its state
// directory, keeps each transcript's cursor, the log's, and every read found, so a query costs what was written since the
// last one and the files it asks about, never the session's whole history again. A session's queries share one index,
// one at a time.
import { glob, lstat, mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { usageError } from "../commandUsageError.js";
import { createKeyedQueue } from "@local/vibe64-core/server/keyedOperations";
import { COMMIT_ID } from "@local/vibe64-core/server/savedVersions";
import { ENGINE_NAMES, HOOK_LOG, scanHookLog } from "./readCoverageHooks.js";
import { fileLines, rangeHash, scanTranscript, transcriptBrief } from "./readCoverageReads.js";
import { sourceGit } from "./sourceGit.js";

const INDEX_NAME = "index.json";
// The reads an index keeps, the oldest dropped first: far more than any session's agents make.
const INDEX_READS = 200_000;
// How many of a file's reads a query returns, the latest; its counts use them all.
const READS_SHOWN = 50;
// What a helper agent's brief keeps for a query to match: the opening of its first messages.
const BRIEF_CHARACTERS = 64 * 1024;

const indexQueue = createKeyedQueue();

const coverageError = usageError;
// 1 until 12 Dec 2026, when helper agents' Read results, which version 1 never found, began to count: a version 1 index
// is read again from the transcripts' start.
const INDEX_SCHEMA = 2;

async function readIndex(directory) {
  const text = await readFile(path.join(directory, INDEX_NAME), "utf8").catch((error) => error?.code === "ENOENT" ? null : Promise.reject(error));
  const index = text === null ? null : JSON.parse(text);
  return index?.schemaVersion === INDEX_SCHEMA ? index : { schemaVersion: INDEX_SCHEMA, transcripts: {}, reads: [] };
}

async function writeIndex(directory, index) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFileAtomic(path.join(directory, INDEX_NAME), JSON.stringify(index), { fileMode: 0o600 });
}

/** Everything a refresh moves: each transcript's place, kind and brief, the read log's place, and the reads. */
function indexCursors(index) {
  const transcripts = Object.entries(index.transcripts)
    .map(([file, state]) => `${file}\0${state.offset}\0${state.ino}\0${state.kind}\0${state.brief !== undefined}`);
  return [...transcripts, `${index.hooks?.offset}\0${index.hooks?.ino}`, index.reads.length,
    Object.keys(index.hookBriefs || {}).length].join("\n");
}

/** A marker: where each transcript ends, as the index has read it. */
function encodeMarker(index) {
  const cursors = Object.fromEntries(Object.entries(index.transcripts)
    .map(([file, state]) => [file, { offset: state.offset, ino: state.ino }]));
  return Buffer.from(JSON.stringify({ v: 1, cursors })).toString("base64url");
}

function decodeMarker(marker) {
  try {
    const value = JSON.parse(Buffer.from(String(marker), "base64url").toString("utf8"));
    if (value?.v === 1 && value.cursors && typeof value.cursors === "object") return value.cursors;
  } catch {
    // Refused below.
  }
  throw coverageError("That marker is not one `coverage mark` gave. Take a new one.", "vibe64_read_coverage_marker_invalid");
}

/** The cursors a marker holds, for a consumer that keeps them. @param {string} marker */
function markerCursors(marker) {
  return decodeMarker(marker);
}

/** The engines in use whose reads Vibe64 cannot measure: an engine whose hooks recorded reads here is measured. */
const unmeasuredEngines = (listing, index) => (listing.unmeasured || [])
  .filter((name) => !index.hooks.engines.some((engine) => ENGINE_NAMES[engine] === name));

// A file's name from the source's root, as queries name it.
const nameOf = (sourceRoot, file) => path.relative(sourceRoot, file).split(path.sep).join("/");

/**
 * What a query judges against: the working tree, or the files of a commit of the session's source. Each gives the
 * files a glob matches and a file's lines there (null when it has none there), after `load` read many at once.
 */
async function queryTarget(sourceRoot, at, git, readSourceFile) {
  if (at === undefined || at === null || at === "") {
    return {
      at: { tree: "working" },
      async matching(pattern) {
        const matches = [];
        for await (const match of glob(pattern, { cwd: sourceRoot })) {
          if ((await lstat(path.join(sourceRoot, match)).catch(() => null))?.isFile()) matches.push(match.split(path.sep).join("/"));
        }
        return matches;
      },
      isFile: async (name) => Boolean((await lstat(path.join(sourceRoot, name)).catch(() => null))?.isFile()),
      // A working tree's files are read as they are asked for.
      load: async () => {},
      async lines(name) {
        const full = path.join(sourceRoot, name);
        return (await lstat(full).catch(() => null))?.isFile() ? fileLines(await readSourceFile(full)) : null;
      }
    };
  }
  const unknown = () => coverageError(`${at} is no commit of this session's source.`, "vibe64_read_coverage_commit_unknown");
  if (typeof at !== "string" || at.startsWith("-")) throw unknown();
  // A full commit id needs no Git call to name it; any other name (HEAD, a short id) is resolved first.
  const commit = COMMIT_ID.test(at)
    ? at
    : (await git(sourceRoot, ["rev-parse", "--verify", "--quiet", `${at}^{commit}`]).catch(() => "")).trim();
  if (!COMMIT_ID.test(commit)) throw unknown();
  const listed = await git(sourceRoot, ["ls-tree", "-r", "-z", "--name-only", commit]).catch(() => null);
  if (listed === null) throw unknown();
  const tree = new Set(listed.split("\0").filter(Boolean));
  const loaded = new Map();
  return {
    at: { commit },
    matching: async (pattern) => [...tree].filter((name) => path.posix.matchesGlob(name, pattern)),
    isFile: async (name) => tree.has(name),
    // Many files' lines at once (commitBlobs): a query reads each file there once, never one Git call a file.
    async load(names) {
      const found = await commitBlobs(git, sourceRoot, commit, names.filter((name) => tree.has(name)));
      for (const [name, lines] of found) loaded.set(name, lines);
    },
    lines: async (name) => loaded.get(name) ??
      (tree.has(name) ? fileLines(await git(sourceRoot, ["cat-file", "blob", `${commit}:${name}`])) : null)
  };
}

/**
 * Files' lines at a commit from one `git cat-file --batch`: each object's header (`<id> blob <size>`), its bytes and a
 * newline. Git's output comes back as UTF-8 text, read again as bytes; when they don't line up (a file that is no UTF-8)
 * none is kept, and each file is read on its own.
 * @returns {Promise<Map<string, string[]>>}
 */
async function commitBlobs(git, sourceRoot, commit, names) {
  const asked = names.filter((name) => !name.includes("\n"));
  if (!asked.length) return new Map();
  const output = await git(sourceRoot, ["cat-file", "--batch"], { input: asked.map((name) => `${commit}:${name}\n`).join("") })
    .catch(() => "");
  const bytes = Buffer.from(output, "utf8");
  const found = new Map();
  let offset = 0;
  for (const name of asked) {
    const end = bytes.indexOf(10, offset);
    const header = end < 0 ? null : /^[a-f0-9]{40,64} blob (\d+)$/u.exec(bytes.subarray(offset, end).toString("utf8"));
    const start = end + 1;
    const size = header ? Number(header[1]) : -1;
    if (!header || bytes[start + size] !== 10) return new Map();
    found.set(name, fileLines(bytes.subarray(start, start + size).toString("utf8")));
    offset = start + size + 1;
  }
  return offset === bytes.length ? found : new Map();
}

/**
 * The files a query names: each path as given, each glob's matching files, in order, once each. A name that is a file
 * is that file, a glob's characters in it or not, as `src/pages/[slug].vue` is.
 */
async function queryFiles(target, files) {
  const names = [];
  for (const entry of files) {
    const name = path.posix.normalize(entry);
    if (/[*?[{]/u.test(entry) && !await target.isFile(name)) for (const match of (await target.matching(entry)).sort()) names.push(match);
    else names.push(name);
  }
  return [...new Set(names)];
}

/** The lines read as joined runs, `[[start, end], ...]` in order: what a range of the file is judged against. */
function lineRuns(received) {
  const runs = [];
  for (const line of [...received].sort((a, b) => a - b)) {
    const last = runs.at(-1);
    if (last && line === last[1] + 1) last[1] = line;
    else runs.push([line, line]);
  }
  return runs;
}

/**
 * One file's coverage from the reads that count: each read's evidence and whether it matches the file at the target.
 * @param {{ isFile: (name: string) => Promise<boolean>, lines: (name: string) => Promise<string[] | null> }} target
 * @param {string} name
 * @param {object[]} reads
 */
async function fileCoverage(target, name, reads) {
  // A file no read reached needs no content, in the working tree as at a commit: it is there or not.
  if (!reads.length) {
    return { path: name, exists: await target.isFile(name), lines: null, status: "none", linesReceived: 0, linesRead: [], staleReads: 0, reads: [] };
  }
  const lines = await target.lines(name);
  // Reads of the same range (a hook's and its transcript's record of one read) hash its lines once.
  const hashes = new Map();
  const hashOf = (start, end) => {
    const key = `${start}:${end}`;
    if (!hashes.has(key)) hashes.set(key, rangeHash(lines, start, end));
    return hashes.get(key);
  };
  const evidence = reads.map((read) => ({
    engine: read.engine,
    agent: read.agent,
    transcript: read.transcript,
    at: read.at,
    start: read.start,
    end: read.end,
    total: read.total,
    hash: read.hash,
    matches: Boolean(lines) && read.total === lines.length && read.end <= lines.length &&
      hashOf(read.start, read.end) === read.hash
  }));
  const received = new Set();
  for (const read of evidence) if (read.matches) for (let line = read.start; line <= read.end; line += 1) received.add(line);
  const inFull = Boolean(lines) && (lines.length ? received.size === lines.length : evidence.some((read) => read.matches));
  return {
    path: name,
    exists: Boolean(lines),
    lines: lines ? lines.length : null,
    status: inFull ? "full" : lines && evidence.length ? "partial" : "none",
    linesReceived: received.size,
    linesRead: lineRuns(received),
    staleReads: evidence.filter((read) => !read.matches).length,
    reads: evidence.slice(-READS_SHOWN)
  };
}

/**
 * A file's coverage at whichever version its reads saw, for a file every version of which is the caller's to accept
 * (versions' `at: null`), in fileCoverage's shape: full once the reads that saw one line count cover every one of its
 * lines, whatever the file holds now (the session's own changes since keep it read). A read that saw the file empty
 * counts only while it is empty now: an empty file read once is not read for good once it holds lines. linesRead are
 * the lines of the version read in full, else of the version as long as the file is now.
 * @param {{ lines: (name: string) => Promise<string[] | null> }} target the file as it is now
 * @param {string} name
 * @param {{ start: number, end: number, total: number }[]} reads
 */
async function anyVersionCoverage(target, name, reads) {
  const lines = await target.lines(name);
  const count = lines ? lines.length : null;
  const evidence = reads.map((read) => ({
    engine: read.engine,
    agent: read.agent,
    transcript: read.transcript,
    at: read.at,
    start: read.start,
    end: read.end,
    total: read.total,
    hash: read.hash,
    matches: count !== null && Number.isInteger(read.total) && read.total >= 0 && (read.total > 0 || count === 0)
  }));
  // The lines received of each version, by the line count its reads saw.
  const byTotal = new Map();
  for (const read of evidence) {
    if (!read.matches) continue;
    const received = byTotal.get(read.total) || new Set();
    for (let line = Math.max(1, read.start); line <= Math.min(read.end, read.total); line += 1) received.add(line);
    byTotal.set(read.total, received);
  }
  const full = [...byTotal].find(([total, received]) => received.size === total);
  const received = full ? full[1] : byTotal.get(count) || new Set();
  return {
    path: name,
    exists: count !== null,
    lines: count,
    status: full ? "full" : count !== null && evidence.length ? "partial" : "none",
    linesReceived: received.size,
    linesRead: lineRuns(received),
    staleReads: evidence.filter((read) => !read.matches).length,
    reads: evidence.slice(-READS_SHOWN)
  };
}

/**
 * Read coverage over a session's agents.
 * @param {object} options
 * @param {string} options.sourceRoot the session's source, which names the files
 * @param {() => Promise<{ main: string[], helpers: string[], unmeasured?: string[] }>} options.transcripts the
 *   conversation's own transcripts, its helper agents', and the engines in use Vibe64 cannot measure
 * @param {string} options.stateDirectory where the index is kept
 * @param {(turn: string) => Promise<string | null>} options.resolveTurn a turn's start time, or null when unknown
 * @param {(root: string, args: string[]) => Promise<string>} [options.git] Git in the session's source
 * @param {(file: string) => Promise<string>} [options.readSourceFile] a working-tree file's text
 */
function createReadCoverage({
  sourceRoot, transcripts, stateDirectory, resolveTurn, git = sourceGit, readSourceFile = (file) => readFile(file, "utf8")
}) {
  /** Reads the transcripts' new lines into the index, and returns it with the listing it read. */
  async function refresh() {
    const listing = await transcripts();
    const index = await readIndex(stateDirectory);
    const before = indexCursors(index);
    const kinds = [...listing.main.map((file) => [file, "main"]), ...listing.helpers.map((file) => [file, "helper"])];
    for (const [file, kind] of kinds) {
      const state = index.transcripts[file] ||= { offset: 0, ino: null };
      state.kind = kind;
      if (kind === "helper" && state.brief === undefined) {
        state.brief = (await transcriptBrief(file).catch(() => "")).slice(0, BRIEF_CHARACTERS);
      }
      await scanTranscript(file, state, (read) => index.reads.push({ transcript: file, ...read }));
    }
    await scanHooks(index);
    if (index.reads.length > INDEX_READS) index.reads.splice(0, index.reads.length - INDEX_READS);
    // Written only when something is new: a query that finds nothing leaves the index as it was.
    if (indexCursors(index) !== before) await writeIndex(stateDirectory, index);
    return { index, listing };
  }

  // The session's read log (readCoverageHooks.js): each engine's hooks' reads, from where the last scan stopped. An agent
  // without a transcript (OpenCode's) is known by its log name, its place in the window the log's own.
  async function scanHooks(index) {
    const hooks = index.hooks ||= { offset: 0, ino: null, engines: [] };
    const logged = [];
    await scanHookLog(stateDirectory, hooks, (record, offset) => {
      if (typeof record?.transcript !== "string") return;
      if (record.type === "brief") {
        (index.hookBriefs ||= {})[record.transcript] = String(record.brief || "").slice(0, BRIEF_CHARACTERS);
      } else if (record.type === "read") {
        const { type: _type, ...read } = record;
        index.reads.push({ ...read, offset: read.offset ?? offset });
        if (!hooks.engines.includes(read.engine)) hooks.engines.push(read.engine);
        if (!path.isAbsolute(read.transcript)) logged.push(read);
      }
    });
    for (const read of logged) index.transcripts[read.transcript] ||= { kind: read.agent, log: true };
    for (const state of Object.values(index.transcripts)) if (state.log) Object.assign(state, { offset: hooks.offset, ino: hooks.ino });
  }

  // Whether a read falls in the window: after the marker's cursor for its transcript (all of a transcript the marker
  // never saw, or one replaced since), or at or after the window's time.
  async function windowTest(since) {
    if (!since) return { window: null, test: () => true };
    if (since.marker !== undefined) {
      const cursors = decodeMarker(since.marker);
      return {
        window: { marker: since.marker },
        test: (read, index) => {
          const cursor = cursors[read.transcript];
          return !cursor || cursor.ino !== index.transcripts[read.transcript]?.ino || read.offset >= cursor.offset;
        }
      };
    }
    let time = since.time;
    const window = {};
    if (since.turn !== undefined) {
      time = await resolveTurn(String(since.turn));
      if (!time) throw coverageError(`No turn ${since.turn} is known in this session.`, "vibe64_read_coverage_turn_unknown");
      window.turn = since.turn;
    }
    if (!Number.isFinite(Date.parse(time))) throw coverageError("A window's time is an ISO date and time.", "vibe64_read_coverage_window_invalid");
    window.time = time;
    const from = Date.parse(time);
    return { window, test: (read) => Boolean(read.at) && Date.parse(read.at) >= from };
  }

  /**
   * @param {{ files: string[], at?: string, since?: { marker: string } | { time: string } | { turn: string },
   *   agents?: { briefIncludes?: string }, versions?: { at: string | null, files: string[] }[] }} query at: a commit of the
   *   session's source; the working tree without one. versions: where a file of the query that is not received in full
   *   there was before, judged by the same reads, in order until one has it in full; returned as `versions`, each file
   *   read there once, and a commit no such file needs costs nothing; `at: null` judges its files by their full reads of any
   *   version (anyVersionCoverage), for files the caller knows no one else changed
   */
  function read({ files, at, since = null, agents = {}, versions = [] }) {
    return indexQueue.run(stateDirectory, async () => {
      if (!Array.isArray(files) || !files.length || files.some((file) => typeof file !== "string" || !file.trim())) {
        throw coverageError("Name the files to check: paths or globs from the source's root.", "vibe64_read_coverage_files_required");
      }
      const target = await queryTarget(sourceRoot, at, git, readSourceFile);
      const { window, test } = await windowTest(since);
      const { index, listing } = await refresh();
      // A hook's read names its agent; a transcript's read, its transcript's.
      const counted = (read) => {
        const state = index.transcripts[read.transcript];
        const kind = state?.kind ?? read.agent;
        const brief = index.hookBriefs?.[read.transcript] ?? state?.brief ?? "";
        if (!kind || kind === "helper" && agents.briefIncludes && !String(brief).includes(agents.briefIncludes)) return false;
        return test(read, index);
      };
      const byFile = new Map();
      for (const entry of index.reads) {
        if (!counted(entry)) continue;
        const name = nameOf(sourceRoot, entry.file);
        if (!byFile.has(name)) byFile.set(name, []);
        byFile.get(name).push({ ...entry, agent: index.transcripts[entry.transcript]?.kind ?? entry.agent });
      }
      const names = await queryFiles(target, files);
      await target.load(names.filter((name) => byFile.has(name)));
      const covered = await Promise.all(names.map((name) => fileCoverage(target, name, byFile.get(name) || [])));
      const unread = new Set(covered.filter((file) => file.exists && file.status !== "full").map((file) => file.path));
      const judged = [];
      for (const version of versions) {
        const asked = version.files.filter((name) => unread.has(name) && byFile.has(name));
        if (!asked.length) continue;
        if (version.at === null) {
          const found = await Promise.all(asked.map((name) => anyVersionCoverage(target, name, byFile.get(name))));
          for (const file of found) if (file.status === "full") unread.delete(file.path);
          judged.push({ at: null, files: found });
          continue;
        }
        const there = await queryTarget(sourceRoot, version.at, git, readSourceFile);
        await there.load(asked);
        const found = await Promise.all(asked.map((name) => fileCoverage(there, name, byFile.get(name))));
        for (const file of found) if (file.status === "full") unread.delete(file.path);
        judged.push({ at: there.at, files: found });
      }
      const count = (status) => covered.filter((file) => file.status === status).length;
      return {
        at: target.at,
        since: window,
        unmeasured: unmeasuredEngines(listing, index),
        transcripts: { main: listing.main.length, helpers: listing.helpers.length },
        counts: { files: covered.length, full: count("full"), partial: count("partial"), none: count("none") },
        files: covered,
        ...(versions.length ? { versions: judged } : {})
      };
    });
  }

  /**
   * Where the reads a query would find stand, read without the index or a transcript's lines (a busy session's index is
   * many megabytes): the transcripts listed, each one's kind, size, change time and inode, the read log's, and the engines
   * in use Vibe64 cannot measure. It moves exactly when a query could find new reads (an engine measured by its hooks
   * shows in the read log's), and stays as it is when a query reads them into the index, so deepRunCoverage.js keeps a
   * deep run's counts by it at the cost of one stat a transcript.
   * @returns {Promise<string>}
   */
  async function generation() {
    const listing = await transcripts();
    const stamp = async (file) => {
      const info = await stat(file, { bigint: true }).catch(() => null);
      return info ? `${info.size}\0${info.mtimeNs}\0${info.ino}` : "gone";
    };
    const kinds = [...listing.main.map((file) => ["main", file]), ...listing.helpers.map((file) => ["helper", file])];
    const lines = await Promise.all(kinds.map(async ([kind, file]) => `${kind}\0${file}\0${await stamp(file)}`));
    lines.push(`log\0${await stamp(path.join(stateDirectory, HOOK_LOG))}`, `unmeasured\0${(listing.unmeasured || []).join(",")}`);
    return lines.join("\n");
  }

  /** A marker for where every transcript ends now: a later query since it counts only the reads after it. */
  function mark() {
    return indexQueue.run(stateDirectory, async () => encodeMarker((await refresh()).index));
  }

  return Object.freeze({
    read,
    mark,
    generation
  });
}

export { coverageError, createReadCoverage, markerCursors };
