#!/usr/bin/env node
// A stand-in for Genesis's `genesis pass` CLI (genesis-compiler 1.11.0's, which genesisPassRunReal.unit.test.js runs
// for real), for tests that drive passes through Vibe64's pass adapter without the real Genesis. Run it as
// `node genesisPassStandIn.mjs pass <sub> ... [--state-dir <dir>] [--json] [-- <file>...]` in a Git checkout. It keeps a run's state as
// Genesis does (`<state-dir>/<pass>/run/` with run.json, ledger.tsv, ticks.tsv, findings.jsonl and steps.jsonl, a
// finished or abandoned run moved whole to `done/<runId>/`, the queue in `<state-dir>/queue.json`) and answers in
// Genesis's shapes. Exit 0 prints the answer, exit 2 a refusal `{ ...details, ok: false, code, message }` on stdout, exit
// 1 a usage error or failure on stderr. Messages name `$GENESIS_PASS_COMMAND` (default `genesis pass`).
// STAND-IN ONLY: the inventory is `git ls-files` (or `git diff` for since), left out by rule only for lockfiles,
// `genesis/` and dependency or build folders (no binary, generated or Stack-declared detection, and no fallback to the
// whole app for a large change); the tree hash is `git:` and Git's tree of HEAD, where Genesis hashes the code as it is;
// `fix check` takes only a host's results; `genesis break status`, `pass review` and `pass verify` are not modelled;
// the record is written as Genesis writes it (`genesis/passes.json` for the first passes, `genesis/passes-added.json`
// for the others, `{ "<pass>": { "lastRun": ... } }`), and a pass's since-last commit is its record's `commit`, else
// the last commit that changed its entry. The answer is JSON with or without --json.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { GENESIS_PASSES, GENESIS_UI_MASTERCLASS_PASS } from "./genesisPasses.js";

const RUN_SCHEMA = "genesis.pass.v1";
const QUEUE_SCHEMA = "genesis.pass-queue.v1";
const RECORD_FILE = "genesis/passes.json";
const ADDED_RECORD_FILE = "genesis/passes-added.json";
const FIRST_PASSES = new Set(["deslop", "ui-pass", "identity-pass", "quality-pass", "data-pass", "security-pass", "ux-pass", "speed-pass"]);
// Each step by its marker, with the name Genesis's status gives it.
const STEPS = [["started", "Start"], ["read", "Read every file"], ["fixed", "Fix each finding"], ["reviewed", "Review and Deslop"],
  ["verified", "Verification"], ["finished", "Finish"]].map(([step, name]) => ({ step, name }));
// genesis-compiler 1.11.0's Master order (its MASTER_PASS.order), which the queue keeps.
const MASTER_ORDER = ["review", "test-pass", "security-pass", "data-pass", "speed-pass", "quality-pass", "ux-pass", "identity-pass",
  "ui-masterclass-pass", "ui-pass", "deslop"];
const PASSES = new Map([...GENESIS_PASSES, GENESIS_UI_MASTERCLASS_PASS].map((pass) => [pass.id, pass]));
const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "Cargo.lock",
  "Gemfile.lock", "poetry.lock", "composer.lock", "go.sum"]);
const OUTPUT_FOLDERS = new Set(["node_modules", "vendor", "dist", "build", "coverage"]);
const BOOLEAN_FLAGS = new Set(["whole", "since-last", "json", "checkpoint", "no-next"]);
const LIST_FLAGS = new Set(["test", "file"]);
const COMMAND = process.env.GENESIS_PASS_COMMAND?.trim() || "genesis pass";

class Refusal extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    Object.assign(this, { code, extra });
  }
}
class UsageError extends Error {}

