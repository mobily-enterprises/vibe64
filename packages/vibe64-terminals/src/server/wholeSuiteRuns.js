// Tests run once, at a plan's end: a turn that runs the whole suite straight in the shell during Implementation is
// found in its transcripts (readCoverageReads.js), from where they ended as the turn started, and its report is refused
// (assistantRoutingOutcomes.js). A whole-suite run is one of the Stack's Verification commands, or a runner Vibe64
// knows given no files of its own (runsWholeSuite); a check of named files is an item's own.
import { runsWholeSuite } from "@local/vibe64-genesis/server";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { sessionTranscripts } from "./readCoverage/sessionReadCoverage.js";
import { shellCommandsFrom, transcriptEnds } from "./readCoverage/readCoverageReads.js";
import { readStackChecks } from "./planItemChecks.js";

// How many transcripts' whole-suite runs a session's turn shell runs keep, the oldest dropped first.
const SCANNED_TRANSCRIPTS = 4096;

// Words a command runs another command behind: `timeout 600 npm test`, `env CI=1 npm test`, `time npm test`.
const RUNS_BEHIND = new Set(["env", "time", "nice", "nohup", "command", "exec"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const REDIRECTION = /^\d*(?:>>?|<|>&|&>)/u;
// timeout's options whose value, written apart, is the next word: `timeout -s KILL 600`, `timeout -k 5 600`.
const TIMEOUT_VALUE_OPTIONS = new Set(["-s", "--signal", "-k", "--kill-after"]);
// A shell that runs the script after its -c option: `bash -lc "npm test"`, `sh -c '…'`.
const SHELL = /^(?:ba|z|da)?sh$/u;
const SCRIPT_OPTION = /^-[A-Za-z]*c[A-Za-z]*$/u;

/** A shell command line's simple commands, each its words: split where the shell would (&&, ||, ;, |, &, newlines). */
function shellCommands(line) {
  const commands = [[]];
  let word = null;
  let quote = "";
  const end = () => {
    if (word !== null) commands.at(-1).push(word);
    word = null;
  };
  for (let at = 0; at < line.length; at += 1) {
    const character = line[at];
    if (quote) {
      if (character === quote) quote = "";
      else if (character === "\\" && quote === "\"" && at + 1 < line.length) word += line[++at];
      else word += character;
    } else if (character === "'" || character === "\"") {
      quote = character;
      word ??= "";
    } else if (character === "\\" && at + 1 < line.length) {
      word = (word ?? "") + line[++at];
    } else if (/\s/u.test(character) && character !== "\n") {
      end();
    } else if (";&|\n".includes(character)) {
      end();
      commands.push([]);
    } else {
      word = (word ?? "") + character;
    }
  }
  end();
  return commands.filter((words) => words.length);
}

/** A simple command's own words: without environment words, redirections and what it runs behind (timeout 600). */
function ownWords(words) {
  let rest = words.filter((word) => !REDIRECTION.test(word));
  for (;;) {
    if (ASSIGNMENT.test(rest[0] || "")) {
      rest = rest.slice(1);
    } else if (RUNS_BEHIND.has(rest[0])) {
      rest = rest.slice(1);
    } else if (rest[0] === "timeout") {
      // Its options, each with its value when written apart, then the duration.
      let index = 1;
      while (rest[index]?.startsWith("-")) index += TIMEOUT_VALUE_OPTIONS.has(rest[index]) ? 2 : 1;
      rest = rest.slice(index + 1);
    } else {
      return rest;
    }
  }
}

/** The script a shell's words run with -c (`bash -o pipefail -lc "npm test"`), or null when they run none. */
function shellScript(words) {
  if (!SHELL.test(String(words[0] || "").split("/").at(-1))) return null;
  for (let index = 1; words[index]?.startsWith("-") || words[index]?.startsWith("+"); index += 1) {
    if (SCRIPT_OPTION.test(words[index])) return words[index + 1] ?? null;
    // -o and +o name a shell option as the next word.
    if (/^[-+]o$/u.test(words[index])) index += 1;
  }
  return null;
}

/**
 * The first whole-suite run a shell command line holds, as its words read, or "": a shell's -c script is read as the
 * shell runs it.
 * @param {string} line
 * @param {{ verification?: string[][], scripts?: Record<string, string> }} declared
 */
function wholeSuiteShellRun(line, declared) {
  for (const words of shellCommands(String(line || ""))) {
    const own = ownWords(words);
    const script = shellScript(own);
    const run = script !== null ? wholeSuiteShellRun(script, declared)
      : own[0] !== "cd" && runsWholeSuite(own, declared) ? own.join(" ") : "";
    if (run) return run;
  }
  return "";
}

/**
 * What the turns of a session's Main chat ran in the shell: `start` records where its transcripts end as a turn starts,
 * `wholeSuiteRuns` the whole-suite runs since, each as its words read.
 * @param {{ claudeConfigRoot: () => string, codexHome: string }} homes where Claude Code and Codex keep conversations
 * @param {{ stack?: (sourceRoot: string) => Promise<{ verification: { argv: string[] }[], scripts: Record<string, string> }>,
 *   transcripts?: (session: object) => Promise<{ main: string[], helpers: string[] }> }} [options] transcripts: the
 *   session's Main chat's and its helpers' (sessionTranscripts)
 */
function createTurnShellRuns(homes, { stack = readStackChecks, transcripts = (session) => sessionTranscripts(session, homes) } = {}) {
  // Each transcript's whole-suite runs from a turn's start on, as far as it was read, and the Stack they were read
  // against: a plan outcome reads only what was written since the last one (23 Dec 2026: every outcome of a Master
  // pass's turn read its 150 helpers' transcripts whole again, tens of megabytes, as none was there when the turn
  // started), and reads only those new commands against the Stack (26 Dec 2026, data pass: each outcome read every
  // command since the turn's start again, from a copy of them all kept for up to 4096 transcripts).
  // readable-check: allow no-process-state - per-process: what this process read of files on disk, kept while each is as it read it
  const scanned = new Map();
  async function runsSince(file, offset, knownNow) {
    const kept = scanned.get(file);
    const goesOn = kept && kept.from === offset;
    const read = await shellCommandsFrom(file, goesOn ? kept.end : offset);
    scanned.delete(file);
    // The transcript replaced or cut since: read again from the turn's start.
    if (goesOn && (read.ino !== kept.ino || read.from !== kept.end)) return runsSince(file, offset, knownNow);
    if (read.ino === null) return { commands: 0, runs: [] };
    const commands = (goesOn ? kept.commands : 0) + read.commands.length;
    let entry = { from: offset, end: read.end, ino: read.ino, commands, stack: "", runs: [] };
    if (commands) {
      const { known, stack } = await knownNow();
      // The Stack changed since its commands were read: read them again from the turn's start against this one.
      if (goesOn && kept.commands && kept.stack !== stack) return runsSince(file, offset, knownNow);
      const runs = read.commands.map(({ command }) => wholeSuiteShellRun(command, known)).filter(Boolean);
      entry = { ...entry, stack, runs: goesOn ? [...kept.runs, ...runs] : runs };
    }
    scanned.set(file, entry);
    while (scanned.size > SCANNED_TRANSCRIPTS) scanned.delete(scanned.keys().next().value);
    return entry;
  }
  async function files(session) {
    const found = await transcripts(session);
    return [...found.main, ...found.helpers];
  }
  /** Where the session's transcripts end as a turn starts. */
  async function start(context) {
    return transcriptEnds(await files(context.session));
  }
  /** The whole-suite runs the transcripts record since `cursors`, each as its words read. */
  async function wholeSuiteRuns(context, cursors) {
    // The Stack is read once an outcome, and only when a transcript has commands since the turn started.
    let declared = null;
    const knownNow = () => (declared ??= stack(sessionSourcePath(context.session)).then((found) => {
      const known = { verification: found.verification.map((entry) => entry.argv), scripts: found.scripts };
      return { known, stack: JSON.stringify(known) };
    }));
    const runs = [];
    for (const file of await files(context.session)) runs.push(...(await runsSince(file, cursors?.[file]?.offset ?? 0, knownNow)).runs);
    return runs;
  }
  return Object.freeze({
    start,
    wholeSuiteRuns
  });
}

// Without transcripts to read (a temporary chat's routing, a test), no run is found.
const NO_TURN_SHELL_RUNS = Object.freeze({ start: async () => null, wholeSuiteRuns: async () => [] });

export { NO_TURN_SHELL_RUNS, createTurnShellRuns, wholeSuiteShellRun };
