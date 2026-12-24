import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A server that waits for what another process writes by reading a file again on a short fixed timer costs CPU in
// proportion to how many waits are open and how long they last, not to the work. Every agent command's wait for its
// result once read result.txt every 25 ms (AGENT_SESSION_COMMAND_POLL_MS) for the command's whole length: 15 commands
// waiting at once, some for 20 minutes, kept a fifth of a core busy on an editor otherwise idle (20 Dec 2026). This
// reads every editor server source and refuses a *_POLL_MS or *_POLL_INTERVAL_MS constant below 250 ms. A short check
// that cannot last as long as a command (a bounded lock or start-up wait) says why below; an entry that no longer
// matches fails, so the list stays true. A wait that sleeps on a watch or a signal keeps a timer only as the safety
// check for a notification it missed, a *_FALLBACK_MS constant (createFileWake's callers pass theirs to its pause),
// which it refuses below 1000 ms with no exception. It matches only constants so named, in public's
// packages/*/src/server: a short wait written inline, or under another name, or in a host's own packages, is outside it.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PACKAGES = path.join(REPO_ROOT, "packages");
const SKIPPED_FOLDERS = new Set(["node_modules"]);
const MIN_POLL_MS = 250;
const MIN_FALLBACK_MS = 1000;
const POLL_CONSTANT = /\bconst\s+((?:[A-Z0-9]+_)*POLL(?:_INTERVAL)?_MS)\s*=\s*(\d[\d_]*)\s*;/gu;
const FALLBACK_CONSTANT = /\bconst\s+((?:[A-Z0-9]+_)*FALLBACK_MS)\s*=\s*(\d[\d_]*)\s*;/gu;
const FIX = "wait on a watch or a completion signal with a >=1 s fallback, as waitForCommandResult and the project " +
  "source lock do through createFileWake (packages/vibe64-execution/src/server/fileWake.js)";
const ALLOWED = Object.freeze([
  {
    file: "packages/vibe64-execution/src/server/managedExecution.js",
    constant: "MANAGED_COMMAND_POLL_MS",
    reason: "a managed detached start reads its new unit's processes every 25 ms only until its runner has started its " +
      "command, at most 10 s (MANAGED_COMMAND_START_WAIT_MS) and once per start; the start's caller waits on it"
  },
  {
    file: "packages/vibe64-runtime/src/server/sessionLocks.js",
    constant: "SESSION_LOCK_POLL_MS",
    reason: "runSessionExclusive's callers (acquireSessionLock) try the lock every 20 ms while it is held, by this " +
      "process or another, but only for the wait each one asks for (waitMs), at most 60 s"
  },
  {
    file: "packages/vibe64-terminals/src/server/assistantRoutingAdmission.js",
    constant: "STOPPED_TURN_POLL_MS",
    reason: "a message waits at most 10 s for a stopped turn to end, reading the session's state, no file"
  },
  {
    file: "packages/vibe64-terminals/src/server/codexAttachmentFolders.js",
    constant: "ATTACHMENT_LOCK_POLL_MS",
    reason: "an attachment's lock is held for one upload's copy or delete, and waited for at most 30 s"
  },
  {
    file: "packages/vibe64-terminals/src/server/outputTargetLaunchCoordination.js",
    constant: "PREPARE_POLL_MS",
    reason: "a Preview restart reads its run's terminal state in memory (readTerminalSession), no file, " +
      "once per restart"
  }
]);

async function sourceFiles(folder) {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) files.push(...await sourceFiles(entryPath));
    if (entry.isFile() && entry.name.endsWith(".js")) files.push(entryPath);
  }
  return files;
}

/** Every constant `pattern` matches below `minMs` in packages/<package>/src/server. */
async function shortConstants(pattern, minMs) {
  const found = [];
  for (const entry of await readdir(PACKAGES, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const file of await sourceFiles(path.join(PACKAGES, entry.name, "src", "server"))) {
      const relative = path.relative(REPO_ROOT, file).split(path.sep).join("/");
      for (const match of (await readFile(file, "utf8")).matchAll(pattern)) {
        const ms = Number(match[2].replaceAll("_", ""));
        if (ms < minMs) found.push({ file: relative, constant: match[1], ms });
      }
    }
  }
  return found;
}

test("no editor server code checks for another process's work faster than every 250 ms", async () => {
  const found = await shortConstants(POLL_CONSTANT, MIN_POLL_MS);
  const allowed = ({ file, constant }) => ALLOWED.some((entry) => entry.file === file && entry.constant === constant);
  assert.deepEqual(
    found.filter((poll) => !allowed(poll)).map(({ file, constant, ms }) => `${file}: ${constant} = ${ms}`),
    [],
    `a fixed check under ${MIN_POLL_MS} ms costs CPU for as long as its wait lasts: ${FIX}; ` +
      "or, for a short bounded wait, add it to ALLOWED with its reason"
  );
  assert.deepEqual(
    ALLOWED.filter((entry) => !found.some(({ file, constant }) => entry.file === file && entry.constant === constant))
      .map(({ file, constant }) => `${file}: ${constant}`),
    [],
    "each allowed short check still exists: remove the entries that no longer match"
  );
});

test("a watched wait's fallback check comes at most once a second", async () => {
  assert.deepEqual(
    (await shortConstants(FALLBACK_CONSTANT, MIN_FALLBACK_MS)).map(({ file, constant, ms }) => `${file}: ${constant} = ${ms}`),
    [],
    `a fallback under ${MIN_FALLBACK_MS} ms is a short fixed check under another name: it runs for as long as the wait ` +
      "lasts whether or not the watch works; keep it at 1000 ms or more"
  );
});
