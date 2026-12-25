// `vibe64-helper pass`: the session's AI's one way to a pass's ledger (passLedger.js). `tick` asks
// read coverage about the unticked files it names (or every unread line, for a sweep) and appends one line for each the
// session's agents received whole (passLedgerReads.js); `status` reads the ledger alone; `add` and `leave-out` append
// one listing line a file, and a file the AI leaves out waits for the person's own Leave out or Add on the pass's page
// (passLedgerPerson.js) before its pass can complete; `start` makes the ledger as the pass begins (passLedgerStart.js),
// leaving out by its declared rules what no one reads line by line, which needs no one. Nothing here checks the
// whole plan again: plan commands that did took 80 s and more on a project's 365-item plan (23 Dec 2026), so a tick asks
// only about its own files and counts come from the ledger.
// The command line is parsed on the server, so every refusal names what the command takes.
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { agentControlIdentitySource } from "@local/vibe64-execution/server";
import { refuseUnreadFields } from "@local/vibe64-core/server/commandInput";
import { passLedgerDirectory } from "./assistantWorkPlan.js";
import { planError } from "./assistantWorkPlanFiles.js";
import { usageError } from "./commandUsageError.js";
import { addPassLedgerLines, appendPassTicks, currentPass, leavePassLedgerFilesOut, readPassLedger } from "./passLedger.js";
import { leaveOutDeletedFiles } from "./passLedgerDone.js";
import { ledgerLineRanges, passLedgerReads } from "./passLedgerReads.js";
import { startPassLedger } from "./passLedgerStart.js";
import { plural } from "./readCoverage/agentCoverageCommand.js";

// Files a coverage query asks about at once: a project's Data pass ticked its 5,726 files by hand 300 a call (23 Dec 2026).
const TICK_BATCH = 300;
const UNREAD_SHOWN = 50;
const OPERATIONS = Object.freeze(["start", "tick", "status", "add", "leave-out"]);
// Who a change through this command is recorded as: always the AI, whose command line it is. `--person` says the AI acted
// at the person's word, which the AI alone states, so it never records the change as the person's own (24 Dec 2026,
// security pass: `pass leave-out --person` wrote "(the person)" for any file the AI chose, on the page the person reads),
// and a file it leaves out, either way, waits for the person (passLedger.js leftOutSettledBy): every line it writes
// ends with one of these, never with the person's own mark.
const BY_THE_AI = "the AI";
const AT_THE_PERSONS_WORD = "the AI, at the person's word";
// The options an operation reads besides --pass, each with a value.
const VALUE_OPTIONS = Object.freeze({ start: ["--request"], "leave-out": ["--reason"] });
const PASS_FIELDS = Object.freeze({ operation: "pass", fields: ["args"], required: ["args"] });
// What each operation appended to the ledger (a tick's `leftOut` names files it was asked about, not lines it wrote).
const APPENDED = Object.freeze({
  tick: (result) => [...result.ticked, ...result.deleted], status: (result) => result.deleted || [], add: (result) => result.added, "leave-out": (result) => result.leftOut
});

const PASS_USAGE = [
  "Usage: vibe64-helper pass start --pass <id> --request <the pass's request, word for word> [--every-file]",
  "       vibe64-helper pass tick [--pass <id>] [<file>...]",
  "       vibe64-helper pass status [--pass <id>]",
  "       vibe64-helper pass add [--pass <id>] [--person] <file>...",
  "       vibe64-helper pass leave-out [--pass <id>] [--person] --reason <why> <file>...",
  "A pass's files are in a ledger only this command reaches, one line a file; the plan holds only the work. start, before",
  "anything else, lists every file of the source (for a pass done before, only what changed since its done commit, with",
  "the changed lines; --every-file, when the person chose to read every file again, lists every file all the same) and",
  "leaves out, with each reason, what no one reads line by line: tell the person at once what it",
  "printed, and never wait for an answer. tick checks the named unticked files (none named: every unread one) against",
  "the reads Vibe64 saw: a file any agent of this session received whole since the pass started, at one line count, is",
  "ticked, and a tick is never undone. Your word never ticks a file: read it first. A listed file no longer in the source",
  "(deleted since it was listed) is left out as deleted by tick, status and the plan's complete, never unread.",
  "status prints the counts and up to 50 unread files, from the ledger. add puts files of the source on the ledger,",
  "unread: ones not listed yet, or ones left out; leave-out takes listed unread files off with the reason. Both are",
  "recorded as yours; --person records that you did it at the person's word. A file you leave out, --person or not,",
  "waits for the person, and the pass can't complete until they Leave it out or Add it in the chat's Passes: tell them.",
  "What start leaves out by its rules needs no one. Paths are from the source's root. --pass names the pass; by default",
  "it is the one started last."
].join("\n");

