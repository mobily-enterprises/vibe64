// What this process has read and written, and the memory a piece of work took, for the tests that bound them. Only
// Linux counts them (/proc/self/io, /proc/self/status); elsewhere (macOS, where the editor also runs on a person's own
// computer) each test that measures them takes IO_COUNTED and skips, saying so, and the Linux runs (CI and the test
// machines) prove those bounds. processIoRule.unit.test.js refuses a read of /proc/self/io anywhere else.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const PROC_SELF_IO = "/proc/self/io";
const PROC_SELF_STATUS = "/proc/self/status";
// Writing 5 resets the process's peak resident memory (VmHWM) to what it holds now (proc(5), since Linux 4.0).
const PROC_SELF_CLEAR_REFS = "/proc/self/clear_refs";

/** The options of a test that measures what the process reads or writes: it skips where nothing counts it. */
const IO_COUNTED = Object.freeze(existsSync(PROC_SELF_IO) ? {} : { skip: "only Linux's /proc/self/io counts what a process reads and writes" });

/**
 * This process's counters so far: rchar and wchar (bytes through read and write calls), syscr and syscw (those
 * calls), read_bytes and write_bytes (bytes from and to the disk).
 * @returns {Record<string, number>}
 */
function processIo() {
  return Object.fromEntries(readFileSync(PROC_SELF_IO, "utf8").trim().split("\n")
    .map((line) => line.split(": ")).map(([key, value]) => [key, Number(value)]));
}

/** The bytes this process has read through read calls so far (rchar). */
function bytesRead() {
  return processIo().rchar;
}

/** A line of /proc/self/status in bytes, such as VmRSS (resident now) or VmHWM (the peak since the last reset). */
function statusBytes(status, name) {
  const kib = new RegExp(`^${name}:\\s+(\\d+) kB$`, "mu").exec(status)?.[1];
  if (kib === undefined) throw new Error(`${PROC_SELF_STATUS} has no ${name} line.`);
  return Number(kib) * 1024;
}

/**
 * Runs work and says how far it raised this process's resident memory above what the process held when it began. The
 * peak is reset first, so an earlier test's peak in the same process cannot hide the work's own growth, as the
 * lifetime high-water mark (maxRSS) does.
 * @template T
 * @param {() => Promise<T>} work
 * @returns {Promise<{ result: T, rssGrowth: number }>}
 */
async function rssGrowthDuring(work) {
  writeFileSync(PROC_SELF_CLEAR_REFS, "5");
  const before = statusBytes(readFileSync(PROC_SELF_STATUS, "utf8"), "VmRSS");
  const result = await work();
  return { result, rssGrowth: statusBytes(readFileSync(PROC_SELF_STATUS, "utf8"), "VmHWM") - before };
}

export { IO_COUNTED, bytesRead, processIo, rssGrowthDuring };