const usage = (message) => new UsageError(`${COMMAND}: ${message}`);
const now = () => new Date().toISOString();
const stamp = () => now().replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z");
const git = (...args) => execFileSync("git", ["-c", "core.quotePath=false", ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitOrEmpty = (...args) => {
  try {
    return git(...args);
  } catch {
    return "";
  }
};
const head = () => git("rev-parse", "HEAD");
const treeNow = () => `git:${git("rev-parse", "HEAD^{tree}")}`;
const cleanTree = () => !git("status", "--porcelain", "--untracked-files=no");
const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
const append = (file, line) => appendFileSync(file, `${line}\n`);
const readJson = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";
function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.${process.pid}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${file}.${process.pid}.tmp`, file);
}

/**
 * `pass <sub> ...` into positionals and flags: options anywhere (`--flag value` or `--flag=value`, booleans bare,
 * --test/--file repeatable), and every word after `--` a positional (the adapter puts file lists there, last). A value
 * that starts with a dash after a separate option is refused as ambiguous, as Genesis's parser refuses it.
 */
function parse(argv) {
  const positionals = [];
  const flags = { test: [], file: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index];
    if (word === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!word.startsWith("-") || word === "-") {
      positionals.push(word);
      continue;
    }
    if (!word.startsWith("--")) throw usage(`Unknown option '${word}'; a positional that starts with a dash goes after '--'.`);
    const [name, inline] = word.slice(2).split(/=(.*)/su);
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true;
      continue;
    }
    let value = inline;
    if (value === undefined) {
      value = argv[++index];
      if (value === undefined) throw usage(`--${name} needs a value.`);
      if (value.length > 1 && value.startsWith("-")) throw usage(`Option '--${name}' argument is ambiguous; use '--${name}=${value}'.`);
    }
    if (LIST_FLAGS.has(name)) flags[name].push(value);
    else flags[name] = value;
  }
  return { positionals, flags };
}

const required = (flags, name) => {
  if (flags[name] === undefined) throw usage(`--${name} is required.`);
  return flags[name];
};

function passById(id) {
  if (!PASSES.has(id)) throw new Refusal("PASS_UNKNOWN", `${JSON.stringify(id)} is not a pass; use one of ${[...PASSES.keys()].join(", ")}.`);
  return PASSES.get(id);
}

/** Who a command acts for: `agent` by default, `person`, or `host:<name>`. */
function checkedBy(by = "agent", allowed = ["agent", "person"]) {
  if (allowed.includes(by) || /^host:[\w.-]+$/u.test(by)) return by;
  throw new Refusal("PASS_BY_INVALID", `--by is ${allowed.join(", ")} or host:<name>, not ${JSON.stringify(by)}.`);
}

/** A commit in HEAD's history by its full id. */
function historyCommit(value, option) {
  const commit = /^[0-9a-f]{4,64}$|^HEAD$/u.test(String(value)) ? gitOrEmpty("rev-parse", "--verify", "--quiet", `${value}^{commit}`) : "";
  if (!commit || gitOrEmpty("merge-base", commit, "HEAD") !== commit) {
    throw new Refusal("PASS_COMMIT_INVALID", `${option} ${JSON.stringify(value)} is not a commit in HEAD's history.`);
  }
  return commit;
}

// --- state -----------------------------------------------------------------------------------------------------------

function createState(root) {
  const runDir = (pass) => path.join(root, pass, "run");
  const queueFile = path.join(root, "queue.json");

  /** The pass's open run, read whole, or null. */
  function load(pass) {
    const dir = runDir(pass);
    const run = readJson(path.join(dir, "run.json"));
    if (!run) return null;
    const ledger = new Map();
    for (const line of lines(path.join(dir, "ledger.tsv"))) {
      const [file, state, info = ""] = line.split("\t");
      ledger.set(file, { state, info });
    }
    const ticks = new Map();
    for (const line of lines(path.join(dir, "ticks.tsv"))) {
      const [file, at, by, blob] = line.split("\t");
      if (!ticks.has(file)) ticks.set(file, { at, by, blob });
    }
    const findings = new Map(lines(path.join(dir, "findings.jsonl")).map((line) => JSON.parse(line)).map((finding) => [finding.n, finding]));
    const steps = lines(path.join(dir, "steps.jsonl")).map((line) => JSON.parse(line));
    return { dir, run, ledger, ticks, findings: [...findings.values()], steps };
  }

  const openRuns = () => (existsSync(root) ? readdirSync(root) : []).map(load).filter(Boolean)
    .sort((one, other) => (one.run.startedAt < other.run.startedAt ? 1 : -1));
  const readQueue = () => readJson(queueFile);

  /** The run a command acts on: --pass's, else the queue's running item's, else the latest started. */
  function current(pass = null) {
    let state;
    if (pass) {
      passById(pass);
      state = load(pass);
    } else {
      const running = readQueue()?.items.find((item) => item.state === "running");
      state = (running && load(running.pass)) || openRuns()[0];
    }
    if (!state) {
      throw new Refusal("PASS_NO_RUN", `${pass ? `The ${pass} pass has` : "There is"} no open run; start one with \`${COMMAND} start <pass> --whole\`.`);
    }
    return state;
  }

  return { root, runDir, queueFile, load, openRuns, readQueue, current };
}

/**
 * Which steps hold now, each checked against the state as it is: read while every path is ticked or left out and none
 * waits, fixed while no finding is open, reviewed while it went through HEAD, verified while it passed on HEAD and
 * its tree (a checkpoint, while HEAD is where it was taken); each needs the one before it.
 */
