// `vibe64-helper pass`: the session's AI's one door to a Genesis pass's state, which Genesis owns and Vibe64 keeps in
// the editor's private state (genesisPassRun.js, `--state-dir`), so the AI reaches it only through these subcommands
// and never writes the state it is judged by. The AI's subcommands are the contract's own: status, tick, add, leave-out
// and finding. A tick submits only the files Vibe64's read tracker saw an agent of the session receive whole since the
// run started (passLedgerReads.js), never a file the AI names alone; every change the AI asks for goes as
// `host:vibe64`, so a file it leaves out waits for the person's own decision in the chat's Passes. A finding is a
// record (Genesis 1.12.0): fixed in a commit, or not fixed with the reason. Starting a run and its later steps (start,
// step, review, verify, finish) are Vibe64's to drive: asked for them, the command refuses, saying so. Genesis's
// refusals (PASS_*) reach the AI as they are. The command line is parsed on the server, so every refusal of it names
// what the command takes.
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { agentControlIdentitySource } from "@local/vibe64-execution/server";
import { refuseUnreadFields } from "@local/vibe64-core/server/commandInput";
import { planError } from "./assistantWorkPlanFiles.js";
import { usageError } from "./commandUsageError.js";
import { BY_VIBE64, createGenesisPassRun } from "./genesisPassRun.js";
import { ledgerLineRanges, passLedgerReads } from "./passLedgerReads.js";
import { plural } from "./readCoverage/agentCoverageCommand.js";

// Files a coverage query asks about at once: a project's Data pass ticked its 5,726 files by hand 300 a call (23 Dec 2026).
const TICK_BATCH = 300;
const SHOWN = 50;
// Every change through this command is recorded as Vibe64's (BY_VIBE64, `host:vibe64`), on the AI's behalf. Nothing the
// AI sends records one as the person's (24 Dec 2026, security pass: `pass leave-out --person` wrote "(the person)" for
// any file the AI chose), so a file it leaves out waits for the person; only the person's own Passes actions go
// `--by person`.
const AI_OPERATIONS = Object.freeze(["status", "tick", "add", "leave-out", "finding"]);
// Genesis's subcommands that are Vibe64's to drive, never the AI's, each with why.
const VIBE64_RUNS_IT = "Vibe64 runs it itself when the pass reaches it, never the AI";
const VIBE64_OPERATIONS = Object.freeze({
  start: "pass start is Vibe64's: it starts a pass's run itself when the person (or a Master pass) runs the pass, never the AI.",
  step: `pass step is Vibe64's: ${VIBE64_RUNS_IT}. Record every finding (pass finding) and end your turn: Vibe64 moves the run on.`,
  review: `pass review is Vibe64's: ${VIBE64_RUNS_IT}, with its own review turn of the run's whole diff.`,
  verify: `pass verify is Vibe64's: ${VIBE64_RUNS_IT}. A pass has no final check: the whole Verification runs only when the person asks.`,
  finish: `pass finish is Vibe64's: ${VIBE64_RUNS_IT}, once the run is reviewed, and then it saves.`,
  abandon: "pass abandon is the person's: only the person can, with Abandon in the chat's Passes. Tell them why the pass should stop.",
  queue: `pass queue is Vibe64's: ${VIBE64_RUNS_IT} for a Master pass.`
});
// The options with one value each subcommand reads besides its words.
const OPTIONS = Object.freeze({ status: [], tick: [], add: [], "leave-out": ["--reason"], finding: ["--commit", "--reason"] });
// Options the AI may know from Genesis's own command, each refused with why it is not the AI's.
const REFUSED_OPTIONS = Object.freeze({
  "--by": ["Vibe64 records who made each change itself: --by is never the AI's.", "vibe64_pass_command_by_refused"],
  "--person": ["Only the person decides as the person, in the chat's Passes: --person is never the AI's.", "vibe64_pass_command_by_refused"],
  "--state-dir": ["Vibe64 keeps the pass's state where only it reaches: --state-dir is never the AI's.", "vibe64_pass_command_state_refused"]
});
const PASS_FIELDS = Object.freeze({ operation: "pass", fields: ["args"], required: ["args"] });

