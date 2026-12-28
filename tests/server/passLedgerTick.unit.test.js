import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createGenesisPassRun } from "../../packages/vibe64-terminals/src/server/genesisPassRun.js";
import { createAgentPassCommand, passCommandSource } from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";
import { makePassRepo } from "../fixtures/genesisPassProject.js";

// 26 Dec 2026: passes came out of plans, and Genesis owns a pass's state. `vibe64-helper pass` is the AI's door to it,
// through the adapter (genesisPassRun.js, a fake here): a tick submits only the files Vibe64's read tracker saw read
// whole, always as host:vibe64; nothing the AI sends is recorded as the person's; the later steps are Vibe64's; a
// finding is a record (Genesis 1.12.0); Genesis's refusals reach the AI as they are.
const STARTED = "2026-12-26T09:00:00.000Z";
const RUN = { schema: "genesis.pass.v1", runId: "review-20261226T090000Z", pass: "review", title: "Review", scope: { kind: "whole" },
  startCommit: "a".repeat(40), startedAt: STARTED, request: "Review the whole app.", queueId: null };
const at = (second) => `2026-12-26T10:00:${String(second).padStart(2, "0")}.000Z`;
const whole = (total, second, agent = "helper") => ({ start: 1, end: total, total, at: at(second), agent, transcript: `${agent}.jsonl` });
// The adapter's refusal: a 409 with Genesis's PASS_ code and message, its whole answer as details.
const refusal = (code, message) => Object.assign(new Error(message), { code, statusCode: 409, details: { ok: false, code, message } });

/**
 * Genesis's pass state as the adapter answers it, in memory: the open run, its unread lines (a path, or `{ path, info }`
 * for a since-run's ranges), its findings, and every call with its context and input. `refuse` makes a method refuse.
 */
function fakePassRun({ run = RUN, unread = [], findings = [], refuse = {} } = {}) {
  const calls = [];
  const state = { unread: [...unread], ticked: [], findings: [...findings] };
  const pathOf = (line) => (typeof line === "string" ? line : line.path);
  const ledger = new Set(unread.map(pathOf));
  const call = (method, context, input) => {
    calls.push({ method, context, input });
    if (refuse[method]) throw refuse[method];
  };
  const passRun = {
    async status(context, input = {}) {
      call("status", context, input);
      if (!run) return { run: null, queue: null };
      return { run, step: { n: 2, of: 4, name: "Read every file" }, steps: [], findings: state.findings, queue: null,
        ledger: { total: state.unread.length + state.ticked.length, ticked: state.ticked.length, leftOut: [], waiting: [],
          unread: state.unread.slice(0, 50), unreadCount: state.unread.length } };
    },
    async tick(context, input) {
      call("tick", context, input);
      // Genesis refuses a tick naming a file off the ledger, naming each, before it writes anything.
      const off = input.files.filter((file) => !ledger.has(file));
      if (off.length) throw Object.assign(refusal("PASS_NOT_IN_LEDGER", `${off.join(", ")} not on the ledger.`), { details: { paths: off } });
      const ticked = input.files.filter((file) => !state.ticked.includes(file));
      state.ticked.push(...ticked);
      state.unread = state.unread.filter((line) => !input.files.includes(pathOf(line)));
      return { ticked, already: input.files.filter((file) => !ticked.includes(file)), unread: state.unread.length };
    },
    async add(context, input) {
      call("add", context, input);
      return { added: input.files, already: [], unread: state.unread.length };
    },
    async leaveOut(context, input) {
      call("leaveOut", context, input);
      return { leftOut: [], waiting: input.files, already: [], unread: state.unread.length };
    },
    // Genesis answers a finding with it as recorded.
    async finding(context, input) {
      call("finding", context, input);
      const finding = { n: state.findings.length + 1, summary: input.summary,
        ...(input.commit ? { state: "fixed", commit: input.commit } : { state: "not-fixed", reason: input.reason }) };
      state.findings.push(finding);
      return { finding };
    }
  };
  return { passRun, calls, state, refuse, of: (method) => calls.filter((entry) => entry.method === method).map((entry) => entry.input) };
}