function derive(state, headSha = head()) {
  const entries = [...state.ledger];
  const waiting = entries.filter(([, entry]) => entry.state === "waiting").map(([file, entry]) => ({ path: file, reason: entry.info }));
  const leftOut = entries.filter(([, entry]) => entry.state === "left-out").map(([file, entry]) => ({ path: file, reason: entry.info }));
  const unread = entries.filter(([file, entry]) => entry.state === "unread" && !state.ticks.has(file)).map(([file]) => file);
  const ticked = entries.filter(([file, entry]) => entry.state === "unread" && state.ticks.has(file)).length;
  const last = (name) => state.steps.findLast((marker) => marker.step === name);
  const verified = last("verified")?.evidence;
  const checks = {
    started: () => Boolean(last("started")),
    read: () => Boolean(last("read")) && waiting.length === 0 && unread.length === 0,
    fixed: () => Boolean(last("fixed")) && !state.findings.some((finding) => finding.state === "open"),
    reviewed: () => last("reviewed")?.evidence.through === headSha,
    verified: () => verified?.head === headSha && (verified.checkpoint === true || (verified.exit === 0 && verified.tree === treeNow())),
    finished: () => Boolean(last("finished"))
  };
  const holds = {};
  let before = true;
  for (const { step } of STEPS) {
    holds[step] = before && checks[step]();
    before = holds[step];
  }
  const index = STEPS.findIndex(({ step }) => !holds[step]);
  return {
    holds,
    current: index === -1 ? null : { n: index + 1, of: STEPS.length, name: STEPS[index].name },
    missing: STEPS.slice(0, -1).filter(({ step }) => !holds[step]).map(({ step }) => step),
    waiting, leftOut, unread, ticked
  };
}

// --- records ---------------------------------------------------------------------------------------------------------

const recordFile = (pass) => (FIRST_PASSES.has(pass) ? RECORD_FILE : ADDED_RECORD_FILE);
const readRecordsAt = (file, at = null) => {
  const text = at ? gitOrEmpty("show", `${at}:${file}`) : existsSync(file) ? readFileSync(file, "utf8") : "";
  return text ? JSON.parse(text) : {};
};
/** The commit a pass's run since its last record counts from: its record's `commit`, else the last that changed its entry. */
function recordCommit(pass) {
  const file = recordFile(pass);
  const entry = readRecordsAt(file)[pass];
  if (!entry) return null;
  if (entry.commit) return entry.commit;
  const same = (one, other) => JSON.stringify(one ?? null) === JSON.stringify(other ?? null);
  for (const commit of gitOrEmpty("log", "--format=%H", "--", file).split("\n").filter(Boolean)) {
    if (!same(readRecordsAt(file, commit)[pass], readRecordsAt(file, `${commit}^`)[pass])) return commit;
  }
  return null;
}
/** Records `entries` as Genesis does and commits the record files alone; answers the commit. */
function writeRecords(entries, message) {
  const files = new Set();
  for (const [pass, entry] of entries) {
    const file = recordFile(pass);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ ...readRecordsAt(file), [pass]: entry }, null, 2)}\n`);
    files.add(file);
  }
  let identity = [];
  if (!gitOrEmpty("config", "user.email")) identity = ["-c", "user.name=Genesis", "-c", "user.email=genesis@example.invalid"];
  git("add", "--", ...files);
  git(...identity, "commit", "-q", "-m", message, "--only", "--", ...files);
  return head();
}

// --- commands --------------------------------------------------------------------------------------------------------

function ruleReason(file) {
  if (file.startsWith("genesis/")) return "genesis";
  if (LOCKFILES.has(path.posix.basename(file))) return "lockfile";
  if (file.split("/").slice(0, -1).some((folder) => OUTPUT_FOLDERS.has(folder))) return "dependency";
  return null;
}

/** Each changed file's added line ranges since `base` (`12-40,88-120`). */
function changedRanges(base) {
  const ranges = new Map();
  let file = null;
  for (const line of git("diff", "-U0", "--diff-filter=d", base, "HEAD").split("\n")) {
    if (line.startsWith("+++ ")) file = line.startsWith("+++ b/") ? line.slice(6) : null;
    const hunk = file && /^@@ .*\+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (hunk && Number(hunk[2] ?? 1) > 0) {
      const start = Number(hunk[1]);
      ranges.set(file, [...(ranges.get(file) ?? []), `${start}-${start + Number(hunk[2] ?? 1) - 1}`]);
    }
  }
  return ranges;
}

const runRequest = (pass, commit = null) => (commit
  ? `${pass.title}: the changes since commit ${commit.slice(0, 7)}, judged against the whole app.` : pass.request);

function start(store, { pass, scope: wanted, since = null, request, queueId = null }) {
  const definition = passById(pass);
  if (store.load(pass)) {
    throw new Refusal("PASS_RUN_OPEN", `The ${pass} pass has an open run; see it with \`${COMMAND} status\`, or end it with ` +
      `\`${COMMAND} abandon ${pass} --reason "<why>"\`.`);
  }
  if (!cleanTree()) throw new Refusal("PASS_DIRTY", "Tracked files hold uncommitted changes; commit them, or set them aside, before a pass starts.");
  let from = null;
  if (wanted === "since") from = historyCommit(since, "--since");
  if (wanted === "since-last") {
    const recorded = recordCommit(pass);
    if (!recorded) {
      throw new Refusal("PASS_NO_RECORD", `The ${pass} pass has no completed run in HEAD's history to start from; start it with ` +
        `\`${COMMAND} start ${pass} --whole\`.`);
    }
    from = historyCommit(recorded, "The last completed run's commit");
  }
  const files = from ? git("diff", "--name-only", "--diff-filter=d", from, "HEAD").split("\n").filter(Boolean)
    : git("ls-files").split("\n").filter(Boolean);
  files.sort();
  const ranges = from ? changedRanges(from) : new Map();
  let runId = `${pass}-${stamp()}`;
  for (let copy = 2; existsSync(path.join(store.root, pass, "done", runId)); copy += 1) runId = `${pass}-${stamp()}-${copy}`;
  const run = {
    schema: RUN_SCHEMA, runId, pass, title: definition.title, scope: from ? { kind: "since", since: from } : { kind: "whole" },
    startCommit: head(), startedAt: now(), request: request || runRequest(definition, from), queueId
  };
  const dir = store.runDir(pass);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const leftOut = [];
  for (const file of files) {
    const reason = ruleReason(file);
    if (reason) leftOut.push({ path: file, reason });
    append(path.join(dir, "ledger.tsv"), [file, reason ? "left-out" : "unread", reason ?? (ranges.get(file) ?? []).join(",")].join("\t"));
  }
  append(path.join(dir, "steps.jsonl"), JSON.stringify({ step: "started", at: run.startedAt, by: "agent", evidence: { files: files.length } }));
  writeJson(path.join(dir, "run.json"), run);
  return { run, ledger: { total: files.length, leftOut }, prompt: `genesis prompt --task ${pass} ${JSON.stringify(run.request)}` };
}