/** A ledger's counts, `total` every listed file; `waiting` the files the AI left out that wait for the person. */
const countsOf = ({ read, unread, leftOut, waiting }) => ({ read, unread, leftOut, waiting, total: read + unread + leftOut + waiting });

/** A path from the source's root as the ledger lists it; one outside the source is refused. */
function ledgerPath(file) {
  const name = path.posix.normalize(String(file || ""));
  if (!name || name === "." || path.posix.isAbsolute(name) || name === ".." || name.startsWith("../")) {
    throw usageError(`${file} is not a path inside the source: give paths from the source's root.`, "vibe64_pass_command_path_invalid");
  }
  return name;
}

const ledgerPaths = (files) => [...new Set((files || []).map(ledgerPath))];

/**
 * The pass's ledger: the named pass's, or the one started last, in the editor's private state (passLedgerDirectory).
 * With the session's source, its unread lines (of `files`, or every one) whose file the session deleted are left out
 * first (passLedgerDone.js leaveOutDeletedFiles), so a deleted file is never unread; `deleted` names them.
 * @param {object} context
 * @param {string} [pass]
 * @param {{ sourceRoot?: string, files?: string[] | null }} [source]
 */
async function openLedger(context, pass, { sourceRoot, files } = {}) {
  const folder = passLedgerDirectory(context);
  const id = pass || await currentPass(folder);
  if (!id) throw planError("This session has no pass ledger: a pass's start makes one.", "vibe64_pass_ledger_none");
  let ledger = await readPassLedger(folder, id);
  if (!ledger) throw planError(`The ${id} pass has no ledger in this session.`, "vibe64_pass_ledger_missing", { pass: id });
  const deleted = await leaveOutDeletedFiles(folder, id, ledger, sourceRoot, files || undefined);
  if (deleted.length) ledger = await readPassLedger(folder, id);
  return { folder, pass: id, ledger, deleted };
}

/**
 * Ticks a pass's files its agents received whole since it started: with files, only those listed and unticked; without,
 * every unread line. Read coverage is asked once per batch of 300, about those files only, and each newly read file gets
 * one appended tick line with its read's time, agent and transcript; a ranged line is read once its ranges are. A file
 * the session deleted is left out as deleted, never asked about (openLedger).
 * @param {object} context the plan's context (passLedgerDirectory)
 * @param {{ readsOf: Function }} coverage the session's read coverage
 * @param {{ pass?: string, files?: string[], sourceRoot?: string }} [options]
 */
async function tickPass(context, coverage, { pass, files, sourceRoot } = {}) {
  const named = files?.length ? ledgerPaths(files) : null;
  const { folder, pass: id, ledger, deleted } = await openLedger(context, pass, { sourceRoot, files: named });
  const sorted = { asked: [], alreadyRead: [], leftOut: [], notListed: [] };
  for (const file of (named || ledger.unreadPaths).filter((name) => !deleted.includes(name))) {
    const entry = ledger.files.get(file);
    const kind = !entry ? "notListed" : entry.state === "left-out" ? "leftOut" : entry.tick ? "alreadyRead" : "asked";
    sorted[kind].push(file);
  }
  const ticked = [];
  const unread = [];
  const unmeasured = new Set();
  for (let index = 0; index < sorted.asked.length; index += TICK_BATCH) {
    const batch = sorted.asked.slice(index, index + TICK_BATCH);
    const found = await passLedgerReads(coverage, {
      start: ledger.record.start,
      files: batch.map((file) => ({ path: file, ranges: ledgerLineRanges(ledger.files.get(file).info) }))
    });
    for (const engine of found.unmeasured) unmeasured.add(engine);
    const ticks = [];
    for (const file of batch) {
      const read = found.files.get(file);
      if (read) ticks.push({ path: file, at: read.at, agent: read.agent, transcript: read.transcript });
      else unread.push(file);
    }
    if (ticks.length) ticked.push(...(await appendPassTicks(folder, id, ticks)).map((tick) => tick.path));
  }
  const now = await readPassLedger(folder, id);
  return {
    pass: id,
    asked: sorted.asked.length,
    ticked,
    stillUnread: { count: unread.length, paths: unread.slice(0, UNREAD_SHOWN) },
    alreadyRead: sorted.alreadyRead,
    deleted,
    leftOut: sorted.leftOut,
    notListed: sorted.notListed,
    unmeasured: [...unmeasured],
    counts: countsOf(now)
  };
}