async function fixture(t, genesis = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-door-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  // A managed session's source, as a fix check's session names it.
  const sourceRoot = path.join(root, "sessions", "active", "session-1", "source");
  await mkdir(sourceRoot, { recursive: true });
  const store = {
    paths: () => ({ sessionRoot: path.join(root, "session"), conversationsRoot: path.join(root, "session", "conversations") }),
    readSession: async () => ({ metadata: { source_path: sourceRoot, source_path_authority: "managed_session_source", source_kind: "session_clone" } })
  };
  // The session's read coverage as a tick asks it: each query's files, and its window, kept.
  const reads = new Map();
  const queries = [];
  const listed = [];
  const coverage = {
    async readsOf({ files, since }) {
      queries.push({ files: [...files], since });
      return { files: new Map(files.filter((file) => reads.has(file)).map((file) => [file, reads.get(file)])), unmeasured: [] };
    },
    // Every file some read reached in the window, as the read index lists them.
    async filesRead({ since }) {
      listed.push(since);
      return [...reads.keys()];
    }
  };
  const fake = fakePassRun(genesis);
  const changes = [];
  const counted = { coverage: 0 };
  const command = (extra = {}) => createAgentPassCommand({
    runInSessionProject: (_sessionId, operation) => operation({ store, sourceRoot, descriptor: {} }),
    coverageFor: async () => {
      counted.coverage += 1;
      return coverage;
    },
    ledgerChanged: (change) => changes.push(change),
    passRun: fake.passRun,
    ...extra
  });
  return { root, sourceRoot, store, reads, queries, listed, fake, changes, counted, command, run: (args, extra) => command(extra)("session-1", { args }) };
}

test("a tick submits to Genesis only the named files read whole since the run started, always as host:vibe64", async (t) => {
  const f = await fixture(t, { unread: ["src/a.js", "src/b.js", "src/c.js"] });
  f.reads.set("src/a.js", [whole(40, 5)]);
  f.reads.set("src/b.js", [{ ...whole(40, 6), end: 20 }]);

  const ticked = await f.run(["tick", "src/a.js", "./src/b.js", "src/a.js"]);
  assert.deepEqual(f.queries, [{ files: ["src/a.js", "src/b.js"], since: { time: STARTED } }]);
  assert.deepEqual(f.fake.of("tick"), [{ files: ["src/a.js"], by: "host:vibe64" }]);
  // A file some read reached says which of its lines no read received, and how to make them count (F20).
  assert.equal(ticked.text, "The review pass: ticked 1 of the 2 files asked about: src/a.js\nNot read whole yet: src/b.js\n" +
    "Lines Vibe64 saw no read of: src/b.js: lines 21-40 of 40.\n" +
    "A read counts only when the lines it shows are the file's own, all at one version of the file: read those lines again " +
    "(with cat -n or sed -n 'A,Bp' when the Read tool's lines were not the file's exact lines), then tick again.\nUnread now: 2.");
  // A file no read reached is only not read.
  assert.equal((await f.run(["tick", "src/c.js"])).text, "The review pass: ticked 0 of the 1 file asked about.\nNot read whole yet: src/c.js\nUnread now: 2.");
  // Every call carries the session's context: its store, its id and its source.
  const [{ context }] = f.fake.calls;
  assert.deepEqual(context, { runtime: { store: f.store }, session: { sessionId: "session-1" }, sourceRoot: f.sourceRoot });
  assert.equal(f.changes.length, 1);

  // Nothing read whole: Genesis is never asked to tick, and nothing changed.
  await f.run(["tick", "src/b.js", "src/c.js"]);
  assert.equal(f.fake.of("tick").length, 1);
  assert.equal(f.changes.length, 1);

  // A path outside the source is refused before anything is asked.
  await assert.rejects(f.run(["tick", "../secret.txt"]), { code: "vibe64_pass_command_path_invalid" });
  await assert.rejects(f.run(["tick", "/etc/passwd"]), { code: "vibe64_pass_command_path_invalid" });
});

test("a tick of 700 named files asks coverage in batches of 300", async (t) => {
  const files = Array.from({ length: 700 }, (_, index) => `src/f${String(index).padStart(3, "0")}.js`);
  const f = await fixture(t, { unread: files });
  const read = files.filter((_, index) => index % 7 === 0);
  for (const file of read) f.reads.set(file, [whole(20, 3)]);
  const result = await f.run(["tick", ...files]);
  assert.deepEqual(f.queries.map((query) => query.files.length), [300, 300, 100]);
  assert.deepEqual(f.fake.of("tick").flatMap((input) => input.files), read);
  assert.ok(f.fake.of("tick").every((input) => input.by === "host:vibe64"));
  assert.equal(result.pass.ticked.length, read.length);
});