function startScope(flags) {
  const given = ["whole", "since", "since-last"].filter((name) => flags[name] !== undefined);
  if (given.length !== 1) throw usage("Command pass start requires one of --whole, --since, --since-last.");
  return given[0];
}

function status(store, pass) {
  const queue = store.readQueue();
  let state;
  try {
    state = store.current(pass);
  } catch (error) {
    if (error.code === "PASS_NO_RUN") return { run: null, queue, command: COMMAND };
    throw error;
  }
  const derived = derive(state);
  return {
    run: state.run,
    step: derived.current,
    steps: state.steps,
    ledger: {
      total: state.ledger.size,
      ticked: derived.ticked,
      leftOut: derived.leftOut,
      waiting: derived.waiting,
      unread: derived.unread.slice(0, 50),
      unreadCount: derived.unread.length
    },
    findings: state.findings,
    head: head(),
    tree: treeNow(),
    queue,
    command: COMMAND
  };
}

/** Writes `read` once every ledger path is ticked or left out and none waits, when it does not hold yet. */
function settle(store, pass, by) {
  const state = store.load(pass);
  const derived = derive(state);
  if (!derived.holds.read && derived.unread.length === 0 && derived.waiting.length === 0) {
    append(path.join(state.dir, "steps.jsonl"), JSON.stringify({ step: "read", at: now(), by, evidence: { files: state.ledger.size } }));
  }
  return derive(store.load(pass)).unread.length;
}

function ledgerPaths(files) {
  if (!files.length) throw new Refusal("PASS_FILES_REQUIRED", "Name at least one file.");
  const invalid = files.filter((file) => /[\0\n\r]/u.test(file) || path.posix.isAbsolute(file) || file.split("/").includes(".."));
  if (invalid.length) {
    throw new Refusal("PASS_PATH_INVALID", `Name files by their path in the project, with no .. and not absolute: ${invalid.map((file) => JSON.stringify(file)).join(", ")}.`,
      { paths: invalid });
  }
  return [...new Set(files.map((file) => path.posix.normalize(file)))];
}

function inLedger(state, files) {
  const outside = files.filter((file) => !state.ledger.has(file));
  if (outside.length) {
    throw new Refusal("PASS_NOT_IN_LEDGER", `${outside.join(", ")} ${outside.length === 1 ? "is" : "are"} not on this run's ledger; put ` +
      `${outside.length === 1 ? "it" : "them"} there with \`${COMMAND} add\`.`, { paths: outside });
  }
}

// A regular, non-empty file of the checkout, reached through no link.
function projectFile(file) {
  try {
    const info = lstatSync(file);
    return info.isFile() && info.size > 0 && path.resolve(file).startsWith(`${process.cwd()}${path.sep}`);
  } catch {
    return false;
  }
}