/**
 * A pass's counts and up to 50 of its unread files and of those it left out that wait for the person, from its ledger
 * and no read coverage query: a file the session deleted is left out as deleted first (openLedger), one lstat an
 * unread line.
 * @param {object} context
 * @param {{ pass?: string, sourceRoot?: string }} [options]
 */
async function passStatus(context, { pass, sourceRoot } = {}) {
  const { pass: id, ledger, deleted } = await openLedger(context, pass, { sourceRoot });
  const { request, run, start } = ledger.record;
  return {
    pass: id,
    request,
    run,
    start,
    counts: countsOf(ledger),
    unread: ledger.unreadPaths.slice(0, UNREAD_SHOWN),
    waiting: ledger.waitingPaths.slice(0, UNREAD_SHOWN),
    ...(deleted.length ? { deleted } : {})
  };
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
 * Adds files of the source to a running pass, each as one more unread line: files not listed yet, and files listed left
 * out that the person wants read after all, each a regular file with something to read reached through no link; the
 * others are named back. Nothing waits for the person: they ask, and the next tick or sweep reads it.
 * @param {object} context
 * @param {{ pass?: string, files: string[], by: string, sourceRoot: string }} options by: who it is recorded as
 */
async function addToPass(context, { pass, files, by, sourceRoot }) {
  const named = ledgerPaths(files);
  if (!named.length) throw usageError("Name the files to add: paths from the source's root.", "vibe64_pass_command_files_required");
  const { folder, pass: id, ledger } = await openLedger(context, pass);
  const realRoot = await realpath(sourceRoot);
  const missing = [];
  const candidates = [];
  for (const file of named.filter((name) => (ledger.files.get(name)?.state ?? "left-out") === "left-out")) {
    (await readableSourceFile(realRoot, file) ? candidates : missing).push(file);
  }
  const lines = candidates.map((file) => ({ path: file, state: "unread", info: `added by ${by}` }));
  const added = lines.length ? (await addPassLedgerLines(folder, id, lines)).map((line) => line.path) : [];
  const listed = named.filter((file) => !missing.includes(file) && !added.includes(file));
  return { pass: id, added, listed, missing, counts: countsOf(await readPassLedger(folder, id)) };
}

/**
 * Leaves listed unread files out of a running pass, each as one more line, left-out, its info "reason (by)", which
 * waits for the person's own decision on the pass's page. A file already read, already left out or not listed is named
 * back.
 * @param {object} context
 * @param {{ pass?: string, files: string[], reason: string, by: string }} options
 */
async function leaveOutOfPass(context, { pass, files, reason, by }) {
  const why = String(reason || "").trim();
  if (!why) throw usageError("Say why with --reason: the person reads it on the pass's page.", "vibe64_pass_command_reason_required");
  const named = ledgerPaths(files);
  if (!named.length) throw usageError("Name the files to leave out: paths from the source's root.", "vibe64_pass_command_files_required");
  const { folder, pass: id, ledger } = await openLedger(context, pass);
  const leftOut = await leavePassLedgerFilesOut(folder, id, named, `${why} (${by})`);
  const others = named.filter((file) => !leftOut.includes(file)).map((file) => [file, ledger.files.get(file)]);
  return {
    pass: id,
    leftOut,
    read: others.filter(([, entry]) => entry?.state === "unread" && entry.tick).map(([file]) => file),
    alreadyLeftOut: others.filter(([, entry]) => entry?.state === "left-out").map(([file]) => file),
    notListed: others.filter(([, entry]) => !entry).map(([file]) => file),
    counts: countsOf(await readPassLedger(folder, id))
  };
}

/**
 * The command line as `{ operation, pass, request, files, reason, person }`.
 * @param {string[]} args
 */
function readPassCommandInput(args) {
  const [operation = "", ...rest] = args;
  if (!OPERATIONS.includes(operation)) {
    throw usageError(`${operation || "Nothing"} is not a pass operation: use ${OPERATIONS.join(", ")}.`, "vibe64_pass_command_operation_invalid");
  }
  const input = { operation, pass: "", request: "", files: [], reason: "", person: false, everyFile: false };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--") {
      input.files.push(...rest.slice(index + 1));
      break;
    }
    if (arg === "--person" && ["add", "leave-out"].includes(operation)) {
      input.person = true;
      continue;
    }
    if (arg === "--every-file" && operation === "start") {
      input.everyFile = true;
      continue;
    }
    const option = ["--pass", ...(VALUE_OPTIONS[operation] || [])].find((name) => arg === name || arg.startsWith(`${name}=`));
    if (!option && arg.startsWith("-")) throw usageError(`pass ${operation} does not read ${arg.split("=")[0]}.`, "vibe64_pass_command_option_unknown");
    if (!option) {
      input.files.push(arg);
      continue;
    }
    const value = arg === option ? rest[++index] : arg.slice(option.length + 1);
    if (value === undefined || value === "") throw usageError(`${option} takes a value.`, "vibe64_pass_command_option_value_missing");
    input[option.slice(2)] = value;
  }
  if (["start", "status"].includes(operation) && input.files.length) {
    throw usageError(`pass ${operation} takes no files.`, "vibe64_pass_command_files_unread");
  }
  if (operation === "start" && !input.pass) {
    throw usageError("Name the pass to start with --pass, such as review.", "vibe64_pass_command_pass_required");
  }
  if (operation === "start" && !input.request.trim()) {
    throw usageError("Give the pass's request, word for word, with --request.", "vibe64_pass_command_request_required");
  }
  if (operation === "leave-out" && !input.reason.trim()) {
    throw usageError("Say why with --reason: the person reads it on the pass's page.", "vibe64_pass_command_reason_required");
  }
  if (["add", "leave-out"].includes(operation) && !input.files.length) {
    throw usageError(`Name the files to ${operation === "add" ? "add" : "leave out"}: paths from the source's root.`, "vibe64_pass_command_files_required");
  }
  return input;
}

