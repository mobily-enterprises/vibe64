// How long this process's event loop was delayed, for the log lines of work that took long (a slow answer, a slow plan
// command): a line that says only how long something took can't tell waiting (for a lock, a disk, another process)
// from queueing behind other work on the one main thread (25 Dec 2026: plan reads of 9 to 30 s on a busy editor, and
// nothing said which). One timer, started with the server and stopped at its close, turns every RESOLUTION_MS; how late
// each turn came is kept for the last WINDOW_MS, so a line reads the delays of its own work's time, never the process's
// whole history as a cumulative histogram (perf_hooks' monitorEventLoopDelay) would. A delay is counted when the loop is
// free again; one still going on as a line is written (its own work blocked the loop until then) counts up to now.

const RESOLUTION_MS = 20;
const WINDOW_MS = 10 * 60_000;
const KEPT = Math.ceil(WINDOW_MS / RESOLUTION_MS);

// readable-check: allow no-process-state - per-process: this process's event loop, which only this process's timer can measure
let monitor = null;
// readable-check: allow no-process-state - per-process: how many starts of this process's monitor have not stopped yet
let monitorUsers = 0;

function createMonitor() {
  const at = new Float64Array(KEPT);
  const late = new Float64Array(KEPT);
  let count = 0;
  let next = 0;
  let lastTurn = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    at[next] = now;
    late[next] = Math.max(0, now - lastTurn - RESOLUTION_MS);
    next = (next + 1) % KEPT;
    count = Math.min(count + 1, KEPT);
    lastTurn = now;
  }, RESOLUTION_MS);
  timer.unref();
  /** @param {number} from a performance.now() time */
  function since(from) {
    const delays = [];
    for (let seen = 0; seen < count; seen += 1) {
      const index = (next - 1 - seen + KEPT) % KEPT;
      if (at[index] < from) break;
      delays.push(late[index]);
    }
    const ongoing = performance.now() - lastTurn - RESOLUTION_MS;
    if (ongoing > 0) delays.push(ongoing);
    if (!delays.length) return { max: 0, p99: 0 };
    delays.sort((a, b) => a - b);
    return {
      max: Math.round(delays.at(-1)),
      p99: Math.round(delays[Math.min(delays.length - 1, Math.ceil(delays.length * 0.99) - 1)])
    };
  }
  return Object.freeze({
    timer,
    since
  });
}

/**
 * Starts measuring this process's event-loop delay; the returned stop ends this start's use of it. Starts nest (several
 * servers in one test process): the timer stops with the last.
 * @returns {() => void}
 */
function startEventLoopDelay() {
  monitor ||= createMonitor();
  monitorUsers += 1;
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    monitorUsers -= 1;
    if (monitorUsers === 0 && monitor) {
      clearInterval(monitor.timer);
      monitor = null;
    }
  };
}

/**
 * The event loop's delays since `from` (a performance.now() time), in whole milliseconds: the longest (`max`) and the
 * 99th percentile of the measured turns (`p99`), to RESOLUTION_MS; null while nothing measures them.
 * @param {number} from
 * @returns {{ max: number, p99: number } | null}
 */
function eventLoopDelaySince(from) {
  return monitor ? monitor.since(from) : null;
}

export { RESOLUTION_MS as EVENT_LOOP_DELAY_RESOLUTION_MS, eventLoopDelaySince, startEventLoopDelay };