function ledgerCommand(store, sub, files, flags) {
  const paths = ledgerPaths(files);
  const by = checkedBy(flags.by);
  const reason = typeof flags.reason === "string" ? flags.reason.trim() : "";
  if (sub === "leave-out" && !reason) throw new Refusal("PASS_REASON_REQUIRED", `Say why with --reason: \`${COMMAND} leave-out <file>... --reason <why>\`.`);
  const state = store.current(flags.pass);
  const ledgerFile = path.join(state.dir, "ledger.tsv");
  if (sub === "add") {
    // A file off the ledger, or one left out (or waiting), goes on it unread; one already there to read stays.
    const added = paths.filter((file) => state.ledger.get(file)?.state !== "unread");
    const notFiles = added.filter((file) => !projectFile(file));
    if (notFiles.length) {
      throw new Refusal("PASS_NOT_A_FILE", `${notFiles.join(", ")} ${notFiles.length === 1 ? "is not a regular, non-empty file" : "are not regular, non-empty files"} ` +
        "in the project reached through no link.", { paths: notFiles });
    }
    for (const file of added) append(ledgerFile, `${file}\tunread\tadded by ${by}`);
    return { added, already: paths.filter((file) => !added.includes(file)), unread: settle(store, state.run.pass, by) };
  }
  inLedger(state, paths);
  if (sub === "leave-out") {
    // A ticked path stays read; one left out stays so, and a waiting one waits on until a person leaves it out.
    const leaving = by === "person" ? "left-out" : "waiting";
    const moved = paths.filter((file) => {
      const was = state.ledger.get(file).state;
      return was === "unread" ? !state.ticks.has(file) : was === "waiting" && leaving === "left-out";
    });
    for (const file of moved) append(ledgerFile, `${file}\t${leaving}\t${reason}`);
    return {
      leftOut: leaving === "left-out" ? moved : [], waiting: leaving === "waiting" ? moved : [],
      already: paths.filter((file) => !moved.includes(file)), unread: settle(store, state.run.pass, by)
    };
  }
  const leftOut = paths.filter((file) => state.ledger.get(file).state !== "unread");
  if (leftOut.length) {
    throw new Refusal("PASS_LEFT_OUT", `${leftOut.join(", ")} ${leftOut.length === 1 ? "is" : "are"} left out of this run; put ` +
      `${leftOut.length === 1 ? "it" : "them"} back with \`${COMMAND} add\` to read ${leftOut.length === 1 ? "it" : "them"}.`, { paths: leftOut });
  }
  const ticked = paths.filter((file) => !state.ticks.has(file));
  const present = ticked.filter((file) => existsSync(file));
  const hashed = present.length ? git("hash-object", "--", ...present).split("\n") : [];
  const blobs = new Map(present.map((file, index) => [file, hashed[index]]));
  for (const file of ticked) append(path.join(state.dir, "ticks.tsv"), [file, now(), by, blobs.get(file) ?? ""].join("\t"));
  const unread = ticked.length ? settle(store, state.run.pass, by) : derive(state).unread.length;
  return { ticked, already: paths.filter((file) => !ticked.includes(file)), unread };
}