const PASS_USAGE = [
  "Usage (the AI's commands):",
  "  vibe64-helper pass status [<pass>]",
  "  vibe64-helper pass tick [<file>...]",
  "  vibe64-helper pass add <file>...",
  "  vibe64-helper pass leave-out <file>... --reason \"<why>\"",
  "  vibe64-helper pass finding \"<what and why>\" --commit <sha>",
  "  vibe64-helper pass finding \"<what>\" --reason \"<why not fixed>\"",
  "A pass's state is Genesis's, kept by Vibe64 where only this command reaches it; Vibe64 starts each pass's run itself.",
  "status prints the run's step, its counts, up to 50 unread files and its findings. tick ticks the named files (none named: the unread ones",
  "status lists) that Vibe64 saw an agent of this session receive whole since the run started: your word never ticks",
  "a file, so read it first. add puts files of the source on the ledger, unread; leave-out takes unread ones off with",
  "the reason, and each waits for the person, who decides it in the chat's Passes: tell them. finding records one",
  "finding: fixed, with --commit naming the commit that fixes it, or not fixed, with --reason saying why. It runs",
  "nothing: never run a check per finding; run the focused tests of what you changed together, once your fixes are in.",
  "Vibe64 starts the run and runs its later steps itself (start, step, review, finish): you never run them.",
  "A pass has no final check: the whole Verification runs only when the person asks.",
  "Paths are from the source's root."
].join("\n");

/** A path from the source's root as the ledger lists it; one outside the source is refused. */
function ledgerPath(file) {
  const name = path.posix.normalize(String(file || ""));
  if (!name || name === "." || path.posix.isAbsolute(name) || name === ".." || name.startsWith("../")) {
    throw usageError(`${file} is not a path inside the source: give paths from the source's root.`, "vibe64_pass_command_path_invalid");
  }
  return name;
}

/**
 * Paths from the source's root as a ledger lists them, each once; one outside the source is refused.
 * @param {string[]} files
 */
const ledgerPaths = (files) => [...new Set((files || []).map(ledgerPath))];

const noRun = () => planError("No pass is running in this session: Vibe64 starts one when the person runs a pass.", "vibe64_pass_run_none");

/**
 * The open run's unread ledger lines as status lists them, each with the ranges a since-run reads when status gives
 * them (`{ path, info }` or `{ path, ranges }`); a bare path is read whole.
 * @param {{ ledger?: { unread?: Array<string | { path: string, info?: string, ranges?: string }> } }} status
 */
function unreadLines(status) {
  return (status.ledger?.unread || []).map((entry) => (typeof entry === "string"
    ? { path: entry, ranges: null }
    : { path: String(entry.path), ranges: ledgerLineRanges(String(entry.ranges ?? entry.info ?? "")) }));
}

// A tick with no files named sends the files it found read whole to Genesis this many at a time, and drops from a batch
// the files Genesis refuses as off the ledger or left out (its refusal names them).
const SWEEP_TICK_BATCH = 2000;
const SWEEP_REFUSALS = Object.freeze(["PASS_NOT_IN_LEDGER", "PASS_LEFT_OUT"]);
// The sessions' sources whose open run's ticked files the editor keeps for later sweeps, the most recently ticked.
const TICKED_RUNS = 64;

/**
 * Ticks the open run's files its session's agents received whole since it started: the named ones, or with none every
 * file read coverage saw read since the run started, then the unread lines status lists, read again after each round
 * that ticked some, until a round ticks none. Read coverage is asked once per batch of 300 (passLedgerReads.js), and
 * only the files it found read whole go to Genesis, as Vibe64's (`host:vibe64`): nothing the AI names is ticked on its
 * word. A named file is asked about whole.
 * A sweep leaves out the files already seen ticked on the run (`tickedOn`): a tick is never undone (Genesis's passes.md),
 * so only the reads not yet ticked cost a question.
 * @param {{ passRun: object, context: object, coverage: () => Promise<{ readsOf: Function, filesRead: Function }>,
 *   tickedOn?: (run: object) => Set<string> }} door
 * @param {string[]} files
 */