test("a tick with no files ticks every file read whole since the run started, then the unread lines status lists", async (t) => {
  const files = Array.from({ length: 120 }, (_, index) => `src/s${String(index).padStart(3, "0")}.js`);
  // A since-run's ranged line is read once its ranges are; a bare path needs the whole file.
  const f = await fixture(t, { unread: [{ path: "src/ranged.js", info: "3-5" }, { path: "src/short.js", info: "3-5" }, ...files] });
  f.reads.set("src/ranged.js", [{ ...whole(30, 9), start: 2, end: 6 }]);
  f.reads.set("src/short.js", [{ ...whole(30, 9), start: 6, end: 30 }]);
  for (const file of files.slice(0, 100)) f.reads.set(file, [whole(10, 4)]);
  // Read whole, but off the ledger: Genesis refuses it by name, and the rest of its batch is ticked.
  f.reads.set("docs/notes.md", [whole(5, 4)]);
  const result = await f.run(["tick"]);
  assert.deepEqual(f.listed, [{ time: STARTED }], "read coverage lists the files read since the run started, once");
  const submitted = f.fake.of("tick").map((input) => input.files);
  assert.deepEqual(submitted, [[...files.slice(0, 100), "docs/notes.md"], files.slice(0, 100), ["src/ranged.js"]]);
  assert.ok(f.fake.of("tick").every((input) => input.by === "host:vibe64"));
  // The status the tick starts with, and one after the sweep, which lists every unread line left.
  assert.equal(f.fake.of("status").length, 2);
  assert.deepEqual(result.pass.notRead, ["src/short.js", ...files.slice(100)]);
  assert.match(result.text, /^The review pass: ticked 101 of the 122 files asked about: /u);
  assert.match(result.text, /\nUnread now: 21\.$/u);

  // A sweep that sees fewer unread files than Genesis counts says so.
  const many = Array.from({ length: 80 }, (_, index) => `lib/m${String(index).padStart(2, "0")}.js`);
  const g = await fixture(t, { unread: many });
  const swept = await g.run(["tick"]);
  assert.equal(g.fake.of("tick").length, 0);
  assert.equal(g.fake.of("status").length, 1, "nothing ticked: status is not asked again");
  assert.equal(swept.pass.unlisted, 30);
  assert.match(swept.text, /\n30 more unread files status doesn't list yet: read them, then tick again\.$/u);
});

// 26 Dec 2026: a tick with no files paged Genesis's status, which lists 50 unread lines and hashes the whole source each
// time, so a 5,726-file pass took about 115 statuses, past the command's 120 s. The statuses a tick asks no longer grow
// with the files read.
test("a tick with no files asks Genesis's status as often for 3,000 files read as for 300", async (t) => {
  const asked = {};
  for (const size of [300, 3000]) {
    const files = Array.from({ length: size }, (_, index) => `src/n${String(index).padStart(4, "0")}.js`);
    const f = await fixture(t, { unread: files });
    for (const file of files) f.reads.set(file, [whole(12, 4)]);
    const result = await f.run(["tick"]);
    assert.equal(result.pass.ticked.length, size);
    assert.equal(result.pass.unread, 0);
    asked[size] = { statuses: f.fake.of("status").length, ticks: f.fake.of("tick").length };
    t.diagnostic(`${size} files read: ${asked[size].statuses} statuses, ${asked[size].ticks} ticks`);
  }
  assert.equal(asked[3000].statuses, asked[300].statuses, "the statuses do not grow with the files");
  assert.ok(asked[3000].statuses <= 2, `at most the starting status and one after: ${asked[3000].statuses}`);
  assert.ok(asked[3000].ticks <= 2, `the files go to Genesis in big batches: ${asked[3000].ticks}`);
});

// A tick with no files swept every file read since the run started, ticked ones too: each call of a 5,726-file pass asked
// read coverage about all of them, 300 at a time, and sent them all to Genesis again. A tick is never undone, so a later
// sweep asks only about the files not yet seen ticked: as many for 3,000 files read before as for 300.
test("a later tick with no files asks coverage and Genesis only about the files not yet ticked", async (t) => {
  const asked = {};
  for (const size of [300, 3000]) {
    const files = Array.from({ length: size }, (_, index) => `src/e${String(index).padStart(4, "0")}.js`);
    const later = ["src/later-a.js", "src/later-b.js", "src/later-c.js"];
    const f = await fixture(t, { unread: [...files, ...later] });
    for (const file of files) f.reads.set(file, [whole(12, 4)]);
    const managePass = f.command();
    assert.equal((await managePass("session-1", { args: ["tick"] })).pass.ticked.length, size);
    for (const file of later) f.reads.set(file, [whole(12, 5)]);
    const [queriesBefore, ticksBefore] = [f.queries.length, f.fake.of("tick").length];
    const result = await managePass("session-1", { args: ["tick"] });
    assert.deepEqual(result.pass.ticked, later);
    assert.equal(result.pass.unread, 0);
    asked[size] = {
      coverage: f.queries.slice(queriesBefore).reduce((total, query) => total + query.files.length, 0),
      genesis: f.fake.of("tick").slice(ticksBefore).reduce((total, input) => total + input.files.length, 0)
    };
    t.diagnostic(`${size} files ticked before: the next tick asks coverage about ${asked[size].coverage}, Genesis about ${asked[size].genesis}`);
  }
  assert.deepEqual(asked[3000], asked[300], "a later tick's questions do not grow with the files ticked before");
  assert.deepEqual(asked[3000], { coverage: 3, genesis: 3 });
});

// 24 Dec 2026, security pass: `--person` wrote "(the person)" on the ledger the person reads, so the AI could close a
// pass over unread files in the person's name. Nothing the AI sends records a change as the person's own, and the
// pass's later steps are Vibe64's.
test("the AI's command never sends --by or --person, and refuses what Vibe64 or the person drives", async (t) => {
  const f = await fixture(t, { unread: ["src/a.js"] });
  for (const args of [
    ["tick", "--by", "person", "src/a.js"], ["leave-out", "src/a.js", "--reason", "x", "--by=person"], ["add", "--person", "src/a.js"],
    ["leave-out", "--person", "--reason", "x", "src/a.js"]
  ]) {
    await assert.rejects(f.run(args), { code: "vibe64_pass_command_by_refused" }, args.join(" "));
  }
  await assert.rejects(f.run(["status", "--state-dir", "/tmp/x"]), { code: "vibe64_pass_command_state_refused" });
  const why = { abandon: /only the person can, with Abandon in the chat's Passes/u, start: /it starts a pass's run itself/u };
  for (const operation of ["start", "step", "review", "verify", "finish", "abandon", "queue"]) {
    await assert.rejects(f.run([operation, "review", "--whole"]), (error) => {
      assert.equal(error.code, "vibe64_pass_command_vibe64_runs_it", operation);
      assert.match(error.message, why[operation] || /Vibe64 runs it itself/u);
      return true;
    });
  }
  assert.deepEqual(f.fake.calls, [], "nothing refused reached Genesis");

  // add and leave-out go as host:vibe64, so a leave-out waits for the person.
  await mkdir(path.join(f.sourceRoot, "src"), { recursive: true });
  await writeFile(path.join(f.sourceRoot, "src", "a.js"), "a\n");
  await f.run(["add", "src/a.js"]);
  const left = await f.run(["leave-out", "src/a.js", "--reason", "vendored"]);
  assert.deepEqual(f.fake.of("add"), [{ files: ["src/a.js"], by: "host:vibe64" }]);
  assert.deepEqual(f.fake.of("leaveOut"), [{ files: ["src/a.js"], reason: "vendored", by: "host:vibe64" }]);
  assert.equal(left.text, "Left out, waiting for the person: src/a.js\n" +
    "These wait for the person: the pass can't finish until they Leave out or Add each in the chat's Passes. Tell them.");
});

// `pass status -- --root-mode=directory --project-root=/` made the status operand Genesis's options, pointing Genesis
// at another root (security pass, 26 Dec 2026): an operand that starts with a dash is refused before Genesis runs.
test("status refuses an operand that starts with a dash, after -- too, before Genesis runs", async (t) => {
  const f = await fixture(t, { unread: ["src/a.js"] });
  for (const args of [
    ["status", "--", "--root-mode=directory"], ["status", "--", "--project-root=/"], ["status", "--", "-x"], ["status", "--", "--"]
  ]) {
    await assert.rejects(f.run(args), { code: "vibe64_pass_command_pass_invalid" }, args.join(" "));
  }
  assert.deepEqual(f.fake.calls, [], "nothing refused reached Genesis");
  await f.run(["status", "--", "review"]);
  assert.deepEqual(f.fake.of("status"), [{ pass: "review" }]);
});

test("add sends only files of the source with lines to read, reached through no link", async (t) => {
  const f = await fixture(t);
  await mkdir(path.join(f.sourceRoot, "src", "folder"), { recursive: true });
  await writeFile(path.join(f.sourceRoot, "src", "new.js"), "new\n");
  await writeFile(path.join(f.sourceRoot, "empty.js"), "");
  const outside = path.join(f.root, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "secret.txt"), "secret\n");
  await symlink(outside, path.join(f.sourceRoot, "linked"));
  const added = await f.run(["add", "src/new.js", "src/missing.js", "src/folder", "linked/secret.txt", "empty.js"]);
  assert.deepEqual(f.fake.of("add"), [{ files: ["src/new.js"], by: "host:vibe64" }]);
  assert.equal(added.text, "Added: src/new.js\nNot a file of the source with lines to read: src/missing.js, src/folder, linked/secret.txt, empty.js");
  // None readable: Genesis is never asked.
  await f.run(["add", "empty.js"]);
  assert.equal(f.fake.of("add").length, 1);
});

