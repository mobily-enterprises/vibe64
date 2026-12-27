// How many browser-test runs this editor's host runs at once, and the order the rest wait in. Every run that starts a
// headless browser on the host takes a slot first: the managed browser runner's (`vibe64-helper playwright`) and a
// host's check of browser specs that runs here rather than elsewhere. Nothing capped them before (27 Dec 2026: one
// host had 93 Chromium processes on 8 cores, at load 15, from one session's proof runs).
import os from "node:os";
import { testConcurrency } from "@jskit-ai/jskit-catalog/test-budget";

/**
 * The browser-test runs `cores` CPUs hold at once. A run takes JSKIT's default workers (half the test budget, which is
 * half the CPUs: browserTestWorkers()), and each worker is a browser and an app server, about two threads; so runs at
 * once × 2 × workers stays within the cores. That is 2 on 4 cores (1 worker each) and on 8 or 16 (2 or 4 each), 1 on
 * fewer than 4: a quarter of the cores would give a 4-core host one run, and half of them would give an 8-core host four
 * runs of two browsers each, the load the incident above ran at.
 * @param {number} cores
 * @returns {number} a whole number of at least 1
 */
function browserRunsAtOnce(cores) {
  const cpus = Math.max(1, Math.floor(Number(cores) || 1));
  const workers = Math.max(1, Math.floor(testConcurrency({ env: {}, parallelism: cpus }) / 2));
  return Math.max(1, Math.floor(cpus / (2 * workers)));
}

/**
 * The slots: `take()` answers a function that frees the slot taken, at once when one is free and no run waits (a stop
 * then is the run's own to handle, as without slots), else in the order the runs asked (first in, first out), after
 * telling `onWait` the line to show; null when `signal` aborts before a slot comes. A run freed twice frees one slot.
 * @param {{ atOnce: number }} input
 */
function createBrowserRunSlots({ atOnce }) {
  const most = Math.max(1, Math.floor(atOnce) || 1);
  let running = 0;
  const waiting = [];

  const freeing = () => {
    let freed = false;
    return () => {
      if (freed) return;
      freed = true;
      running -= 1;
      grantNext();
    };
  };

  function grantNext() {
    while (running < most && waiting.length > 0) {
      running += 1;
      waiting.shift().resolve(freeing());
    }
  }

  /**
   * @param {{ signal?: AbortSignal | null, onWait?: (line: string) => unknown }} [input]
   * @returns {Promise<(() => void) | null>}
   */
  async function take({ signal = null, onWait = () => {} } = {}) {
    if (running < most && waiting.length === 0) {
      running += 1;
      return freeing();
    }
    if (signal?.aborted) return null;
    const turn = Promise.withResolvers();
    const ahead = waiting.length;
    waiting.push(turn);
    const leave = () => {
      const at = waiting.indexOf(turn);
      if (at < 0) return;
      waiting.splice(at, 1);
      turn.resolve(null);
    };
    signal?.addEventListener("abort", leave, { once: true });
    try {
      const line = `waiting for a browser slot on this host: ${running} running${ahead > 0 ? `, ${ahead} waiting ahead of this one` : ""} `
        + `(${most} at once here).`;
      // A line that can't be shown costs only the line: the run keeps its place.
      await Promise.resolve().then(() => onWait(line)).catch(() => {});
      return await turn.promise;
    } finally {
      signal?.removeEventListener("abort", leave);
    }
  }

  /** The runs holding a slot now. */
  function runningNow() {
    return running;
  }

  /** The runs waiting for one. */
  function waitingNow() {
    return waiting.length;
  }

  return Object.freeze({
    take,
    running: runningNow,
    waiting: waitingNow,
    atOnce: most
  });
}

let hostSlots = null;

/** The slots every browser-test run of this editor's host shares, sized from the host's cores. */
function hostBrowserRunSlots() {
  hostSlots ||= createBrowserRunSlots({ atOnce: browserRunsAtOnce(os.availableParallelism()) });
  return hostSlots;
}

export { browserRunsAtOnce, createBrowserRunSlots, hostBrowserRunSlots };
