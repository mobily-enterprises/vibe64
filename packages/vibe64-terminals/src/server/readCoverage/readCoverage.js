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
// directory, keeps each transcript's cursor and the log's, and `reads.jsonl` beside it every read found, one a line, new
// ones appended. This process keeps the index it last read or wrote in memory while both files are as it left them, so a
// query costs what was written since the last one and the files it asks about, never the session's whole history again
// (23 Dec 2026: parsing and rewriting a whole 70 MB index at every plan command of a Master pass queued them for
// minutes). A session's queries share one index, one at a time.
import { appendFile, glob, lstat, mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { usageError } from "../commandUsageError.js";
import { createKeyedQueue } from "@local/vibe64-core/server/keyedOperations";
import { COMMIT_ID } from "@local/vibe64-core/server/savedVersions";
import { ENGINE_NAMES, HOOK_LOG, scanHookLog } from "./readCoverageHooks.js";
import { fileLines, rangeHash, scanTranscript, transcriptBrief } from "./readCoverageReads.js";
import { sourceGit } from "./sourceGit.js";

const INDEX_NAME = "index.json";
const READS_NAME = "reads.jsonl";
// The reads an index keeps, the oldest dropped first: far more than any session's agents make. The oldest go once there
// are a quarter more, so the reads file is rewritten that rarely.
const INDEX_READS = 200_000;
const INDEX_READS_TRIMMED_AT = INDEX_READS * 1.25;
// How many of a file's reads a query returns, the latest; its counts use them all.
const READS_SHOWN = 50;
// What a helper agent's brief keeps for a query to match: the opening of its first messages.
const BRIEF_CHARACTERS = 64 * 1024;

const indexQueue = createKeyedQueue();

const coverageError = usageError;
// 1 until 12 Dec 2026, when helper agents' Read results, which version 1 never found, began to count: a version 1 index
// is read again from the transcripts' start. 2 until 23 Dec 2026 held its reads inline, and is taken as it is, its reads
// written to the reads file once. 3: the reads in `reads.jsonl`, `index.json` their count (`reads`) and `appended`, how
// many reads it ever took, which only grows.
const INDEX_SCHEMA = 3;
// The index this process last read or wrote, by state directory, with the files' stamps as it left them: the sessions
// queried last, so a busy session's reads (tens of megabytes in memory) are kept for a few sessions only.
// readable-check: allow no-process-state - per-process: a cache of files on disk, used only while their stamps match
const loadedIndexes = new Map();
const LOADED_INDEXES = 4;

/** Keeps a session's index as the latest one loaded. */
function keepLoaded(directory, entry) {
  loadedIndexes.delete(directory);
  loadedIndexes.set(directory, entry);
  while (loadedIndexes.size > LOADED_INDEXES) loadedIndexes.delete(loadedIndexes.keys().next().value);
}

/**
 * A file's size and inode: only this module writes the index's files, the index by replacing it (a new inode) and the
 * reads file by replacing it or appending to it (a new size). "none" for no file.
 */
async function fileStamp(file) {
  const info = await stat(file, { bigint: true }).catch((error) => error?.code === "ENOENT" ? null : Promise.reject(error));
  return info ? `${info.size}\0${info.ino}` : "none";
}

const indexStamp = async (directory) =>
  `${await fileStamp(path.join(directory, INDEX_NAME))}\n${await fileStamp(path.join(directory, READS_NAME))}`;

/**
 * The index, its reads in memory (`reads`), with how many of them the reads file holds (`readsOnDisk`) and whether it
 * must be written again whole (`rewrite`): kept from this process's last read or write while both files are as it left
 * them, else read. Lines past the index's count (a write cut between the reads and the index) are dropped; a reads file
 * shorter than the count, or unreadable, starts the index again from the transcripts.
 */
async function readIndex(directory) {
  const stamp = await indexStamp(directory);
  const kept = loadedIndexes.get(directory);
  if (kept?.stamp === stamp) return kept.index;
  loadedIndexes.delete(directory);
  const text = await readFile(path.join(directory, INDEX_NAME), "utf8").catch((error) => error?.code === "ENOENT" ? null : Promise.reject(error));
  const stored = text === null ? null : JSON.parse(text);
  const fresh = { schemaVersion: INDEX_SCHEMA, transcripts: {}, reads: [], appended: 0, readsOnDisk: 0, rewrite: true };
  if (stored?.schemaVersion === 2 && Array.isArray(stored.reads)) {
    return { ...stored, schemaVersion: INDEX_SCHEMA, appended: stored.reads.length, readsOnDisk: 0, rewrite: true };
  }
  if (stored?.schemaVersion !== INDEX_SCHEMA || !Number.isSafeInteger(stored.reads) || stored.reads < 0) return fresh;
  const lines = (await readFile(path.join(directory, READS_NAME), "utf8").catch(() => "")).split("\n");
  // Whole lines only: the last piece follows the last newline.
  if (lines.length - 1 < stored.reads) return fresh;
  let reads;
  try {
    reads = lines.slice(0, stored.reads).map((line) => JSON.parse(line));
  } catch {
    return fresh;
  }
  const index = { ...stored, reads, readsOnDisk: reads.length, rewrite: lines.length - 1 > stored.reads };
  if (!index.rewrite) keepLoaded(directory, { index, stamp });
  return index;
}

/** Appends the reads new since the last write (or writes them all, when it must), then the index. */
async function writeIndex(directory, index) {
  loadedIndexes.delete(directory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const readsFile = path.join(directory, READS_NAME);
  const lines = (reads) => reads.map((read) => JSON.stringify(read) + "\n").join("");
  if (index.rewrite) {
    await writeFileAtomic(readsFile, lines(index.reads), { fileMode: 0o600 });
  } else if (index.reads.length > index.readsOnDisk) {
    await appendFile(readsFile, lines(index.reads.slice(index.readsOnDisk)), { mode: 0o600 });
  }
  index.readsOnDisk = index.reads.length;
  index.rewrite = false;
  const { reads, readsOnDisk: _onDisk, rewrite: _rewrite, ...state } = index;
  await writeFileAtomic(path.join(directory, INDEX_NAME), JSON.stringify({ ...state, reads: reads.length }), { fileMode: 0o600 });
  keepLoaded(directory, { index, stamp: await indexStamp(directory) });
}

/** Everything a refresh moves: each transcript's place, kind and brief, the read log's place, and the reads. */
function indexCursors(index) {
  const transcripts = Object.entries(index.transcripts)
    .map(([file, state]) => `${file}\0${state.offset}\0${state.ino}\0${state.kind}\0${state.brief !== undefined}`);
  return [...transcripts, `${index.hooks?.offset}\0${index.hooks?.ino}`, index.appended,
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

/**
 * Where the reads a query counts stand (readsStamp): how many reads the index ever took, the briefs the read log gave
 * and the engines it cannot measure.
 */
const stampOf = ({ index, listing }) =>
  [index.appended, Object.keys(index.hookBriefs || {}).length, unmeasuredEngines(listing, index).join(",")].join("\0");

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
 * A version's target in a connected copy (`root`, named from the source's root): the copy's commit `at`, its files
 * named as the query names them (`../connected/<name>/<file>`), so a file of the copy the session changed is judged at
 * the copy's own commit before the change, never the source's (deepRunCoverage.js ownChangeVersions).
 * @param {string} sourceRoot
 * @param {{ at: string, root: string }} version
 */
async function copyTarget(sourceRoot, version, git, readSourceFile) {
  const prefix = `${path.posix.normalize(version.root).replace(/\/+$/u, "")}/`;
  const there = await queryTarget(path.join(sourceRoot, prefix), version.at, git, readSourceFile);
  const inCopy = (name) => (name.startsWith(prefix) ? name.slice(prefix.length) : null);
  return {
    at: { ...there.at, root: prefix.slice(0, -1) },
    isFile: async (name) => inCopy(name) !== null && there.isFile(inCopy(name)),
    load: (names) => there.load(names.map(inCopy).filter((name) => name !== null)),
    lines: async (name) => (inCopy(name) === null ? null : there.lines(inCopy(name)))
  };
}

/**
 * Files' lines at a commit from one `git cat-file --batch`: each object's header (`<id> blob <size>`), its bytes and a
 * newline. Git's output comes back as UTF-8 text, read again as bytes; a file whose bytes don't line up (one that is no
 * UTF-8) is left out, read on its own, and the next object is found by its header. 23 Dec 2026, hot patch 3: one such
 * file left every file of its batch to be read on its own, a Git process each, at each earlier version a count asked.
 * @returns {Promise<Map<string, string[]>>}
 */
async function commitBlobs(git, sourceRoot, commit, names) {
  const asked = names.filter((name) => !name.includes("\n"));
  if (!asked.length) return new Map();
  const output = await git(sourceRoot, ["cat-file", "--batch"], { input: asked.map((name) => `${commit}:${name}\n`).join("") })
    .catch(() => "");
  const bytes = Buffer.from(output, "utf8");
  // The same bytes one character each, for finding the next header.
  const text = bytes.toString("latin1");
  const nextHeader = /\n[a-f0-9]{40,64} blob \d+\n/gu;
  const found = new Map();
  let offset = 0;
  for (const name of asked) {
    if (offset >= bytes.length) break;
    const end = bytes.indexOf(10, offset);
    const header = end < 0 ? null : /^[a-f0-9]{40,64} blob (\d+)$/u.exec(bytes.subarray(offset, end).toString("utf8"));
    if (!header) break;
    const start = end + 1;
    const size = Number(header[1]);
    if (bytes[start + size] === 10 && (start + size + 1 === bytes.length || /^[a-f0-9]{40,64} blob \d+\n/u.test(text.slice(start + size + 1, start + size + 90)))) {
      found.set(name, fileLines(bytes.subarray(start, start + size).toString("utf8")));
      offset = start + size + 1;
      continue;
    }
    // This file's bytes don't line up: the next header is the next file's.
    nextHeader.lastIndex = start;
    const next = nextHeader.exec(text);
    if (!next) break;
    offset = next.index + 1;
  }
  return found;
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
    try {
      const before = indexCursors(index);
      const kinds = [...listing.main.map((file) => [file, "main"]), ...listing.helpers.map((file) => [file, "helper"])];
      for (const [file, kind] of kinds) {
        const state = index.transcripts[file] ||= { offset: 0, ino: null };
        state.kind = kind;
        if (kind === "helper" && state.brief === undefined) {
          state.brief = (await transcriptBrief(file).catch(() => "")).slice(0, BRIEF_CHARACTERS);
        }
        await scanTranscript(file, state, (read) => addRead(index, { transcript: file, ...read }));
      }
      await scanHooks(index);
      if (index.reads.length > INDEX_READS_TRIMMED_AT) {
        index.reads.splice(0, index.reads.length - INDEX_READS);
        index.rewrite = true;
      }
      // Written only when something is new, or its reads file must be written whole (an earlier release's index, kept
      // reads trimmed): a query that finds nothing leaves the index as it was.
      if (indexCursors(index) !== before || index.rewrite && index.reads.length) await writeIndex(stateDirectory, index);
      return { index, listing };
    } catch (error) {
      // The index in memory may be part way through: the next query reads the files again.
      loadedIndexes.delete(stateDirectory);
      throw error;
    }
  }

  function addRead(index, read) {
    index.reads.push(read);
    index.appended = (index.appended || 0) + 1;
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
        addRead(index, { ...read, offset: read.offset ?? offset });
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
   * The asked files' reads in the index that `counted` keeps, by name from the source's root, in the index's order, each
   * read naming its agent as the index knows it (a transcript's kind, or a hook's own agent).
   * @param {Set<string> | string[]} names
   * @param {(read: object) => boolean} counted
   */
  function readsOfFiles(index, names, counted) {
    const asked = new Set(names);
    const nameByFile = new Map();
    const byFile = new Map();
    for (const entry of index.reads) {
      if (!nameByFile.has(entry.file)) nameByFile.set(entry.file, nameOf(sourceRoot, entry.file));
      const name = nameByFile.get(entry.file);
      if (!asked.has(name) || !counted(entry)) continue;
      if (!byFile.has(name)) byFile.set(name, []);
      byFile.get(name).push({ ...entry, agent: index.transcripts[entry.transcript]?.kind ?? entry.agent });
    }
    return byFile;
  }

  /**
   * @param {{ files: string[], at?: string, since?: { marker: string } | { time: string } | { turn: string },
   *   agents?: { briefIncludes?: string }, versions?: { at: string | null, files: string[] }[] }} query at: a commit of the
   *   session's source; the working tree without one. versions: where a file of the query that is not received in full
   *   there was before, judged by the same reads, in order until one has it in full; returned as `versions`, each file
   *   read there once, and a commit no such file needs costs nothing; `at: null` judges its files by their full reads of any
   *   version (anyVersionCoverage), for files the caller knows no one else changed; `root`: the connected copy, named from
   *   the source's root (`../connected/<name>`), whose commit `at` is, its files named from the source's root as the
   *   query's are (copyTarget)
   */
  async function read({ files, at, since = null, agents = {}, versions = [] }) {
    if (!Array.isArray(files) || !files.length || files.some((file) => typeof file !== "string" || !file.trim())) {
      throw coverageError("Name the files to check: paths or globs from the source's root.", "vibe64_read_coverage_files_required");
    }
    const target = await queryTarget(sourceRoot, at, git, readSourceFile);
    const { window, test } = await windowTest(since);
    const names = await queryFiles(target, files);
    // The index is held only while its new reads are read in and the asked files' reads are taken from it; the files
    // are read and judged after (23 Dec 2026, after hot patch 8d78ebf: a tick's query read thousands of source files
    // holding it, and every plan view that only needed its new reads waited, past its caller's 15 s).
    const { byFile, listing, unmeasured } = await indexQueue.run(stateDirectory, async () => {
      const { index, listing } = await refresh();
      // A hook's read names its agent; a transcript's read, its transcript's.
      const counted = (read) => {
        const state = index.transcripts[read.transcript];
        const kind = state?.kind ?? read.agent;
        const brief = index.hookBriefs?.[read.transcript] ?? state?.brief ?? "";
        if (!kind || kind === "helper" && agents.briefIncludes && !String(brief).includes(agents.briefIncludes)) return false;
        return test(read, index);
      };
      return { byFile: readsOfFiles(index, names, counted), listing, unmeasured: unmeasuredEngines(listing, index) };
    });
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
      const there = version.root ? await copyTarget(sourceRoot, version, git, readSourceFile)
        : await queryTarget(sourceRoot, version.at, git, readSourceFile);
      await there.load(asked);
      const found = await Promise.all(asked.map((name) => fileCoverage(there, name, byFile.get(name))));
      for (const file of found) if (file.status === "full") unread.delete(file.path);
      judged.push({ at: there.at, files: found });
    }
    const count = (status) => covered.filter((file) => file.status === status).length;
    return {
      at: target.at,
      since: window,
      unmeasured,
      transcripts: { main: listing.main.length, helpers: listing.helpers.length },
      counts: { files: covered.length, full: count("full"), partial: count("partial"), none: count("none") },
      files: covered,
      ...(versions.length ? { versions: judged } : {})
    };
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

  /**
   * Where the reads a query counts stand, after reading what is new into the index: how many reads it ever took, the
   * briefs the read log gave and the engines it cannot measure. It moves exactly when a query could count a read it
   * did not before, and stays as it is while a transcript grew with no read in it, so a deep run's counts kept by it
   * (deepRunCoverage.js keptParts) hold through the running turn's own transcript.
   * @returns {Promise<string>}
   */
  function readsStamp() {
    return indexQueue.run(stateDirectory, async () => stampOf(await refresh()));
  }

  /**
   * The files the reads since a reads stamp (readsStamp's) name, from the source's root, after reading what is new into
   * the index, with the stamp now (`reads`): a query's counts of any other file are as they were at that stamp, so
   * deepRunCoverage.js works out again only the parts those files are in. null where that can't be told: a stamp from
   * no reads, the index no longer holding every read since (it dropped its oldest), or a brief the read log gave or an
   * engine Vibe64 cannot measure changing which earlier reads count.
   * @param {string} stamp
   * @returns {Promise<{ reads: string, files: string[] } | null>}
   */
  function readsSince(stamp) {
    return indexQueue.run(stateDirectory, async () => {
      const { index, listing } = await refresh();
      const now = stampOf({ index, listing });
      const [from, ...rest] = String(stamp).split("\0");
      const count = index.appended - Number(from);
      if (!/^\d+$/u.test(from) || rest.join("\0") !== now.split("\0").slice(1).join("\0") || count < 0 || count > index.reads.length) {
        return null;
      }
      const files = new Set(index.reads.slice(index.reads.length - count).map((entry) => nameOf(sourceRoot, entry.file)));
      return { reads: now, files: [...files] };
    });
  }

  /**
   * The named files' reads in a window, as the index holds them after reading what is new into it: every agent's (no
   * brief filter), each with its range and the file's line count when it was read, never judged against the file in the
   * working tree or at a commit. For a consumer that judges reads itself, as a pass's ledger does (passLedgerReads.js,
   * 24 Dec 2026: a tick asks about its files only, and a file read counts as it was then, whatever it holds now).
   * @param {{ files: string[], since?: { marker: string } | { time: string } | { turn: string } }} query files: exact
   *   paths from the source's root, no globs
   * @returns {Promise<{ files: Map<string, object[]>, unmeasured: string[] }>} only files some read reached
   */
  async function readsOf({ files, since = null }) {
    if (!Array.isArray(files) || files.some((file) => typeof file !== "string" || !file.trim())) {
      throw coverageError("Name the files to check: paths from the source's root.", "vibe64_read_coverage_files_required");
    }
    const { test } = await windowTest(since);
    const names = files.map((file) => path.posix.normalize(file));
    return indexQueue.run(stateDirectory, async () => {
      const { index, listing } = await refresh();
      const counted = (read) => Boolean(index.transcripts[read.transcript]?.kind ?? read.agent) && test(read, index);
      return { files: readsOfFiles(index, names, counted), unmeasured: unmeasuredEngines(listing, index) };
    });
  }

  /** A marker for where every transcript ends now: a later query since it counts only the reads after it. */
  function mark() {
    return indexQueue.run(stateDirectory, async () => encodeMarker((await refresh()).index));
  }

  return Object.freeze({
    read,
    readsOf,
    mark,
    generation,
    readsStamp,
    readsSince
  });
}

export { coverageError, createReadCoverage, markerCursors };