test("status and finding go to Genesis as the contract has them, and usage refusals name what they take", async (t) => {
  const f = await fixture(t, { unread: ["src/a.js"], findings: [{ n: 1, summary: "A blank name is accepted", state: "fixed", commit: "f".repeat(40) }] });

  const status = await f.run(["status", "review"]);
  assert.deepEqual(f.fake.of("status").at(-1), { pass: "review" });
  assert.equal(status.text, "The Review pass over every file, Step 2 of 4: Read every file.\nLedger: 1 file, ticked 0, unread 1, left out 0.\n" +
    "Unread: src/a.js\nFinding 1: A blank name is accepted (fixed in fffffff)");
  const changesBefore = f.changes.length;
  await f.run(["status"]);
  assert.equal(f.changes.length, changesBefore, "status changes nothing");
  assert.equal(f.counted.coverage, 0, "only a tick asks read coverage");

  const fixed = await f.run(["finding", "A blank name is refused nowhere", "--commit", "abc1234"]);
  assert.equal(fixed.text, "Finding 2 recorded: fixed in abc1234");
  const kept = await f.run(["finding", "--reason=Not a defect: the form allows it on purpose.", "--", "-0 reads as a count"]);
  assert.equal(kept.text, "Finding 3 recorded: not fixed: Not a defect: the form allows it on purpose.");
  assert.deepEqual(f.fake.of("finding"), [{ summary: "A blank name is refused nowhere", commit: "abc1234" },
    { summary: "-0 reads as a count", reason: "Not a defect: the form allows it on purpose." }]);

  for (const [args, code] of [
    [["frobnicate"], "vibe64_pass_command_operation_invalid"], [["fix", "add"], "vibe64_pass_command_operation_invalid"],
    [["status", "a", "b"], "vibe64_pass_command_files_unread"], [["status", "--whole"], "vibe64_pass_command_option_unknown"],
    [["leave-out", "src/a.js"], "vibe64_pass_command_reason_required"], [["add"], "vibe64_pass_command_files_required"],
    [["tick", "--verbose"], "vibe64_pass_command_option_unknown"], [["leave-out", "src/a.js", "--reason"], "vibe64_pass_command_option_value_missing"],
    [["finding", "--commit", "abc"], "vibe64_pass_command_summary_required"], [["finding", "summary"], "vibe64_pass_command_finding_invalid"],
    [["finding", "summary", "--commit", "abc", "--reason", "x"], "vibe64_pass_command_finding_invalid"],
    [["finding", "summary", "--test", "t.js"], "vibe64_pass_command_option_unknown"]
  ]) {
    await assert.rejects(f.run(args), { code }, args.join(" "));
  }
  const command = createAgentPassCommand({
    runInSessionProject: (_id, operation) => operation({ store: f.store, sourceRoot: f.sourceRoot }), coverageFor: async () => null,
    ledgerChanged: () => {}, passRun: f.fake.passRun
  });
  await assert.rejects(command("session-1", { args: ["status"], extra: true }), { code: "vibe64_command_input_unread" });
});

