// Which of a pass's ledger files the session's agents received whole since the pass started: the reads the editor saw
// (read coverage's index, readCoverage.js), never an agent's word. A read counts against the file as it was when it was
// read, its `total` the file's line count then, and is never compared with the file now: a pass's own fixes, or anyone's
// change since, never send a read file back to be read (the owner's design, 24 Dec 2026). Reads join across agents and
// transcripts, main and helpers alike, at one line count: Mercbot's Data pass (5,726 files, 23 Dec) ticked by hand this
// way, and two of its 154 readers that ran out of context mid-file were finished by others reading the rest.

/**
 * A ledger line's ranges as joined runs, sorted: what a line count's reads must cover.
 * @param {[number, number][]} runs
 */
function joined(runs) {
  const out = [];
  for (const [start, end] of [...runs].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

/** Whether joined runs hold every line from `start` to `end`. */
const holds = (runs, start, end) => runs.some(([from, to]) => from <= start && to >= end);

/**
 * Whether a file's reads since its pass started received it whole, and the read that made it so. Whole: one read from
 * line 1 to its line count then (`total` > 0), or reads at that same line count joining up from line 1 to it, across
 * agents and transcripts. A ranged ledger line (a next run's changed lines) is whole once reads at one line count cover
 * every range; a range past that count's last line ends there, and one starting past it is not covered there. Reads
 * at different line counts never join: they saw different versions of the file. An empty file is left out of a pass,
 * so a read of no lines receives nothing here.
 * @param {{ start: number, end: number, total: number, at?: string, agent?: string, transcript?: string }[]} reads
 * @param {[number, number][] | null} [ranges] a ranged line's `[start, end]` ranges; none for a whole file
 * @returns {{ at: string, agent: string, transcript: string, total: number } | null} the read that completed it, the
 *   latest of those that joined up (reads taken in time order), or null when no line count's reads cover it
 */
function readInFull(reads, ranges = null) {
  const wanted = ranges?.length ? joined(ranges) : null;
  const byTotal = new Map();
  const ordered = reads
    .map((read, index) => ({ read, index, time: Date.parse(read.at) }))
    .sort((a, b) => (a.time || 0) - (b.time || 0) || a.index - b.index);
  for (const { read } of ordered) {
    const { total } = read;
    if (!Number.isSafeInteger(total) || total < 1 || !Number.isSafeInteger(read.start) || !Number.isSafeInteger(read.end)) continue;
    const start = Math.max(1, read.start);
    const end = Math.min(read.end, total);
    if (end < start) continue;
    const runs = joined([...byTotal.get(total) || [], [start, end]]);
    byTotal.set(total, runs);
    const whole = wanted
      ? wanted.every(([from, to]) => from <= total && holds(runs, from, Math.min(to, total)))
      : holds(runs, 1, total);
    if (whole) return { at: read.at, agent: read.agent, transcript: read.transcript, total };
  }
  return null;
}

/**
 * For each of a pass's ledger files asked about (a batch of its unticked lines, never the whole source), whether the
 * session's agents received it whole since the pass started: one read coverage query for the batch (readCoverage.js
 * `readsOf`, its reads since `start` with no brief filter and no look at the files now), judged by readInFull.
 * @param {{ readsOf: (query: { files: string[], since: { time: string } }) =>
 *   Promise<{ files: Map<string, object[]>, unmeasured: string[] }> }} coverage the session's read coverage
 * @param {{ start: string, files: { path: string, ranges?: [number, number][] | null }[] }} query start: when the pass
 *   started (ISO); files: the ledger lines, a ranged line with its changed ranges
 * @returns {Promise<{ files: Map<string, { at: string, agent: string, transcript: string, total: number } | null>,
 *   unmeasured: string[] }>} each asked path's read (null while unread), and the engines in use whose reads Vibe64
 *   cannot measure
 */
async function passLedgerReads(coverage, { start, files }) {
  if (!files.length) return { files: new Map(), unmeasured: [] };
  const found = await coverage.readsOf({ files: files.map((file) => file.path), since: { time: start } });
  const decided = new Map(files.map((file) => [file.path, readInFull(found.files.get(file.path) || [], file.ranges)]));
  return { files: decided, unmeasured: found.unmeasured };
}

export { passLedgerReads, readInFull };
