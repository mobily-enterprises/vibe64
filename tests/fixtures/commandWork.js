// The work a command took, for a test that bounds it: the CPU time of the process's main thread, where its JavaScript
// runs, and of the child processes it waited for (Git), never the time it spent waiting for a CPU. A test machine runs
// several test files at once in a container with a CPU quota smaller than the CPUs it shows, so a 40 ms command's
// wall-clock time there is 40 ms or, when its process is descheduled or the quota runs out, 150 to 200 ms
// (passLedgerAtSize, checks d762c1ad and b515196d, 24 Dec 2026, while the same run's same read took 36 ms in its
// first test): a bound on that time fails on the machine's other work, never on the command's. Only Linux counts a
// process's children's time (/proc/self/stat); elsewhere (macOS) the work is the wall-clock time, as before.
import { existsSync, readFileSync } from "node:fs";

const PROC_SELF_STAT = "/proc/self/stat";
const CHILDREN_COUNTED = existsSync(PROC_SELF_STAT);
// Linux counts time in clock ticks of 1/100 s (USER_HZ, proc(5)).
const TICK_MS = 10;

/** The CPU time of this process's children that have ended and been waited for (cutime and cstime), in ms. */
function childrenCpuMs() {
  const stat = readFileSync(PROC_SELF_STAT, "utf8");
  // The fields after the process's name in parentheses start at its state (field 3): cutime and cstime are 16 and 17.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return (Number(fields[13]) + Number(fields[14])) * TICK_MS;
}

/** The CPU time of this process's main thread so far, in ms. */
function threadCpuMs() {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
}

/**
 * Runs work and answers its result, its wall-clock time (`ms`) and its work (`workMs`): the main thread's CPU time and
 * its children's, or the wall-clock time where children are not counted.
 * @template T
 * @param {() => Promise<T>} work
 * @returns {Promise<{ result: T, ms: number, workMs: number }>}
 */
async function timedWork(work) {
  const thread = threadCpuMs();
  const children = CHILDREN_COUNTED ? childrenCpuMs() : 0;
  const began = performance.now();
  const result = await work();
  const ms = Math.round(performance.now() - began);
  if (!CHILDREN_COUNTED) return { result, ms, workMs: ms };
  return { result, ms, workMs: Math.round(threadCpuMs() - thread + childrenCpuMs() - children) };
}

export { timedWork };
