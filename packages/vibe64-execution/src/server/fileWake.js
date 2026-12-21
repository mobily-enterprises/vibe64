// A wait for what another process writes into a folder: it sleeps until the folder says the awaited file changed, or
// its signal aborts, never on a short fixed timer. The time each caller gives pause() is only the safety check for a
// notification the watch missed (or could not be set up: an inotify limit, a folder not made yet). That fallback is
// the caller's own *_FALLBACK_MS constant, which tests/server/shortPollRule.unit.test.js requires to be at least a
// second; this module sets no time of its own.
import { watch } from "node:fs";

/**
 * Watches `folder` for changes to `name`. Each try of the caller begins with reset(); pause(ms) then returns at once if a
 * change (or the signal's abort) came since, so several notifications before the next try cause one try, and otherwise
 * sleeps until the next one or ms, whichever comes first. close() ends the watch and removes the abort listener.
 * @param {string} folder
 * @param {string} name
 * @param {{ signal?: AbortSignal | null }} [options] an abort wakes the wait, as a change does
 * @returns {{ reset: () => void, pause: (ms: number) => Promise<void>, close: () => void }}
 */
function createFileWake(folder, name, { signal = null } = {}) {
  let wokenSinceReset = false;
  let resolvePause = null;
  const wake = () => {
    wokenSinceReset = true;
    resolvePause?.();
  };
  let watcher = null;
  try {
    watcher = watch(folder, { persistent: false }, (event, changed) => {
      if (!changed || String(changed) === name) wake();
    });
    watcher.on("error", () => watcher.close());
  } catch {
    // Without a watch, each pause lasts its whole time, and the caller's next try finds the change.
  }
  signal?.addEventListener("abort", wake);

  function reset() {
    wokenSinceReset = false;
  }

  async function pause(ms) {
    if (wokenSinceReset) return;
    let timer = null;
    await new Promise((resolve) => {
      resolvePause = resolve;
      timer = setTimeout(resolve, Math.max(0, ms));
    });
    clearTimeout(timer);
    resolvePause = null;
  }

  function close() {
    watcher?.close();
    signal?.removeEventListener("abort", wake);
  }

  return Object.freeze({
    reset,
    pause,
    close
  });
}

export { createFileWake };