test("Genesis's refusals reach the AI with their PASS_ code and message", async (t) => {
  const f = await fixture(t, {
    unread: ["src/a.js"],
    refuse: { tick: refusal("PASS_NOT_IN_LEDGER", "src/a.js is not on the review pass's ledger."),
      finding: refusal("PASS_FINDING_INVALID", "--commit \"abc\" is not a commit in HEAD's history made since the run started.") }
  });
  f.reads.set("src/a.js", [whole(4, 1)]);
  await assert.rejects(f.run(["tick", "src/a.js"]), { code: "PASS_NOT_IN_LEDGER", statusCode: 409, message: "src/a.js is not on the review pass's ledger." });
  await assert.rejects(f.run(["finding", "A blank name", "--commit", "abc"]), { code: "PASS_FINDING_INVALID", statusCode: 409,
    message: "--commit \"abc\" is not a commit in HEAD's history made since the run started." });
  assert.equal(f.changes.length, 0, "a refusal changes nothing");
  // No open run: a tick says how to open one.
  const none = await fixture(t, { run: null });
  await assert.rejects(none.run(["tick"]), { code: "vibe64_pass_run_none" });
  assert.equal((await none.run(["status"])).text, "No pass is running in this session.");
});

test("the generated vibe64-pass prints the answer, and exits 2 on a refusal (with the usage for its own)", async (t) => {
  const f = await fixture(t, { unread: ["src/a.js"] });
  const answers = { status: await f.run(["status"]) };
  const socketPath = path.join(f.root, "control.sock");
  const paths = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      paths.push(request.url);
      const [operation] = JSON.parse(body).args;
      // Vibe64's own refusals answer 409 or carry a vibe64_pass_ code; a failure answers 500.
      const [status, answer] = operation === "status" ? [200, answers.status]
        : operation === "tick" ? [200, { ok: false, error: "src/x.js is not on the review pass's ledger.", code: "PASS_NOT_IN_LEDGER" }]
          : operation === "finding" ? [409, { ok: false, error: "A finding takes one of --commit or --reason.", code: "vibe64_pass_finding_refused" }]
            : operation === "add" ? [409, { ok: false, error: "No pass is running in this session.", code: "vibe64_pass_run_none" }]
              : operation === "leave-out" ? [409, { ok: false, error: "Refused.", code: "vibe64_some_other_refusal" }]
                : operation === "tick-crash" ? [500, { ok: false, error: "genesis pass tick failed (exit 1)", code: "vibe64_genesis_pass_failed" }]
                  : [200, { ok: false, error: "frobnicate is not a pass operation.", code: "vibe64_pass_command_operation_invalid" }];
      response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => { server.listen(socketPath, resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); }));
  const control = (socket) => ({ PATH: process.env.PATH,
    VIBE64_TEST_PASS_CONTROL: JSON.stringify({ socketPath: socket, token: "token-1", sessionId: "session-1", generationId: "generation-1" }) });
  const run = (helper, args, env) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helper, ...args], { cwd: f.root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
  const helper = path.join(f.root, "vibe64-pass.mjs");
  await writeFile(helper, passCommandSource("VIBE64_TEST_PASS_CONTROL", ""));
  assert.deepEqual(await run(helper, ["status"], control(socketPath)), { exitCode: 0, stdout: `${answers.status.text}\n`, stderr: "" });
  assert.deepEqual(await run(helper, ["tick", "src/x.js"], control(socketPath)),
    { exitCode: 2, stdout: "", stderr: "src/x.js is not on the review pass's ledger.\n" });
  const refused = await run(helper, ["frobnicate"], control(socketPath));
  assert.equal(refused.exitCode, 2);
  assert.match(refused.stderr, /^frobnicate is not a pass operation\.\n\nUsage \(the AI's commands\):\n/u);
  assert.match(refused.stderr, /Vibe64 starts the run and runs its later steps itself \(start, step, review, finish\): you never run them\.\nA pass has no final check: the whole Verification runs only when the person asks\./u);
  // Every refusal exits 2, Vibe64's own as Genesis's (a 4xx answer, or a vibe64_pass_ code); a failure exits 1.
  for (const [args, exitCode, said] of [
    [["finding", "x", "--commit", "abc"], 2, "A finding takes one of --commit or --reason.\n"],
    [["add", "src/a.js"], 2, "No pass is running in this session.\n"],
    [["leave-out", "src/a.js", "--reason", "x"], 2, "Refused.\n"],
    [["tick-crash"], 1, "genesis pass tick failed (exit 1)\n"]
  ]) {
    assert.deepEqual(await run(helper, args, control(socketPath)), { exitCode, stdout: "", stderr: said }, args.join(" "));
  }
  assert.deepEqual(paths, Array(7).fill("/agent-session-command/pass"));

  // A session that never answers: the command gives up, saying the work may be done and what to do next.
  const silentSocketPath = path.join(f.root, "silent.sock");
  const silent = http.createServer(() => {});
  await new Promise((resolve) => { silent.listen(silentSocketPath, resolve); });
  t.after(() => new Promise((resolve) => { silent.close(resolve); silent.closeAllConnections(); }));
  const impatient = path.join(f.root, "vibe64-pass-impatient.mjs");
  await writeFile(impatient, passCommandSource("VIBE64_TEST_PASS_CONTROL", "", { timeoutMs: 200 }));
  const timedOut = await run(impatient, ["tick"], control(silentSocketPath));
  assert.equal(timedOut.exitCode, 1);
  assert.match(timedOut.stderr, /didn't answer in 0\.2 seconds; it may still be running\. Run vibe64-helper pass status to see what was ticked/u);
});

test("through the adapter and the real Genesis, the AI's tick records only the file read whole, as host:vibe64, in Vibe64's state", async (t) => {
  const repo = await makePassRepo({ "src/a.js": "export const a = 1;\n", "src/b.js": "export const b = 2;\n" });
  t.after(() => repo.cleanup());
  const sessionRoot = path.join(repo.root, "..", "session");
  const store = { paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }) };
  const passRun = createGenesisPassRun();
  const reads = new Map();
  const command = createAgentPassCommand({
    runInSessionProject: (_sessionId, operation) => operation({ store, sourceRoot: repo.root, descriptor: {} }),
    coverageFor: async () => ({
      readsOf: async ({ files }) => ({ files: new Map(files.filter((file) => reads.has(file)).map((file) => [file, reads.get(file)])), unmeasured: [] })
    }),
    ledgerChanged: () => {},
    passRun
  });
  const run = (args) => command("session-1", { args });
  // Vibe64 starts the run itself, never the AI's command.
  await passRun.start({ runtime: { store }, session: { sessionId: "session-1" }, sourceRoot: repo.root },
    { pass: "review", scope: { kind: "whole" }, request: "Review the whole app." });
  reads.set("src/a.js", [{ start: 1, end: 1, total: 1, at: new Date(Date.now() + 1000).toISOString(), agent: "helper", transcript: "helper.jsonl" }]);
  const ticked = await run(["tick", "src/a.js", "src/b.js"]);
  assert.deepEqual(ticked.pass.ticked, ["src/a.js"]);
  assert.deepEqual(ticked.pass.notRead, ["src/b.js"]);
  // The state is in the editor's private folder, never the source, and its one tick is Vibe64's.
  const stateDir = passRun.stateDir({ runtime: { store }, session: { sessionId: "session-1" } });
  assert.ok(!stateDir.startsWith(repo.root));
  const ticks = (await readFile(path.join(stateDir, "review", "run", "ticks.tsv"), "utf8")).split("\n").filter(Boolean).map((line) => line.split("\t"));
  assert.deepEqual(ticks.map(([file, , by]) => [file, by]), [["src/a.js", "host:vibe64"]]);
  // Genesis's own refusal reaches the AI with its code: a path not on the ledger.
  reads.set("src/c.js", [{ start: 1, end: 1, total: 1, at: new Date(Date.now() + 1000).toISOString(), agent: "helper", transcript: "helper.jsonl" }]);
  await assert.rejects(run(["tick", "src/c.js"]), (error) => error.code.startsWith("PASS_") && error.statusCode === 409);
  assert.match((await run(["status"])).text, /^The Review pass over every file, Step 2 of 4: /u);
});