function fix(store, [action, subject, ...extra], flags) {
  if (!["add", "check", "dismiss"].includes(action) || subject === undefined || extra.length) {
    throw usage(`fix ${action ?? ""} is not a fix command (add <summary>, check <n>, dismiss <n>).`);
  }
  const state = store.current(flags.pass);
  const write = (finding) => {
    append(path.join(state.dir, "findings.jsonl"), JSON.stringify(finding));
    return finding;
  };
  if (action === "add") {
    if (!flags.test.length) throw usage("Command pass fix add requires --test.");
    if (!nonEmpty(subject) || !flags.test.every(nonEmpty) || !flags.file.every(nonEmpty)) {
      throw new Refusal("PASS_FINDING_INVALID", "A finding needs a summary and at least one test file that proves its fix (--test), and its --file values are paths.");
    }
    const n = Math.max(0, ...state.findings.map((finding) => finding.n)) + 1;
    write({ n, summary: subject, files: flags.file, tests: flags.test, state: "open" });
    return { n };
  }
  if (!/^[1-9][0-9]*$/u.test(subject)) throw usage(`Command pass fix ${action} takes a finding's number, not ${JSON.stringify(subject)}.`);
  const finding = state.findings.find((entry) => entry.n === Number(subject));
  if (!finding) throw new Refusal("PASS_FINDING_UNKNOWN", `This run has no finding ${subject}.`);
  if (action === "dismiss") {
    const reason = required(flags, "reason");
    if (!nonEmpty(reason)) throw new Refusal("PASS_REASON_REQUIRED", "Dismissing a finding needs --reason, why it is not one.");
    if (finding.state === "proven") throw new Refusal("PASS_FINDING_PROVEN", `Finding ${finding.n}'s fix is proven, so it is not dismissed.`);
    return write({ ...finding, state: "dismissed", reason });
  }
  if (finding.state === "dismissed") throw new Refusal("PASS_FINDING_DISMISSED", `Finding ${finding.n} is dismissed; add a new finding for the defect instead.`);
  const commit = historyCommit(required(flags, "commit"), "--commit");
  if (!gitOrEmpty("rev-parse", "--verify", "--quiet", `${commit}^1^{commit}`)) {
    throw new Refusal("PASS_COMMIT_INVALID", `--commit ${commit} has no parent to run the red check on.`);
  }
  const by = flags.by ?? "agent";
  if (flags["red-exit"] === undefined) throw usage("this stand-in's fix check takes only a host's results (--red-exit ... --by host:<name>).");
  for (const name of ["red-ref", "green-exit", "green-ref", "by"]) required(flags, name);
  if (!/^host:[\w.-]+$/u.test(by)) throw new Refusal("PASS_BY_INVALID", `A check with the exits a host ran is by host:<name>, not ${JSON.stringify(by)}.`);
  const red = { exit: Number(flags["red-exit"]), ref: flags["red-ref"] };
  const green = { exit: Number(flags["green-exit"]), ref: flags["green-ref"] };
  if (!Number.isInteger(red.exit) || red.exit === 0) {
    throw new Refusal("PASS_FIX_NOT_RED", `The red run exited ${JSON.stringify(red.exit)}; a fix is proven only by tests that failed without it.`);
  }
  if (green.exit !== 0) throw new Refusal("PASS_FIX_NOT_GREEN", `The green run exited ${JSON.stringify(green.exit)}; the tests must pass on the fix.`);
  if (!nonEmpty(red.ref) || !nonEmpty(green.ref)) throw new Refusal("PASS_FIX_REF_REQUIRED", "A host's check names the red and green runs it reports (--red-ref, --green-ref).");
  return write({ ...finding, state: "proven", proof: { commit, red, green, by } });
}

/** May this run's verification be a checkpoint: a queue verifying at its end, with a queued pass after this one. */
function checkpointAllowed(store, run) {
  const queue = store.readQueue();
  if (!queue || run.queueId !== queue.id || queue.verify !== "end") return false;
  const index = queue.items.findIndex((item) => item.runId === run.runId || (item.state === "running" && item.pass === run.pass));
  return index !== -1 && queue.items.slice(index + 1).some((item) => item.state === "queued");
}

const VERIFICATION = ["head", "tree", "exit", "ref", "by"];

function step(store, name, flags) {
  if (!["fixed", "reviewed", "verified"].includes(name)) throw usage("step takes fixed, reviewed or verified.");
  if (name === "verified") {
    if (flags.checkpoint && VERIFICATION.some((option) => flags[option] !== undefined)) {
      throw usage("Options --head, --tree, --exit, --ref, --by are not applicable to pass step verified --checkpoint.");
    }
    if (!flags.checkpoint) VERIFICATION.forEach((option) => required(flags, option));
  } else if (flags.by !== undefined) throw usage(`Option --by is not applicable to pass step ${name}.`);
  if (name === "reviewed") required(flags, "through");
  const state = store.current(flags.pass);
  const by = name === "verified" && !flags.checkpoint ? flags.by : "agent";
  if (name === "verified" && !flags.checkpoint && !/^host:[\w.-]+$/u.test(by)) {
    throw new Refusal("PASS_STEP_UNPROVEN", `A verification reported is by host:<name>, not ${JSON.stringify(by)}; run \`verify\` to verify here.`);
  }
  const headSha = head();
  const derived = derive(state, headSha);
  const before = STEPS[STEPS.findIndex((entry) => entry.step === name) - 1].step;
  if (!derived.holds[before]) {
    const { n, of, name: current } = derived.current;
    throw new Refusal("PASS_STEP_OUT_OF_ORDER", `Step ${n} of ${of}, ${current}, does not hold yet; ${name} comes after it.`, { current: derived.current });
  }
  let evidence;
  if (name === "fixed") {
    const open = state.findings.filter((finding) => finding.state === "open").map((finding) => finding.n);
    if (open.length) throw new Refusal("PASS_STEP_UNPROVEN", `Findings ${open.join(", ")} are open; prove or dismiss each first.`, { open });
    const count = (wanted) => state.findings.filter((finding) => finding.state === wanted).length;
    evidence = { findings: state.findings.length, proven: count("proven"), dismissed: count("dismissed") };
  } else if (name === "reviewed") {
    const through = historyCommit(flags.through, "--through");
    if (through !== headSha) {
      throw new Refusal("PASS_STEP_UNPROVEN", `The review went through ${through.slice(0, 7)}; review through HEAD, ${headSha.slice(0, 7)}.`);
    }
    evidence = { through, from: state.run.startCommit };
  } else if (flags.checkpoint) {
    if (!checkpointAllowed(store, state.run)) {
      throw new Refusal("PASS_STEP_UNPROVEN", "This run takes a real verification: a checkpoint is for every pass of a verify: end queue but its last.");
    }
    evidence = { checkpoint: true, head: headSha };
  } else {
    const exit = Number(flags.exit);
    if (flags.head !== headSha) throw new Refusal("PASS_STEP_UNPROVEN", `The verification ran on ${JSON.stringify(flags.head)}, not on HEAD, ${headSha.slice(0, 7)}; verify HEAD.`);
    if (flags.tree !== treeNow()) throw new Refusal("PASS_STEP_UNPROVEN", "The verification ran on another tree than the code as it is now; verify the code as it is.");
    if (exit !== 0) throw new Refusal("PASS_STEP_UNPROVEN", `The verification exited ${JSON.stringify(exit)}, not 0; fix what fails and verify again.`);
    if (!nonEmpty(flags.ref)) throw new Refusal("PASS_STEP_UNPROVEN", "The verification names no ref of its output; give the ref of the run.");
    evidence = { head: headSha, tree: flags.tree, exit: 0, ref: flags.ref };
  }
  const marker = { step: name, at: now(), by, evidence };
  append(path.join(state.dir, "steps.jsonl"), JSON.stringify(marker));
  return { step: marker, current: derive(store.load(state.run.pass)).current };
}

