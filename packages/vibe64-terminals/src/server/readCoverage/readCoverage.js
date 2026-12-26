// Read coverage: which of a session's files (paths or globs, named from its source's root) its agents received in full,
// partly or not at all, as each file is at a commit (`at`: a commit of the session's source) or, by default, in the
// working tree. A read counts for a file when the lines it received are that file's lines there, whenever it was read:
// a file is received in full when such reads cover its first line to its last (an empty file: one read of it). Each read
// comes with its evidence (engine, agent, transcript, time, range, the file's line count then, a hash of its lines) and
// whether it matches the file. A window (since a marker, a time or a turn) narrows which reads count. It knows nothing
// of plans, passes or Genesis: its consumers judge (a pass's ledger judges reads itself, readsOf).
//
// It sees only what this session's agents recorded: reads in other sessions, or in transcripts an engine no longer keeps,
// are not there, and an engine with no reader and no recorded hook read (OpenCode before its hook) is named, never
// counted.
//
// Reads come from the engines' own hooks, recorded as they happen in the session's read log (readCoverageHooks.js), and
// from the engines' transcripts (readCoverageReads.js), both indexed once: the index, `index.json` in its state
// directory, keeps each transcript's cursor and the log's, and `reads.jsonl` beside it every read found, one a line, new
// ones appended. This process keeps every busy session's index in memory, within a budget of bytes, while both files
// are as it left them, and reads only the lines another writer appended to the reads file since; each index keeps its
// reads by file, so a query costs what was written since the last one and the files it asks about, never the session's
// whole history again (23 Dec 2026: parsing and rewriting a whole 70 MB index at every plan command of a Master pass
// queued them for minutes; 25 Dec 2026: with four indexes kept, a fifth busy session's every tick parsed its whole
// reads file again, and each tick walked every stored read). A session's queries share one index, one at a time.
//
// The names a query takes are the session's: each must name a place in its source or in one of its connected copies
// (`../connected/<name>/...`), and is refused otherwise before any file is looked at; what a glob or a link reaches
// outside them is not there (coveragePlaces.js).
import { appendFile, glob, mkdir, open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { usageError } from "../commandUsageError.js";
import { CLIMBS, coveragePlaces, savedOutputsFolder } from "./coveragePlaces.js";
import { createKeyedQueue } from "@local/vibe64-core/server/keyedOperations";
import { COMMIT_ID } from "@local/vibe64-core/server/savedVersions";
import { ENGINE_NAMES, scanHookLog } from "./readCoverageHooks.js";
import { fileLines, rangeHash, scanTranscript } from "./readCoverageReads.js";
import { sourceGit } from "./sourceGit.js";

const INDEX_NAME = "index.json";
const READS_NAME = "reads.jsonl";
// The reads an index keeps, the oldest dropped first: far more than any session's agents make. The oldest go once there
// are a quarter more, so the reads file is rewritten that rarely.
const INDEX_READS = 200_000;
const INDEX_READS_TRIMMED_AT = INDEX_READS * 1.25;
// How many of a file's reads a query returns, the latest; its counts use them all.
const READS_SHOWN = 50;
// The tool calls a hook proved whose result a transcript has not yet shown, kept per transcript, the latest: a call
// past them is only proved again from its transcript.
const PROVEN_KEPT = 1000;
// Once a session's hooks record its reads (every engine with a transcript records each Read and shell command through
// its hook), a refresh stats only the transcripts that can hold a read it has not seen: those its hooks named since the
// last one, those that grew within the last minute and those new to the index. Every other one is stat'ed by a sweep at
// most this often, so a transcript that grew without a hook (a shell output too long to hook) is read within a minute. A
// session whose hooks recorded nothing (an engine or a release without them) has every transcript stat'ed each time
// (25 Dec 2026: with 2,001 transcripts per busy session, stat'ing them all at every tick was a quarter of the editor's
// CPU at 10 sessions, editorLoad.unit.test.js).
const TRANSCRIPT_SWEEP_MS = 60_000;

const indexQueue = createKeyedQueue();

const coverageError = usageError;
// 1 until 12 Dec 2026, when helper agents' Read results, which version 1 never found, began to count: a version 1 index
// is read again from the transcripts' start. 2 until 23 Dec 2026 held its reads inline, and is taken as it is, its reads
// written to the reads file once. 3: the reads in `reads.jsonl`, `index.json` their count (`reads`) and `appended`, how
// many reads it ever took, which only grows.
const INDEX_SCHEMA = 3;
// The indexes this process last read or wrote, by state directory, with the files' stamps as it left them, the least
// recently queried first. They are kept while the reads files they hold come to at most LOADED_INDEX_BYTES, so every
// busy session's stays: a session's 200,000 reads are about 90 MB on disk (measured 25 Dec 2026, editorLoad at 10
// sessions), and at 1 GiB ten such sessions with room to grow did not fit, so one index fell out and was read whole again
// at each query (83-165 KB read per request instead of 2 KB). 2 GiB holds about 22 of them; past the budget the least
// recently queried go.
// readable-check: allow no-process-state - per-process: a cache of files on disk, used only while their stamps match
const loadedIndexes = new Map();
const LOADED_INDEX_BYTES = 2 * 1024 * 1024 * 1024;

/** Keeps a session's index as the latest one queried, and lets the least recently queried go past the budget. */
function keepLoaded(directory, entry) {
  loadedIndexes.delete(directory);
  loadedIndexes.set(directory, entry);
  let bytes = 0;
  for (const kept of loadedIndexes.values()) bytes += kept.index.bytesOnDisk;
  for (const [key, kept] of loadedIndexes) {
    if (bytes <= LOADED_INDEX_BYTES || key === directory) break;
    loadedIndexes.delete(key);
    bytes -= kept.index.bytesOnDisk;
  }
}

/**
 * A file's size and inode: only this module writes the index's files, the index by replacing it (a new inode) and the
 * reads file by replacing it or appending to it (a new size). Null for no file.
 */
const fileInfo = (file) => stat(file, { bigint: true }).catch((error) => error?.code === "ENOENT" ? null : Promise.reject(error));
const infoStamp = (info) => info ? `${info.size}\0${info.ino}` : "none";

/** The index's files as they are: their stamp, and the reads file's inode and size. */
async function indexFiles(directory) {
  const [indexInfo, readsInfo] = await Promise.all([INDEX_NAME, READS_NAME].map((name) => fileInfo(path.join(directory, name))));
  return {
    stamp: `${infoStamp(indexInfo)}\n${infoStamp(readsInfo)}`,
    readsIno: readsInfo?.ino ?? null,
    readsSize: Number(readsInfo?.size ?? 0)
  };
}

/** Each read's repeated names held once: a busy session's reads name a few hundred files and transcripts. */
function interned(index, read) {
  const strings = index.strings ||= new Map();
  for (const key of ["transcript", "file", "engine", "agent", "hash"]) {
    const value = read[key];
    if (typeof value !== "string") continue;
    if (!strings.has(value)) strings.set(value, value);
    read[key] = strings.get(value);
  }
  return read;
}

/** Adds a read to the index in memory, and to its reads by file once those are kept. */
function keepRead(index, read) {
  index.reads.push(read);
  if (index.byFile) fileRead(index.byFile, read);
}

function fileRead(byFile, read) {
  const file = path.resolve(read.file);
  if (byFile.has(file)) byFile.get(file).push(read);
  else byFile.set(file, [read]);
}

/** The index's reads by file (its absolute path), in the index's order: made at the first query, then kept as reads come. */
function readsByFile(index) {
  if (!index.byFile) {
    index.byFile = new Map();
    for (const read of index.reads) fileRead(index.byFile, read);
  }
  return index.byFile;
}

/** Whole lines of text as reads, or null when one is not a read. */
function parsedReads(index, lines) {
  try {
    return lines.map((line) => interned(index, JSON.parse(line)));
  } catch {
    return null;
  }
}

/** The bytes of a file from `from` to `to`. */
async function fileBytes(file, from, to) {
  const bytes = Buffer.alloc(to - from);
  const handle = await open(file, "r");
  try {
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, from);
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * The index kept in memory, taken on with the reads another writer appended to the same reads file since this process
 * left it (the index written again, its count and what it ever took grown by those lines alone): only the new bytes are
 * read. Null when the files moved on any other way.
 */
async function extendedIndex(directory, kept, stored, files) {
  const index = kept?.index;
  const added = stored.reads - (index?.readsOnDisk ?? 0);
  if (!index || index.rewrite || files.readsIno !== kept.readsIno || files.readsSize < index.bytesOnDisk || added < 0 ||
      stored.appended - index.appended !== added) return null;
  const lines = (await fileBytes(path.join(directory, READS_NAME), index.bytesOnDisk, files.readsSize)).toString("utf8").split("\n");
  // Exactly the new reads, each a whole line: anything else is read whole below.
  if (lines.length - 1 !== added) return null;
  const reads = parsedReads(index, lines.slice(0, added));
  if (!reads) return null;
  for (const read of reads) keepRead(index, read);
  Object.assign(index, {
    transcripts: stored.transcripts,
    hooks: stored.hooks,
    appended: stored.appended,
    readsOnDisk: stored.reads,
    bytesOnDisk: files.readsSize,
    // Another writer moved the cursors: the next refresh sweeps every transcript.
    sweptAt: undefined,
    grewAt: undefined
  });
  return index;
}

/**
 * The index, its reads in memory (`reads`), with how many of them the reads file holds (`readsOnDisk`, in its first
 * `bytesOnDisk` bytes) and whether it must be written again whole (`rewrite`): kept from this process's last read or
 * write while both files are as it left them, taken on from the appended tail when another writer only added reads,
 * else read. Lines past the index's count (a write cut between the reads and the index) are dropped; a reads file
 * shorter than the count, or unreadable, starts the index again from the transcripts.
 */
async function readIndex(directory) {
  const files = await indexFiles(directory);
  const kept = loadedIndexes.get(directory);
  if (kept?.stamp === files.stamp) {
    keepLoaded(directory, kept);
    return kept.index;
  }
  loadedIndexes.delete(directory);
  const text = await readFile(path.join(directory, INDEX_NAME), "utf8").catch((error) => error?.code === "ENOENT" ? null : Promise.reject(error));
  const stored = text === null ? null : JSON.parse(text);
  const fresh = { schemaVersion: INDEX_SCHEMA, transcripts: {}, reads: [], appended: 0, readsOnDisk: 0, bytesOnDisk: 0, rewrite: true };
  if (stored?.schemaVersion === 2 && Array.isArray(stored.reads)) {
    return { ...stored, schemaVersion: INDEX_SCHEMA, appended: stored.reads.length, readsOnDisk: 0, bytesOnDisk: 0, rewrite: true };
  }
  if (stored?.schemaVersion !== INDEX_SCHEMA || !Number.isSafeInteger(stored.reads) || stored.reads < 0) return fresh;
  const extended = await extendedIndex(directory, kept, stored, files);
  if (extended) {
    keepLoaded(directory, { index: extended, stamp: files.stamp, readsIno: files.readsIno });
    return extended;
  }
  const bytes = await readFile(path.join(directory, READS_NAME)).catch(() => Buffer.alloc(0));
  const lines = bytes.toString("utf8").split("\n");
  // Whole lines only: the last piece follows the last newline.
  if (lines.length - 1 < stored.reads) return fresh;
  const index = { ...stored, reads: [], readsOnDisk: stored.reads, bytesOnDisk: bytes.length, rewrite: lines.length - 1 > stored.reads };
  const reads = parsedReads(index, lines.slice(0, stored.reads));
  if (!reads) return fresh;
  index.reads = reads;
  if (!index.rewrite) keepLoaded(directory, { index, stamp: files.stamp, readsIno: files.readsIno });
  return index;
}

/** Appends the reads new since the last write (or writes them all, when it must), then the index. */
async function writeIndex(directory, index) {
  loadedIndexes.delete(directory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const readsFile = path.join(directory, READS_NAME);
  const lines = (reads) => reads.map((read) => JSON.stringify(read) + "\n").join("");
  if (index.rewrite) {
    const text = lines(index.reads);
    await writeFileAtomic(readsFile, text, { fileMode: 0o600 });
    index.bytesOnDisk = Buffer.byteLength(text);
  } else if (index.reads.length > index.readsOnDisk) {
    const text = lines(index.reads.slice(index.readsOnDisk));
    await appendFile(readsFile, text, { mode: 0o600 });
    index.bytesOnDisk += Buffer.byteLength(text);
  }
  index.readsOnDisk = index.reads.length;
  index.rewrite = false;
  const {
    reads, readsOnDisk: _onDisk, bytesOnDisk: _bytes, rewrite: _rewrite, byFile: _byFile, strings: _strings, sweptAt: _swept, grewAt: _grew,
    ...state
  } = index;
  await writeFileAtomic(path.join(directory, INDEX_NAME), JSON.stringify({ ...state, reads: reads.length }), { fileMode: 0o600 });
  const files = await indexFiles(directory);
  keepLoaded(directory, { index, stamp: files.stamp, readsIno: files.readsIno });
}

/** The read log's place and the reads taken: what a refresh moves besides the transcripts it scans. */
const logCursor = (index) => `${index.hooks?.offset}\0${index.hooks?.ino}\0${index.appended}`;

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

/** The engines in use whose reads Vibe64 cannot measure: an engine whose hooks recorded reads here is measured. */
const unmeasuredEngines = (listing, index) => (listing.unmeasured || [])
  .filter((name) => !index.hooks.engines.some((engine) => ENGINE_NAMES[engine] === name));

// A file's name from the source's root, as queries name it.
const nameOf = (sourceRoot, file) => path.relative(sourceRoot, file).split(path.sep).join("/");

/**
 * What a query judges against: the working tree, or the files of a commit of the session's source. Each gives the
 * files a glob matches and a file's lines there (null when it has none there), after `load` read many at once. In the
 * working tree a file is one inside `places`, itself no link: `readText` answers null for any other (places.text).
 */
async function queryTarget(sourceRoot, at, git, readText, places) {
  if (at === undefined || at === null || at === "") {
    return {
      at: { tree: "working" },
      async matching(pattern) {
        const matches = [];
        for await (const match of glob(pattern, { cwd: sourceRoot })) {
          if (await places.isFile(path.join(sourceRoot, match))) matches.push(match.split(path.sep).join("/"));
        }
        return matches;
      },
      isFile: (name) => places.isFile(path.join(sourceRoot, name)),
      // A working tree's files are read as they are asked for.
      load: async () => {},
      async lines(name) {
        const text = await readText(path.join(sourceRoot, name));
        return text === null ? null : fileLines(text);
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
 * A name a query gives, from the source's root: one inside the source, or inside a connected copy (`prefixes`, as
 * `../connected/<name>/`), else refused.
 * @param {string} entry
 * @param {string[]} prefixes
 */
function queryName(entry, prefixes) {
  const name = path.posix.normalize(entry);
  const prefix = prefixes.find((place) => name.startsWith(place)) ?? "";
  // Below its place a name never climbs again, not even as a choice of a glob's braces (`{..,src}`).
  if (path.posix.isAbsolute(name) || CLIMBS.test(name.slice(prefix.length))) {
    throw coverageError(
      `${entry} is outside this session's source: name files from the source's root, a connected copy's as ../connected/<name>/... .`,
      "vibe64_read_coverage_path_outside"
    );
  }
  return name;
}

/**
 * The files a query names: each path as given, each glob's matching files, in order, once each. A name that is a file
 * is that file, a glob's characters in it or not, as `src/pages/[slug].vue` is. Every name is checked before any is
 * looked at.
 * @param {string[]} prefixes the connected copies' places from the source's root (queryName)
 */
async function queryFiles(target, files, prefixes) {
  const named = files.map((entry) => [entry, queryName(entry, prefixes)]);
  const names = [];
  for (const [entry, name] of named) {
    if (/[*?[{]/u.test(entry) && !await target.isFile(name)) for (const match of (await target.matching(name)).sort()) names.push(match);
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
 * Which of the index's reads a query counts: an agent's (a hook's read names its agent; a transcript's read, its
 * transcript's) in the query's window.
 * @param {object} index
 * @param {(read: object, index: object) => boolean} inWindow
 */
const countedIn = (index, inWindow) => (read) => Boolean(index.transcripts[read.transcript]?.kind ?? read.agent) && inWindow(read, index);

/**
 * Read coverage over a session's agents.
 * @param {object} options
 * @param {string} options.sourceRoot the session's source, which names the files
 * @param {string[]} options.connectedRoots the session's connected copies, named from the source's root
 * @param {() => Promise<{ main: string[], helpers: string[], unmeasured?: string[] }>} options.transcripts the
 *   conversation's own transcripts, its helper agents', and the engines in use Vibe64 cannot measure
 * @param {string} options.stateDirectory where the index is kept
 * @param {(turn: string) => Promise<string | null>} options.resolveTurn a turn's start time, or null when unknown
 * @param {(root: string, args: string[]) => Promise<string>} [options.git] Git in the session's source
 * @param {(file: string) => Promise<string | null>} [options.readSourceFile] a working-tree file's text, of a file
 *   already found inside the session's places (tests count them)
 * @param {() => number} [options.now] the clock the transcript sweep follows (TRANSCRIPT_SWEEP_MS)
 */
function createReadCoverage({
  sourceRoot, connectedRoots, transcripts, stateDirectory, resolveTurn, git = sourceGit, readSourceFile, now = Date.now
}) {
  // Where files are looked at: the source and its connected copies, found once.
  let placesFound = null;
  const sessionPlaces = () => placesFound ||= coveragePlaces(sourceRoot, connectedRoots);
  const prefixes = connectedRoots.map((root) => `${path.relative(sourceRoot, root).split(path.sep).join("/")}/`)
    .filter((prefix) => prefix.startsWith("../") && !prefix.slice(3).split("/").includes(".."));

  /** Reads the transcripts' new lines into the index, and returns it with the listing it read. */
  async function refresh() {
    const listing = await transcripts();
    const index = await readIndex(stateDirectory);
    try {
      const before = logCursor(index);
      let moved = false;
      // The read log first: a tool call a hook already proved (a hook runs before its engine writes the call's result)
      // is not read and hashed again from its transcript. The transcripts it names are the ones scanned now.
      const named = await scanHooks(index);
      const kinds = [...listing.main.map((file) => [file, "main"]), ...listing.helpers.map((file) => [file, "helper"])];
      const proven = index.hooks.proven ||= {};
      const at = now();
      const sweep = !index.hooks.engines?.length || !(index.sweptAt > at - TRANSCRIPT_SWEEP_MS);
      const grewAt = index.grewAt ||= new Map();
      for (const [file, kind] of kinds) {
        const known = index.transcripts[file];
        const watched = named.has(file) || grewAt.get(file) > at - TRANSCRIPT_SWEEP_MS;
        if (!sweep && known?.ino != null && known.kind === kind && !watched) continue;
        const state = index.transcripts[file] ||= { offset: 0, ino: null };
        const was = `${state.offset}\0${state.ino}\0${state.kind}`;
        state.kind = kind;
        const calls = new Set(proven[file]);
        // A transcript's reads are of the session's files, or of its conversation's saved outputs (readCoverageReads.js).
        const places = await (await sessionPlaces()).also([savedOutputsFolder(file)]);
        await scanTranscript(file, state, (read) => addRead(index, { transcript: file, ...read }), places, calls);
        if (calls.size) proven[file] = [...calls].slice(-PROVEN_KEPT);
        else delete proven[file];
        if (`${state.offset}\0${state.ino}\0${state.kind}` !== was) {
          moved = true;
          // Its first read is no growth: only a transcript seen before and grown since stays watched for a minute.
          if (known?.ino != null) grewAt.set(file, at);
        } else if (!(grewAt.get(file) > at - TRANSCRIPT_SWEEP_MS)) {
          grewAt.delete(file);
        }
      }
      if (sweep) index.sweptAt = at;
      // A transcript no longer the session's is never scanned again.
      const listed = new Set(kinds.map(([file]) => file));
      for (const file of Object.keys(proven)) {
        if (!listed.has(file)) delete proven[file];
      }
      if (index.reads.length > INDEX_READS_TRIMMED_AT) {
        index.reads.splice(0, index.reads.length - INDEX_READS);
        index.byFile = undefined;
        index.rewrite = true;
      }
      // Written only when something is new, or its reads file must be written whole (an earlier release's index, kept
      // reads trimmed): a query that finds nothing leaves the index as it was.
      if (moved || logCursor(index) !== before || index.rewrite && index.reads.length) await writeIndex(stateDirectory, index);
      return { index, listing };
    } catch (error) {
      // The index in memory may be part way through: the next query reads the files again.
      loadedIndexes.delete(stateDirectory);
      throw error;
    }
  }

  function addRead(index, read) {
    keepRead(index, interned(index, read));
    index.appended = (index.appended || 0) + 1;
  }

  // The session's read log (readCoverageHooks.js): each engine's hooks' reads, from where the last scan stopped. An agent
  // without a transcript (OpenCode's) is known by its log name, its place in the window the log's own. A read naming its
  // tool call (`call`) is that call proved: its transcript's record of it is not proved again (`hooks.proven`).
  async function scanHooks(index) {
    const hooks = index.hooks ||= { offset: 0, ino: null, engines: [] };
    const logged = [];
    const named = new Set();
    // A log from before 24 Dec 2026 may hold helpers' briefs (`brief` lines), which nothing reads any more.
    await scanHookLog(stateDirectory, hooks, (record, offset) => {
      if (typeof record?.transcript !== "string") return;
      if (record.type === "read") {
        const { type: _type, call, ...read } = record;
        addRead(index, { ...read, offset: read.offset ?? offset });
        if (!hooks.engines.includes(read.engine)) hooks.engines.push(read.engine);
        if (path.isAbsolute(read.transcript)) named.add(read.transcript);
        if (!path.isAbsolute(read.transcript)) {
          logged.push(read);
        } else if (typeof call === "string" && call) {
          const calls = (hooks.proven ||= {})[read.transcript] ||= [];
          if (!calls.includes(call)) calls.push(call);
        }
      }
    });
    for (const read of logged) index.transcripts[read.transcript] ||= { kind: read.agent, log: true };
    for (const state of Object.values(index.transcripts)) if (state.log) Object.assign(state, { offset: hooks.offset, ino: hooks.ino });
    return named;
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
   * The asked files' reads in the index that `counted` keeps, by name from the source's root, each file's in the index's
   * order, each read naming its agent as the index knows it (a transcript's kind, or a hook's own agent). Only the asked
   * files' reads are looked at, never the index's others.
   * @param {Set<string> | string[]} names
   * @param {(read: object) => boolean} counted
   */
  function readsOfFiles(index, names, counted) {
    const stored = readsByFile(index);
    const byFile = new Map();
    for (const name of new Set(names)) {
      const file = path.resolve(sourceRoot, name);
      // The file a read names is this name exactly when the name is that file's from the source's root.
      if (nameOf(sourceRoot, file) !== name) continue;
      const reads = (stored.get(file) || []).filter(counted)
        .map((entry) => ({ ...entry, agent: index.transcripts[entry.transcript]?.kind ?? entry.agent }));
      if (reads.length) byFile.set(name, reads);
    }
    return byFile;
  }

  /**
   * @param {{ files: string[], at?: string, since?: { marker: string } | { time: string } | { turn: string } }} query at:
   *   a commit of the session's source; the working tree without one
   */
  async function read({ files, at, since = null }) {
    if (!Array.isArray(files) || !files.length || files.some((file) => typeof file !== "string" || !file.trim())) {
      throw coverageError("Name the files to check: paths or globs from the source's root.", "vibe64_read_coverage_files_required");
    }
    const places = await sessionPlaces();
    // places.text holds a file to the places itself; a test's reader gets only a file places.isFile found there. Checking
    // first for places.text too looked each file up twice (24 Dec 2026: a helper's tick of 50 files grew by a sixth).
    const readText = readSourceFile ? async (file) => await places.isFile(file) ? readSourceFile(file) : null : places.text;
    const target = await queryTarget(sourceRoot, at, git, readText, places);
    const { window, test } = await windowTest(since);
    const names = await queryFiles(target, files, prefixes);
    // The index is held only while its new reads are read in and the asked files' reads are taken from it; the files
    // are read and judged after (23 Dec 2026, after hot patch 8d78ebf: a tick's query read thousands of source files
    // holding it, and every plan view that only needed its new reads waited, past its caller's 15 s).
    const { byFile, listing, unmeasured } = await indexQueue.run(stateDirectory, async () => {
      const { index, listing } = await refresh();
      return { byFile: readsOfFiles(index, names, countedIn(index, test)), listing, unmeasured: unmeasuredEngines(listing, index) };
    });
    await target.load(names.filter((name) => byFile.has(name)));
    const covered = await Promise.all(names.map((name) => fileCoverage(target, name, byFile.get(name) || [])));
    const count = (status) => covered.filter((file) => file.status === status).length;
    return {
      at: target.at,
      since: window,
      unmeasured,
      transcripts: { main: listing.main.length, helpers: listing.helpers.length },
      counts: { files: covered.length, full: count("full"), partial: count("partial"), none: count("none") },
      files: covered
    };
  }

  /**
   * The named files' reads in a window, as the index holds them after reading what is new into it: every agent's, each
   * with its range and the file's line count when it was read, never judged against the file in the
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
      return { files: readsOfFiles(index, names, countedIn(index, test)), unmeasured: unmeasuredEngines(listing, index) };
    });
  }

  /**
   * The source's files some read reached in a window, by name from the source's root, as the index holds them after
   * reading what is new into it: the files a consumer then asks readsOf about, when it has no list of its own (a pass's
   * tick with no files named, passLedgerCommands.js, which would otherwise page Genesis's unread list 50 at a time).
   * @param {{ since?: { marker: string } | { time: string } | { turn: string } }} query
   * @returns {Promise<string[]>}
   */
  async function filesRead({ since = null } = {}) {
    const { test } = await windowTest(since);
    return indexQueue.run(stateDirectory, async () => {
      const { index } = await refresh();
      const counted = countedIn(index, test);
      const names = [];
      for (const [file, reads] of readsByFile(index)) {
        const name = nameOf(sourceRoot, file);
        if (name && !name.startsWith("../") && name !== ".." && !path.isAbsolute(name) && reads.some(counted)) names.push(name);
      }
      return names;
    });
  }

  /** A marker for where every transcript ends now: a later query since it counts only the reads after it. */
  function mark() {
    return indexQueue.run(stateDirectory, async () => encodeMarker((await refresh()).index));
  }

  return Object.freeze({
    read,
    readsOf,
    filesRead,
    mark
  });
}

export { coverageError, createReadCoverage };