const shown = (paths, count = paths.length) => paths.join(", ") + (count > paths.length ? `, and ${count - paths.length} more` : "");

/** The counts line every answer starts with. */
function countsLine(pass, counts) {
  const leftOut = counts.leftOut ? `, left out ${counts.leftOut}` : "";
  const waiting = counts.waiting ? `, left out by the AI and waiting for the person ${counts.waiting}` : "";
  return `The ${pass} pass: read ${counts.read} of ${counts.read + counts.unread}, unread ${counts.unread}${leftOut}${waiting}.`;
}

// What the AI tells the person of files it left out: only they settle them.
const WAITING_NOTE = "These wait for the person: the pass can't complete until they Leave out or Add each in the chat's Passes. Tell them.";

/** What an operation's answer says, a line each. */
function passCommandText(operation, result) {
  const lines = [countsLine(result.pass, result.counts)];
  const list = (label, paths, count) => {
    if (paths.length) lines.push(`${label}: ${shown(paths, count)}`);
  };
  if (operation === "start") lines.push(result.text);
  if (operation === "status") {
    list("Unread", result.unread, result.counts.unread);
    list("Waiting for the person", result.waiting, result.counts.waiting);
    if (result.waiting.length) lines.push(WAITING_NOTE);
  }
  if (["status", "tick"].includes(operation)) list("Deleted from the source, so left out", result.deleted || []);
  if (operation === "tick") {
    lines.push(`Ticked ${result.ticked.length} of the ${plural(result.asked, "file")} asked about${result.ticked.length ? `: ${shown(result.ticked.slice(0, UNREAD_SHOWN), result.ticked.length)}` : "."}`);
    list("Not read whole yet", result.stillUnread.paths, result.stillUnread.count);
    list("Already read", result.alreadyRead);
    list("Left out", result.leftOut);
    list("Not on the ledger (pass add puts a file on it)", result.notListed);
    if (result.unmeasured.length) lines.push(`Vibe64 cannot measure what ${result.unmeasured.join(" and ")} reads: its reads tick nothing.`);
  }
  if (operation === "add") {
    list("Added", result.added);
    list("Already on the ledger", result.listed);
    list("Not a file of the source with lines to read", result.missing);
  }
  if (operation === "leave-out") {
    list("Left out, waiting for the person", result.leftOut);
    if (result.leftOut.length) lines.push(WAITING_NOTE);
    list("Already read, so it stays read", result.read);
    list("Already left out", result.alreadyLeftOut);
    list("Not on the ledger", result.notListed);
  }
  return lines.join("\n");
}

const PASS_COMMAND_TIMEOUT_MS = 120000;

/**
 * What the command says when the session does not answer in time: the work may still be going on, since a tick of every
 * unread file is done in batches that are kept as each finishes.
 * @param {number} timeoutMs
 */
function passCommandTimeoutText(timeoutMs) {
  const waited = timeoutMs >= 60000 && timeoutMs % 60000 === 0
    ? `${timeoutMs / 60000} minute${timeoutMs === 60000 ? "" : "s"}`
    : `${timeoutMs / 1000} seconds`;
  return `The pass command didn't answer in ${waited}; it may still be running. Run vibe64-helper pass status to see what was ticked, then tick again (name fewer files for a smaller batch).`;
}