/** Moves the run whole to done/<runId>/ and marks its queue item; answers the queue when the run is its. */
function close(store, state, marker, mark) {
  append(path.join(state.dir, "steps.jsonl"), JSON.stringify(marker));
  mkdirSync(path.join(store.root, state.run.pass, "done"), { recursive: true });
  renameSync(state.dir, path.join(store.root, state.run.pass, "done", state.run.runId));
  const queue = store.readQueue();
  const item = queue && state.run.queueId === queue.id ? queue.items.find((entry) => entry.pass === state.run.pass) : null;
  if (!item) return null;
  Object.assign(item, { runId: state.run.runId }, mark);
  writeJson(store.queueFile, queue);
  return queue;
}

function finish(store, flags) {
  const state = store.current(flags.pass);
  const { missing } = derive(state);
  if (!cleanTree()) missing.push("clean-tree");
  if (missing.length) {
    throw new Refusal("PASS_STEPS_MISSING", `The ${state.run.pass} pass cannot finish: ${missing.join(", ")} do not hold. ` +
      `\`${COMMAND} status\` shows each step.`, { missing });
  }
  const { run } = state;
  const lastRun = now().replace(/\.\d{3}Z$/u, "Z");
  // Only the pass's own run is recorded: the whole app, or since its last record.
  const recorded = run.scope.kind === "whole" || run.scope.since === recordCommit(run.pass);
  const recordCommitted = recorded ? writeRecords([[run.pass, { lastRun }]], `Pass finished: ${run.title} at ${head().slice(0, 7)}`) : null;
  const recordedAt = recorded ? lastRun : null;
  const queue = close(store, state, { step: "finished", at: now(), by: "agent", evidence: { recordCommit: recordCommitted, at: recordedAt } },
    { state: "finished", recordCommit: recordCommitted });
  let next = null;
  if (queue) {
    const finished = queue.items.filter((item) => item.state === "finished");
    // A queue verified at its end records the Master pass once every pass finished, each counting from its own record.
    if (queue.verify === "end" && finished.length === queue.items.length && finished.every((item) => item.recordCommit)) {
      writeRecords([["master-pass", { lastRun, commit: finished.at(-1).recordCommit, passes: finished.map((item) => item.pass) }]],
        `Pass finished: Master pass at ${head().slice(0, 7)}`);
    }
    if (!flags["no-next"]) {
      const started = queueNext(store);
      next = started.run ? { pass: started.run.pass, prompt: started.prompt } : null;
    }
  }
  return { recordCommit: recordCommitted, recordedAt, recorded, next };
}

function abandon(store, pass, flags) {
  const reason = required(flags, "reason");
  if (!pass || !nonEmpty(reason)) {
    throw new Refusal("PASS_REASON_REQUIRED", `Abandon names the pass and why: \`${COMMAND} abandon <pass> --reason <why>\`.`);
  }
  const state = store.current(pass);
  close(store, state, { step: "abandoned", at: now(), by: "agent", evidence: { reason: reason.trim() } }, { state: "abandoned" });
  return { run: state.run };
}

const isOpen = (queue) => Boolean(queue?.items.some((item) => item.state === "queued" || item.state === "running"));
const masterOrdered = (passes) => [...passes.filter((id) => MASTER_ORDER.includes(id)).sort((one, other) => MASTER_ORDER.indexOf(one) - MASTER_ORDER.indexOf(other)),
  ...passes.filter((id) => !MASTER_ORDER.includes(id))];