async function tickReadFiles({ passRun, context, coverage, tickedOn = () => new Set() }, files) {
  const status = await passRun.status(context);
  if (!status?.run) throw noRun();
  const { run } = status;
  const seenTicked = tickedOn(run);
  let reads = null;
  const unread = status.ledger?.unreadCount ?? null;
  const result = { pass: run.pass, asked: 0, ticked: [], already: [], notRead: [], unreceived: [], unread, unmeasured: new Set() };
  /** Coverage's answer for `lines`, a batch at a time: the paths read whole, with those not read in result.notRead. */
  const readWhole = async (lines, { noted = true } = {}) => {
    const whole = [];
    for (let index = 0; index < lines.length; index += TICK_BATCH) {
      const batch = lines.slice(index, index + TICK_BATCH);
      reads ||= await coverage();
      const found = await passLedgerReads(reads, { start: run.startedAt, files: batch });
      for (const engine of found.unmeasured) result.unmeasured.add(engine);
      whole.push(...batch.filter((line) => found.files.get(line.path)).map((line) => line.path));
      if (!noted) continue;
      for (const line of batch.filter((entry) => !found.files.get(entry.path))) {
        result.notRead.push(line.path);
        result.unreceived.push({ path: line.path, ...found.unreceived?.get(line.path) });
      }
    }
    return whole;
  };
  const ticked = (answer) => {
    for (const file of [...answer.ticked || [], ...answer.already || []]) seenTicked.add(file);
    result.ticked.push(...answer.ticked || []);
    if (Number.isInteger(answer.unread)) result.unread = answer.unread;
    return (answer.ticked || []).length;
  };
  /** One round: coverage's answer for `lines`, then one Genesis tick of each batch read whole; answers how many it ticked. */
  const round = async (lines) => {
    let count = 0;
    for (let index = 0; index < lines.length; index += TICK_BATCH) {
      const batch = lines.slice(index, index + TICK_BATCH);
      result.asked += batch.length;
      const whole = await readWhole(batch);
      if (!whole.length) continue;
      const answer = await passRun.tick(context, { files: whole, by: BY_VIBE64 });
      result.already.push(...answer.already || []);
      count += ticked(answer);
    }
    return count;
  };
  /**
   * Every file read coverage saw read since the run started, judged whole, goes to Genesis in big batches: its status
   * lists only 50 unread lines and hashes the whole source each time, so paging through it alone took a status per 50
   * files (a project's 5,726-file pass: about 115, past the command's 120 s; 26 Dec 2026). A file off the ledger, left
   * out or waiting is refused by name and dropped; one ticked before is Genesis's `already`, which a sweep never reports,
   * and only the files it ticks count as asked. A since-run's line read only in its ranges is left to status's pages. A
   * file seen ticked before is never asked about again (26 Dec 2026, data pass: each tick of a 5,726-file pass asked
   * coverage and Genesis again about every file read since the run started).
   */
  const sweep = async () => {
    reads ||= await coverage();
    const read = (await reads.filesRead({ since: { time: run.startedAt } })).filter((file) => !seenTicked.has(file));
    const whole = await readWhole(read.map((file) => ({ path: file, ranges: null })), { noted: false });
    let count = 0;
    for (let index = 0; index < whole.length; index += SWEEP_TICK_BATCH) {
      let batch = whole.slice(index, index + SWEEP_TICK_BATCH);
      while (batch.length) {
        const answer = await passRun.tick(context, { files: batch, by: BY_VIBE64 }).catch((error) => {
          const refused = new Set(SWEEP_REFUSALS.includes(error?.code) ? error.details?.paths || [] : []);
          if (!batch.some((file) => refused.has(file))) throw error;
          batch = batch.filter((file) => !refused.has(file));
          return null;
        });
        if (!answer) continue;
        result.asked += (answer.ticked || []).length;
        count += ticked(answer);
        break;
      }
    }
    return count;
  };
  if (files.length) {
    await round(ledgerPaths(files).map((file) => ({ path: file, ranges: null })));
  } else {
    // Status lists the first unread lines: each round that ticks some lets the next status list more, unless the page
    // listed every unread line.
    const asked = new Set();
    let page = await sweep() ? await passRun.status(context, { pass: run.pass }) : status;
    for (;;) {
      const listed = unreadLines(page);
      const fresh = listed.filter((line) => !asked.has(line.path));
      for (const line of fresh) asked.add(line.path);
      if (!fresh.length || await round(fresh) === 0 || !(listed.length < (page.ledger?.unreadCount ?? Infinity))) break;
      page = await passRun.status(context, { pass: run.pass });
    }
  }
  const unlisted = files.length || !Number.isInteger(result.unread) ? 0 : Math.max(0, result.unread - result.notRead.length);
  return { ...result, unmeasured: [...result.unmeasured], unlisted };
}

