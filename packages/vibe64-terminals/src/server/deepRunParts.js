// A deep run's plan, as Vibe64 reads it: the run its `Deep run:` line names, and its parts, the checklist items with an
// indented `Files:` line. Each part names files of the run's inventory: a path, a folder ending in `/` for every
// inventory file below it, or a glob (`*`, `**` or `?`, Node's path.matchesGlob, dot names too: globMatches) for every
// inventory file it matches, so
// a plan for thousands of files names folders and globs (a hosted Master pass, 23 Dec 2026: 3,112 listed paths made a
// 152,000-character plan, refused for size). A file belongs to the part that names it most specifically: a path, then a
// glob (the deeper its literal folder, then the more literal characters), then a folder (the deeper), so a big file can
// be split out of its folder's part. Items without a `Files:` line, such as a pass's lens items, are not parts.
import path from "node:path";
import { parseWorkPlanLines } from "../shared/assistantWorkPlan.js";

const DEEP_RUN_LINE = /^\s*Deep run:\s*(.+?)\s*$/u;
const FILES_LINE = /^\s+Files:\s*(.*)$/u;
// Genesis's deep requests: a pass's whole app and the changes since a commit. Since Genesis 1.10.63 they say no
// "deeply" ("Review the whole app.", "Review: the changes since commit <c>, judged against the whole app."); the
// earlier wording ("<pass request> deeply.", "<Pass> deeply: the changes since (base) commit <c>, …") still reads.
const SINCE_REQUEST = /(?:\bdeeply)?: the changes since (?:base )?commit ([0-9a-f]{7,64}), judged against the whole app\.?$/iu;
const WHOLE_REQUEST = /(?:\bdeeply|\bthe whole app)\.$/iu;
// Wording only a deep run's plan carries: Genesis starts its checklist with the run's request.
const DEEP_WORDING = /\bdeeply[.:]|: the changes since (?:base )?commit [0-9a-f]{7,64}, judged against the whole app/iu;
const MARKS = Object.freeze({ " ": 0, "~": 1, x: 2, X: 2 });
const ITEM_MARK = /^\s*(?:[-*+]|\d+[.)]) \[([ xX~])\] /u;

/**
 * The run a plan's `Deep run:` line names, its scope read from Genesis's request, and its parts; null for a plan with
 * no `Deep run:` line. `deepWording` says whether a plan without one still reads like a deep run's.
 * @param {string} text the Plan
 * @returns {{ request: string, scope: { kind: "whole" } | { kind: "since", commit: string } | null,
 *   parts: { item: number, title: string, mark: number, names: string[] }[] } | { deepWording: boolean }}
 */