function queueAdd(store, passes, flags) {
  if (!passes.length) throw new Refusal("PASS_QUEUE_INVALID", "Name at least one pass to queue.");
  passes.forEach(passById);
  const given = ["whole", "since-last"].filter((name) => flags[name] !== undefined);
  if (given.length !== 1) throw usage("Command pass queue add requires one of --whole, --since-last.");
  const scope = given[0];
  const verify = flags.verify ?? null;
  if (verify !== null && !["each", "end"].includes(verify)) throw new Refusal("PASS_QUEUE_INVALID", `A queue verifies each or end, not ${JSON.stringify(verify)}.`);
  const current = store.readQueue();
  let queue;
  if (isOpen(current)) {
    if (scope !== current.scope || (verify !== null && verify !== current.verify)) {
      throw new Refusal("PASS_QUEUE_INVALID", `The open queue runs ${current.scope} with verify ${current.verify}; add passes with the same, or ` +
        `clear it first with \`${COMMAND} queue clear\`.`);
    }
    const ran = current.items.filter((item) => item.state !== "queued");
    const queued = current.items.filter((item) => item.state === "queued").map((item) => item.pass);
    const added = [...new Set(passes)].filter((pass) => !current.items.some((item) => item.pass === pass));
    queue = { ...current, items: [...ran, ...masterOrdered([...queued, ...added]).map((pass) => ({ pass, state: "queued", runId: null }))] };
  } else {
    queue = { schema: QUEUE_SCHEMA, id: `queue-${stamp()}`, request: flags.request ?? null, scope, verify: verify ?? "each",
      items: masterOrdered([...new Set(passes)]).map((pass) => ({ pass, state: "queued", runId: null })) };
  }
  writeJson(store.queueFile, queue);
  return queue;
}

/** Refused PASS_RUN_OPEN while the queue's running item still has its run open. */
function refuseOpenRun(store, queue, then) {
  const running = queue?.items.find((item) => item.state === "running");
  if (running && store.load(running.pass)) {
    throw new Refusal("PASS_RUN_OPEN", `The ${running.pass} pass's run is still open; finish it with \`${COMMAND} finish\`, or abandon it with ` +
      `\`${COMMAND} abandon\`, ${then}.`);
  }
}

function queueNext(store) {
  const queue = store.readQueue();
  refuseOpenRun(store, queue, "before the next starts");
  const item = queue?.items.find((entry) => entry.state === "queued");
  if (!item) return { next: null };
  const begin = (scope) => start(store, { pass: item.pass, scope, queueId: queue.id });
  let answer;
  try {
    answer = begin(queue.scope);
  } catch (error) {
    if (queue.scope !== "since-last" || error.code !== "PASS_NO_RECORD") throw error;
    answer = begin("whole");
  }
  Object.assign(item, { state: "running", runId: answer.run.runId });
  writeJson(store.queueFile, queue);
  return answer;
}

function dispatch({ positionals: [word, sub, ...rest], flags }) {
  if (word !== "pass") throw usage("this stand-in answers only `genesis pass`.");
  const store = createState(path.resolve(flags["state-dir"] || process.env.GENESIS_PASS_STATE_DIR
    || git("rev-parse", "--git-path", "genesis/passes")));
  switch (sub) {
    case "start": {
      const scope = startScope(flags);
      return start(store, { pass: rest[0], scope, since: scope === "since" ? flags.since : null, request: flags.request });
    }
    case "status": return status(store, rest[0] ?? null);
    case "tick":
    case "add":
    case "leave-out": return ledgerCommand(store, sub, rest, flags);
    case "fix": return fix(store, rest, flags);
    case "step": return step(store, rest[0], flags);
    case "finish": return finish(store, flags);
    case "abandon": return abandon(store, rest[0], flags);
    case "queue":
      if (rest[0] === "add") return queueAdd(store, rest.slice(1), flags);
      if (rest[0] === "next") return queueNext(store);
      if (rest[0] === "clear") {
        refuseOpenRun(store, store.readQueue(), "before clearing the queue");
        rmSync(store.queueFile, { force: true });
        return { cleared: true };
      }
      if (rest[0] === undefined) return { queue: store.readQueue() };
      throw usage(`queue ${rest[0]} is not a queue command (add, next, clear).`);
    default: throw usage(`${sub ?? "(nothing)"} is not a pass command.`);
  }
}

try {
  process.stdout.write(`${JSON.stringify(dispatch(parse(process.argv.slice(2))))}\n`);
} catch (error) {
  if (error instanceof Refusal) {
    process.stdout.write(`${JSON.stringify({ ...error.extra, ok: false, code: error.code, message: error.message })}\n`);
    process.exitCode = 2;
  } else {
    process.stderr.write(`${error instanceof UsageError ? error.message : error.stack ?? error}\n`);
    process.exitCode = 1;
  }
}