/**
 * Whether a path from the source's root names a file of the source an agent can read: a regular file with something in
 * it, reached through no link (whose target may be outside the source).
 * @param {string} realRoot the source's root, its links resolved
 * @param {string} file
 */
async function readableSourceFile(realRoot, file) {
  const full = path.join(realRoot, file);
  if (await realpath(full).catch(() => "") !== full) return false;
  const info = await lstat(full).catch(() => null);
  return Boolean(info?.isFile() && info.size > 0);
}

/**
 * Puts files of the source on the open run's ledger, unread, as Vibe64's: only regular files with something to read
 * reached through no link; the others are named back and never sent.
 * @param {{ passRun: object, context: object }} door
 * @param {string[]} files
 */
async function addSourceFiles({ passRun, context }, files) {
  const realRoot = await realpath(context.sourceRoot);
  const readable = [];
  const missing = [];
  for (const file of ledgerPaths(files)) (await readableSourceFile(realRoot, file) ? readable : missing).push(file);
  const answer = readable.length ? await passRun.add(context, { files: readable, by: BY_VIBE64 }) : { added: [], already: [] };
  return { ...answer, missing };
}

const short = (sha) => String(sha || "").slice(0, 7);

/**
 * The command line as `{ operation, words, files, reason, commit }` and what its subcommand reads, refusing
 * what is Vibe64's or the person's.
 * @param {string[]} args
 */
function readPassCommandInput(args) {
  const [operation = "", ...afterOperation] = args;
  if (VIBE64_OPERATIONS[operation]) throw usageError(VIBE64_OPERATIONS[operation], "vibe64_pass_command_vibe64_runs_it");
  if (!AI_OPERATIONS.includes(operation)) {
    throw usageError(`${operation || "Nothing"} is not a pass operation: use ${AI_OPERATIONS.join(", ")}.`, "vibe64_pass_command_operation_invalid");
  }
  const takes = OPTIONS[operation];
  const input = { operation, words: [], files: [], reason: "", commit: "" };
  for (let index = 0; index < afterOperation.length; index += 1) {
    const arg = afterOperation[index];
    if (arg === "--") {
      input.words.push(...afterOperation.slice(index + 1));
      break;
    }
    if (!arg.startsWith("-")) {
      input.words.push(arg);
      continue;
    }
    const option = arg.split("=")[0];
    if (REFUSED_OPTIONS[option]) throw usageError(...REFUSED_OPTIONS[option]);
    if (!takes.includes(option)) throw usageError(`pass ${operation} does not read ${option}.`, "vibe64_pass_command_option_unknown");
    const value = arg === option ? afterOperation[++index] : arg.slice(option.length + 1);
    if (value === undefined || value === "") throw usageError(`${option} takes a value.`, "vibe64_pass_command_option_value_missing");
    input[option.slice(2)] = value;
  }
  return checkedInput(operation, input);
}

/** Refuses a command line missing what its subcommand needs, or holding what it doesn't read. */
function checkedInput(name, input) {
  const { words } = input;
  const refuse = (message, code) => {
    throw usageError(message, code);
  };
  if (name === "status") {
    if (words.length > 1) refuse("pass status takes one pass at most, and no files.", "vibe64_pass_command_files_unread");
    // A pass goes to Genesis before its `--`, so one that starts with a dash would be Genesis's option
    // (`status -- --project-root=/`, security pass, 26 Dec 2026).
    if (words[0]?.startsWith("-")) refuse(`pass status takes a pass, such as security-pass, never ${words[0]}.`, "vibe64_pass_command_pass_invalid");
    return { ...input, pass: words[0] || "" };
  }
  if (["tick", "add", "leave-out"].includes(name)) {
    if (name !== "tick" && !words.length) {
      refuse(`Name the files to ${name === "add" ? "add" : "leave out"}: paths from the source's root.`, "vibe64_pass_command_files_required");
    }
    if (name === "leave-out" && !input.reason.trim()) refuse("Say why with --reason: the person reads it in the chat's Passes.", "vibe64_pass_command_reason_required");
    return { ...input, files: ledgerPaths(words) };
  }
  const summary = words.join(" ").trim();
  if (!summary) refuse("Say what was found and why, quoted: pass finding \"<what and why>\" --commit <sha>.", "vibe64_pass_command_summary_required");
  const commit = input.commit.trim();
  const reason = input.reason.trim();
  if (Boolean(commit) === Boolean(reason)) {
    refuse("A finding takes one of --commit <the commit that fixed it> or --reason \"<why it isn't fixed>\".", "vibe64_pass_command_finding_invalid");
  }
  return { ...input, summary, commit, reason };
}