function parseDeepRunPlan(text) {
  const lines = String(text || "").split("\n");
  const parsed = parseWorkPlanLines(lines.join("\n"));
  let request = "";
  const parts = [];
  let item = -1;
  let current = null;
  parsed.forEach((entry, index) => {
    const line = lines[index];
    if (entry.checked !== undefined) {
      item += 1;
      current = { item, title: entry.text.trim(), mark: MARKS[ITEM_MARK.exec(line)[1]], names: [] };
      return;
    }
    if (/^#/u.test(line)) current = null;
    const deepRun = !request && DEEP_RUN_LINE.exec(line);
    if (deepRun) {
      request = deepRun[1];
      return;
    }
    const files = current && FILES_LINE.exec(line);
    if (!files) return;
    if (!parts.includes(current)) parts.push(current);
    for (const [, name] of files[1].matchAll(/`([^`]+)`/gu)) current.names.push(name.trim().replace(/^\.\//u, ""));
  });
  if (!request) return { deepWording: DEEP_WORDING.test(String(text || "")) };
  const since = SINCE_REQUEST.exec(request);
  const scope = since ? { kind: "since", commit: since[1].toLowerCase() } : WHOLE_REQUEST.test(request) ? { kind: "whole" } : null;
  return { request, scope, parts };
}

/** A part's identity across writes: its names, sorted. @param {{ names: string[] }} part */
function partKey(part) {
  return [...new Set(part.names)].sort().join("\n");
}

/** Whether a `Files:` entry is a glob. @param {string} name */
const isGlob = (name) => /[*?]/u.test(name);

// A name's leading dot, in each of its segments, and what stands for it while a glob is matched (a private-use
// character no path or glob holds).
const LEADING_DOT = /(^|\/)\./gu;
const DOT_STAND_IN = "";

/**
 * Whether `glob` matches `file`, a name starting with a dot included. Node's path.matchesGlob takes no options and never
 * matches one (`public/**` skips `public/.github/ci.yml`), but a part's glob covers every inventory file it matches, as
 * Git's `:(glob)` pathspecs do: a whole app's plan that splits its tree by globs means its `.github/` and `.eslintrc.js`
 * too, and each one missed refused the plan a round at a time. So a file the glob misses is matched again with every
 * leading dot, in the file and in the glob alike, read as an ordinary character.
 * @param {string} file
 * @param {string} glob
 */
function globMatches(file, glob) {
  if (path.posix.matchesGlob(file, glob)) return true;
  const plain = (name) => name.replace(LEADING_DOT, `$1${DOT_STAND_IN}`);
  return plain(file) !== file && path.posix.matchesGlob(plain(file), plain(glob));
}

/**
 * A glob's rank among globs, and the folder every file it matches is below: its literal folder (the segments before the
 * first one with a wildcard) and its count of literal characters.
 * @param {string} glob
 */
function globRank(glob) {
  const segments = glob.split("/");
  const depth = segments.findIndex(isGlob);
  return { prefix: segments.slice(0, depth).map((segment) => `${segment}/`).join(""), depth, literal: glob.replace(/[*?]/gu, "").length };
}

/** Which of two ranks, `[kind, ...]` (an exact path 3, a glob 2, a folder 1), names a file more specifically. */
function compareRank(a, b) {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) - (b[index] ?? 0);
  }
  return 0;
}

/**
 * Which inventory files each part covers, and what keeps the parts from covering the inventory exactly: inventory
 * files no part names (`missing`), names that are no inventory file, folder or matching glob (`invented`), files two
 * parts name equally specifically (`doubled`, and in `ties` each with the entries that tie, by part) and parts left with
 * no file (`empty`). `allowed(name)` admits an exact name outside
 * the inventory: a run since a commit may also read the files its changes call.
 * @param {{ item: number, title: string, names: string[] }[]} parts
 * @param {string[]} inventory
 * @param {{ allowed?: (name: string) => boolean }} [options]
 */
function assignPartFiles(parts, inventory, { allowed = () => false } = {}) {
  const inInventory = new Set(inventory);
  const claims = new Map();
  const invented = [];
  const claim = (file, part, name, rank) => {
    const best = claims.get(file);
    const order = best ? compareRank(rank, best.rank) : 1;
    if (order > 0) {
      claims.set(file, { part, rank, entries: [{ title: part.title, name }] });
    } else if (order === 0 && !best.entries.some((entry) => entry.title === part.title && entry.name === name)) {
      best.entries.push({ title: part.title, name });
      if (best.part !== part) best.tied = true;
    }
  };
  for (const part of parts) {
    if (!part.names.length) invented.push(`(${part.title}: a Files line naming no file)`);
    for (const name of part.names) {
      if (isGlob(name)) {
        const { prefix, depth, literal } = globRank(name);
        const matched = inventory.filter((file) => file.startsWith(prefix) && globMatches(file, name));
        if (!matched.length) invented.push(name);
        for (const file of matched) claim(file, part, name, [2, depth, literal]);
      } else if (name.endsWith("/")) {
        const below = inventory.filter((file) => file.startsWith(name));
        if (!below.length) invented.push(name);
        for (const file of below) claim(file, part, name, [1, name.length]);
      } else if (inInventory.has(name) || allowed(name)) {
        claim(name, part, name, [3]);
      } else {
        invented.push(name);
      }
    }
  }
  const files = new Map(parts.map((part) => [part, []]));
  for (const [file, { part, tied }] of claims) if (!tied) files.get(part).push(file);
  for (const list of files.values()) list.sort();
  const ties = [...claims].filter(([, best]) => best.tied).map(([file, best]) => ({ file, entries: best.entries }))
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return {
    files,
    missing: inventory.filter((file) => !claims.has(file)),
    invented: [...new Set(invented)],
    doubled: ties.map((tie) => tie.file),
    ties,
    empty: parts.filter((part) => part.names.length && !files.get(part).length).map((part) => part.title)
  };
}

export { assignPartFiles, globMatches, isGlob, parseDeepRunPlan, partKey };