/**
 * The session's `vibe64-pass` command (`vibe64-helper pass`), over the session control socket and identity as the
 * coverage command uses them.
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
try {
  const control = sessionControlIdentity(JSON.parse(process.env[${JSON.stringify(controlEnvironmentName)}] || "null") || {});
  if (!control?.socketPath || !control.token || !control.sessionId || !control.generationId) {
    throw new Error("Session control is unavailable. Reconnect the assistant.");
  }
  const body = JSON.stringify({ args, token: control.token, sessionId: control.sessionId, generationId: control.generationId });
  const result = await new Promise((resolve, reject) => {
    const request = http.request({ socketPath: control.socketPath, method: "POST", path: "/agent-session-command/pass", timeout: ${timeoutMs},
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { data += chunk; });
      response.on("error", reject);
      response.on("end", () => { try { resolve(JSON.parse(data)); } catch (error) { reject(error); } });
    });
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error(${JSON.stringify(passCommandTimeoutText(timeoutMs))})));
    request.end(body);
  });
  if (result.ok !== true) {
    const usageError = String(result.code || "").startsWith("vibe64_pass_command_");
    console.error(usageError ? \`\${result.error}\\n\\n\${usage}\` : (result.error || "The pass command failed."));
    process.exit(usageError ? 2 : 1);
  }
  console.log(result.text);
} catch (error) { console.error(error.message); process.exitCode = 1; }
`;
}

/**
 * The session command `vibe64-helper pass` reaches.
 * @param {object} dependencies
 * @param {(sessionId: string, operation: (bound: object) => Promise<object>) => Promise<object>} dependencies.runInSessionProject
 * @param {(bound: object, sessionId: string) => Promise<{ readsOf: Function }>} dependencies.coverageFor the session's
 *   read coverage, asked only by tick
 * @param {(change: { sessionId: string, sourceRoot: string }) => unknown} dependencies.ledgerChanged told once per
 *   command that appended to a ledger (a start, or a tick, add or leave-out that changed something), never waited on:
 *   the session's pass pages follow the ledger live (passRunPage.js's refreshSoon)
 * @param {typeof startPassLedger} [dependencies.startLedger] a pass's first run (passLedgerStart.js), which asks Git
 *   and Genesis about the session's source
 */
function createAgentPassCommand({ runInSessionProject, coverageFor, ledgerChanged, startLedger = startPassLedger }) {
  /** @param {string} sessionId @param {{ args?: string[] }} input */
  return function managePass(sessionId, input = {}) {
    return runInSessionProject(sessionId, async (bound) => {
      refuseUnreadFields(input, PASS_FIELDS);
      const args = Array.isArray(input.args) ? input.args.map((arg) => String(arg ?? "")) : [];
      const query = readPassCommandInput(args);
      const context = { runtime: { store: bound.store }, session: { sessionId } };
      const by = query.person ? AT_THE_PERSONS_WORD : BY_THE_AI;
      const options = { pass: query.pass, files: query.files, sourceRoot: bound.sourceRoot };
      if (query.operation === "start") {
        // The source and the Genesis listings a first run reads are the session's, as its record names them.
        const session = { ...bound.descriptor, ...await bound.store.readSession(sessionId), id: sessionId, sessionId };
        // --every-file (Passes' Read every file again, the owner's choice of 24 Dec 2026) counts from no commit, so even a
        // pass done before lists every file.
        const startOptions = { pass: query.pass, request: query.request, ...(query.everyFile ? { since: null } : {}) };
        const started = await startLedger({ ...context, session }, startOptions);
        const result = { ...started, counts: countsOf(await readPassLedger(passLedgerDirectory(context), query.pass)) };
        void ledgerChanged({ sessionId, sourceRoot: bound.sourceRoot });
        return { ok: true, pass: result, text: passCommandText("start", result) };
      }
      const result = query.operation === "tick" ? await tickPass(context, await coverageFor(bound, sessionId), options)
        : query.operation === "status" ? await passStatus(context, options)
          : query.operation === "add" ? await addToPass(context, { ...options, by, sourceRoot: bound.sourceRoot })
            : await leaveOutOfPass(context, { ...options, reason: query.reason, by });
      if (APPENDED[query.operation](result).length) void ledgerChanged({ sessionId, sourceRoot: bound.sourceRoot });
      return { ok: true, pass: result, text: passCommandText(query.operation, result) };
    });
  };
}

export {
  PASS_USAGE, addToPass, countsOf, createAgentPassCommand, leaveOutOfPass, ledgerPaths, passCommandSource, passCommandText, passStatus,
  readPassCommandInput, tickPass
};