const shown = (paths, count = paths.length) => paths.slice(0, SHOWN).join(", ") + (count > Math.min(paths.length, SHOWN) ? `, and ${count - Math.min(paths.length, SHOWN)} more` : "");

// What the AI tells the person of files it left out: only they settle them.
const WAITING_NOTE = "These wait for the person: the pass can't finish until they Leave out or Add each in the chat's Passes. Tell them.";

const scopeWords = (scope) => (scope?.kind === "since" ? `what changed since ${short(scope.since)}` : "every file");

/**
 * A finding's result as the AI and the person read it (Genesis 1.12.0: `{ n, summary, commit }` fixed, or
 * `{ n, summary, reason }` not fixed): "fixed in <commit>" or "not fixed: <reason>".
 * @param {{ commit?: string | null, reason?: string | null }} finding
 */
const findingResult = (finding) => (finding.commit ? `fixed in ${short(finding.commit)}` : `not fixed: ${finding.reason || ""}`);

/** Status's answer, a line each: the run's step, its counts, its unread and waiting files, and its findings. */
function statusText(answer) {
  if (!answer?.run) {
    const queued = (answer?.queue?.items || []).filter((item) => item.state === "queued").map((item) => item.pass);
    return `No pass is running in this session.${queued.length ? ` Queued: ${queued.join(", ")}.` : ""}`;
  }
  const { run, step, ledger = {}, findings = [] } = answer;
  const waiting = ledger.waiting || [];
  const lines = [
    `The ${run.title || run.pass} pass over ${scopeWords(run.scope)}${step ? `, Step ${step.n} of ${step.of}: ${step.name}` : ""}.`,
    `Ledger: ${plural(ledger.total ?? 0, "file")}, ticked ${ledger.ticked ?? 0}, unread ${ledger.unreadCount ?? 0}, left out ${(ledger.leftOut || []).length}` +
      `${waiting.length ? `, left out by the AI and waiting for the person ${waiting.length}` : ""}.`
  ];
  const unread = unreadLines(answer).map((line) => line.path);
  if (unread.length) lines.push(`Unread: ${shown(unread, ledger.unreadCount ?? unread.length)}`);
  if (waiting.length) {
    lines.push(`Waiting for the person: ${shown(waiting.map((entry) => (entry.reason ? `${entry.path} (${entry.reason})` : entry.path)))}`);
    lines.push(WAITING_NOTE);
  }
  for (const finding of findings) lines.push(`Finding ${finding.n}: ${finding.summary} (${findingResult(finding)})`);
  return lines.join("\n");
}

// A tick that left files some read reached unread names, for the first of them, the lines no read received (F20, 26
// Dec 2026: a file read in 63 ranges stayed "Not read whole yet" with no word of the 12 lines its reads had lost).
const UNRECEIVED_SHOWN = 10;
const UNRECEIVED_RUNS_SHOWN = 12;
const UNRECEIVED_NOTE = "A read counts only when the lines it shows are the file's own, all at one version of the file: read those lines " +
  "again (with cat -n or sed -n 'A,Bp' when the Read tool's lines were not the file's exact lines), then tick again.";

