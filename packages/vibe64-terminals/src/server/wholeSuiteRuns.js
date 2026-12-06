// Tests run once, at a plan's end: a turn that runs the whole suite straight in the shell during Implementation is
// found in its transcripts (readCoverageReads.js), from where they ended as the turn started, and its report is refused
// (assistantRoutingOutcomes.js). A whole-suite run is one of the Stack's Verification commands, or a runner Vibe64
// knows given no files of its own (runsWholeSuite); a check of named files is an item's own.
import { runsWholeSuite } from "@local/vibe64-genesis/server";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { sessionTranscripts } from "./readCoverage/sessionReadCoverage.js";
import { transcriptEnds, transcriptShellCommands } from "./readCoverage/readCoverageReads.js";
import { readStackChecks } from "./planItemChecks.js";

// Words a command runs another command behind: `timeout 600 npm test`, `env CI=1 npm test`, `time npm test`.
const RUNS_BEHIND = new Set(["env", "time", "nice", "nohup", "command", "exec"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const REDIRECTION = /^\d*(?:>>?|<|>&|&>)/u;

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
      // Its options, then the duration.
      let index = 1;
      while (rest[index]?.startsWith("-")) index += 1;
      rest = rest.slice(index + 1);
    } else {
      return rest;
    }
  }
}

/**
 * The first whole-suite run a shell command line holds, as its words read, or "".
 * @param {string} line
 * @param {{ verification?: string[][], scripts?: Record<string, string> }} declared
 */
function wholeSuiteShellRun(line, declared) {
  for (const words of shellCommands(String(line || ""))) {
    const own = ownWords(words);
    if (own[0] !== "cd" && runsWholeSuite(own, declared)) return own.join(" ");
  }
  return "";
}

/**
 * What the turns of a session's Main chat ran in the shell: `start` records where its transcripts end as a turn starts,
 * `wholeSuiteRuns` the whole-suite runs since, each as its words read.
 * @param {{ claudeConfigRoot: () => string, codexHome: string }} homes where Claude Code and Codex keep conversations
 * @param {{ stack?: (sourceRoot: string) => Promise<{ verification: { argv: string[] }[], scripts: Record<string, string> }> }} [options]
 */
function createTurnShellRuns(homes, { stack = readStackChecks } = {}) {
  async function files(session) {
    const found = await sessionTranscripts(session, homes);
    return [...found.main, ...found.helpers];
  }
  /** Where the session's transcripts end as a turn starts. */
  async function start(context) {
    return transcriptEnds(await files(context.session));
  }
  /** The whole-suite runs the transcripts record since `cursors`, each as its words read. */
  async function wholeSuiteRuns(context, cursors) {
    const commands = [];
    for (const file of await files(context.session)) commands.push(...await transcriptShellCommands(file, cursors?.[file]?.offset ?? 0));
    if (!commands.length) return [];
    const declared = await stack(sessionSourcePath(context.session));
    const known = { verification: declared.verification.map((entry) => entry.argv), scripts: declared.scripts };
    return commands.map(({ command }) => wholeSuiteShellRun(command, known)).filter(Boolean);
  }
  return Object.freeze({
    start,
    wholeSuiteRuns
  });
}

// Without transcripts to read (a temporary chat's routing, a test), no run is found.
const NO_TURN_SHELL_RUNS = Object.freeze({ start: async () => null, wholeSuiteRuns: async () => [] });

export { NO_TURN_SHELL_RUNS, createTurnShellRuns, wholeSuiteShellRun };