/** One file's lines no read received, as the tick says them: `path: lines 4000, 7000-7010 of 15,593`. */
function unreceivedText({ path: file, total, missing }) {
  const runs = missing.slice(0, UNRECEIVED_RUNS_SHOWN).map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`));
  const more = missing.length > UNRECEIVED_RUNS_SHOWN ? ` and ${missing.length - UNRECEIVED_RUNS_SHOWN} more runs` : "";
  return `${file}: ${missing.length === 1 && missing[0][0] === missing[0][1] ? "line" : "lines"} ${runs.join(", ")}${more} of ${total.toLocaleString("en")}`;
}

/** What an operation's answer says, a line each. */
function passCommandText(name, result) {
  if (name === "status") return statusText(result);
  const lines = [];
  const list = (label, paths, count) => {
    if (paths?.length) lines.push(`${label}: ${shown(paths, count)}`);
  };
  if (name === "tick") {
    lines.push(`The ${result.pass} pass: ticked ${result.ticked.length} of the ${plural(result.asked, "file")} asked about` +
      `${result.ticked.length ? `: ${shown(result.ticked)}` : "."}`);
    list("Not read whole yet", result.notRead);
    const partly = (result.unreceived || []).filter((file) => file.total && file.missing?.length);
    if (partly.length) {
      lines.push(`Lines Vibe64 saw no read of: ${partly.slice(0, UNRECEIVED_SHOWN).map(unreceivedText).join("; ")}` +
        `${partly.length > UNRECEIVED_SHOWN ? `; and ${partly.length - UNRECEIVED_SHOWN} more files` : ""}.`);
      lines.push(UNRECEIVED_NOTE);
    }
    list("Already ticked", result.already);
    if (Number.isInteger(result.unread)) lines.push(`Unread now: ${result.unread}.`);
    if (result.unlisted) lines.push(`${plural(result.unlisted, "more unread file")} status doesn't list yet: read them, then tick again.`);
    if (result.unmeasured.length) lines.push(`Vibe64 cannot measure what ${result.unmeasured.join(" and ")} reads: its reads tick nothing.`);
  }
  if (name === "add") {
    list("Added", result.added);
    list("Already on the ledger", result.already);
    list("Not a file of the source with lines to read", result.missing);
    if (!lines.length) lines.push("Nothing to add.");
  }
  if (name === "leave-out") {
    list("Left out", result.leftOut);
    list("Left out, waiting for the person", result.waiting);
    if (result.waiting?.length) lines.push(WAITING_NOTE);
    if (!lines.length) lines.push("Nothing left out.");
  }
  if (name === "finding") lines.push(`Finding ${result.finding?.n ?? ""} recorded: ${findingResult(result.finding || {})}`);
  return lines.join("\n");
}

const PASS_COMMAND_TIMEOUT_MS = 120000;

/** A wait as the person reads it: "2 minutes", "0.2 seconds". */
const waitWords = (ms) => (ms >= 60000 && ms % 60000 === 0 ? `${ms / 60000} minute${ms === 60000 ? "" : "s"}` : `${ms / 1000} seconds`);

/**
 * What the command says when the session does not answer in time: the work may still be going on, since a tick is done
 * in batches that are kept as each finishes.
 * @param {number} timeoutMs
 */
const passCommandTimeoutText = (timeoutMs) => `The pass command didn't answer in ${waitWords(timeoutMs)}; it may still be running. ` +
  "Run vibe64-helper pass status to see what was ticked, then tick again (name fewer files for a smaller batch).";

/**
 * The session's `vibe64-pass` command (`vibe64-helper pass`), over the session control socket and identity as the
 * coverage command uses them. A refusal of its input prints the usage and exits 2; any other refusal, Vibe64's own (a
 * 4xx answer or a vibe64_pass_* code) or Genesis's (PASS_*), prints its message and exits 2; any other failure exits 1.
 * @param {string} controlEnvironmentName
 * @param {string} controlFilePath
 * @param {{ timeoutMs?: number }} [options] how long it waits for the answer
 */
function passCommandSource(controlEnvironmentName, controlFilePath, { timeoutMs = PASS_COMMAND_TIMEOUT_MS } = {}) {
  return `#!/usr/bin/env -S node --
import { readFileSync } from "node:fs";
import http from "node:http";

${agentControlIdentitySource(controlFilePath)}
const args = process.argv.slice(2);
const usage = ${JSON.stringify(PASS_USAGE)};
if (!args.length || ["--help", "-h", "help"].includes(args[0])) {
  console.log(usage);
  process.exit(0);
}
const waitMs = ${timeoutMs};
const lateText = ${JSON.stringify(passCommandTimeoutText(timeoutMs))};
try {
  const control = sessionControlIdentity(JSON.parse(process.env[${JSON.stringify(controlEnvironmentName)}] || "null") || {});
  if (!control?.socketPath || !control.token || !control.sessionId || !control.generationId) {
    throw new Error("Session control is unavailable. Reconnect the assistant.");
  }
  const body = JSON.stringify({ args, token: control.token, sessionId: control.sessionId, generationId: control.generationId });
  const result = await new Promise((resolve, reject) => {
    const request = http.request({ socketPath: control.socketPath, method: "POST", path: "/agent-session-command/pass", timeout: waitMs,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { data += chunk; });
      response.on("error", reject);
      response.on("end", () => { try { resolve({ ...JSON.parse(data), httpStatus: response.statusCode }); } catch (error) { reject(error); } });
    });
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error(lateText)));
    request.end(body);
  });
  if (result.ok !== true) {
    const code = String(result.code || "");
    const usageError = code.startsWith("vibe64_pass_command_");
    console.error(usageError ? \`\${result.error}\\n\\n\${usage}\` : (result.error || "The pass command failed."));
    // A refusal, Vibe64's own (a 4xx answer, or a vibe64_pass_ code) as Genesis's (PASS_), exits 2; a failure exits 1.
    const refused = (result.httpStatus >= 400 && result.httpStatus < 500) || /^(?:vibe64_pass_|PASS_)/u.test(code);
    process.exit(refused ? 2 : 1);
  }
  console.log(result.text);
} catch (error) { console.error(error.message); process.exitCode = 1; }
`;
}

/**
 * The session command `vibe64-helper pass` reaches: each call goes to Genesis through `passRun` with the session's
 * context (the editor-private state folder is the adapter's: genesisPassRun.js).
 * @param {object} dependencies
 * @param {(sessionId: string, operation: (bound: object) => Promise<object>) => Promise<object>} dependencies.runInSessionProject
 * @param {(bound: object, sessionId: string) => Promise<{ readsOf: Function }>} dependencies.coverageFor the session's
 *   read coverage, asked only by tick
 * @param {(change: { sessionId: string, sourceRoot: string }) => unknown} dependencies.ledgerChanged told once per
 *   command that changed the pass's state, never waited on: the session's pass pages follow it live
 *   (passRunPage.js's refreshSoon)
 * @param {import("./types.js").GenesisPassRun} [dependencies.passRun] the door to Genesis's pass state; tests give
 *   their own
 */
function createAgentPassCommand({ runInSessionProject, coverageFor, ledgerChanged, passRun = createGenesisPassRun() }) {
  // The files seen ticked on each source's open run, its newest TICKED_RUNS sources' only: what a later sweep leaves out.
  const tickedRuns = new Map();
  const tickedOn = (sourceRoot) => (run) => {
    const key = JSON.stringify([run.runId || "", run.pass || "", run.startedAt || ""]);
    let entry = tickedRuns.get(sourceRoot);
    tickedRuns.delete(sourceRoot);
    if (entry?.key !== key) entry = { key, files: new Set() };
    tickedRuns.set(sourceRoot, entry);
    if (tickedRuns.size > TICKED_RUNS) tickedRuns.delete(tickedRuns.keys().next().value);
    return entry.files;
  };
  /** @param {string} sessionId @param {{ args?: string[] }} input */
  return function managePass(sessionId, input = {}) {
    return runInSessionProject(sessionId, async (bound) => {
      refuseUnreadFields(input, PASS_FIELDS);
      const args = Array.isArray(input.args) ? input.args.map((arg) => String(arg ?? "")) : [];
      const query = readPassCommandInput(args);
      const name = query.operation;
      const context = { runtime: { store: bound.store }, session: { sessionId }, sourceRoot: bound.sourceRoot };
      const door = { passRun, context };
      let result;
      let changed = true;
      if (name === "status") {
        result = await passRun.status(context, query.pass ? { pass: query.pass } : {});
        changed = false;
      } else if (name === "tick") {
        result = await tickReadFiles({
          ...door, coverage: () => coverageFor(bound, sessionId), tickedOn: tickedOn(bound.sourceRoot)
        }, query.files);
        changed = result.ticked.length > 0;
      } else if (name === "add") {
        result = await addSourceFiles(door, query.files);
        changed = (result.added || []).length > 0;
      } else if (name === "leave-out") {
        result = await passRun.leaveOut(context, { files: query.files, reason: query.reason.trim(), by: BY_VIBE64 });
      } else {
        const recorded = query.commit ? { commit: query.commit } : { reason: query.reason };
        result = await passRun.finding(context, { summary: query.summary, ...recorded });
      }
      if (changed) void ledgerChanged({ sessionId, sourceRoot: bound.sourceRoot });
      return { ok: true, pass: result, text: passCommandText(name, result) };
    });
  };
}

export {
  PASS_USAGE, WAITING_NOTE, createAgentPassCommand, ledgerPaths, passCommandSource, passCommandText, readPassCommandInput
};
