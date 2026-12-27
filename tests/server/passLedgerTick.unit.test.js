import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createGenesisPassRun } from "../../packages/vibe64-terminals/src/server/genesisPassRun.js";
import { createAgentPassCommand, passCommandSource } from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";
import { makePassRepo, standInRunGenesis } from "../fixtures/genesisPassStandIn.js";
import { testRunOutput } from "../fixtures/testRunOutput.js";

// 26 Dec 2026: passes came out of plans, and Genesis owns a pass's state. `vibe64-helper pass` is the AI's door to it,
// through the adapter (genesisPassRun.js, a fake here): a tick submits only the files Vibe64's read tracker saw read
// whole, always as host:vibe64; nothing the AI sends is recorded as the person's; the later steps are Vibe64's; a fix
// check's red and green are Vibe64's own runs on the host's check runner; Genesis's refusals reach the AI as they are.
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
      return { run, step: { n: 2, of: 6, name: "Read every file" }, steps: [], findings: state.findings, queue: null,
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
    async fixAdd(context, input) {
      call("fixAdd", context, input);
      return { n: state.findings.length + 1 };
    },
    // Genesis answers a fix check or dismissal with the finding as it now is.
    async fixCheck(context, input) {
      call("fixCheck", context, input);
      const finding = state.findings.find((entry) => entry.n === input.n);
      return { ...finding, state: "proven", proof: { commit: input.commit, red: input.red, green: input.green, by: "host:vibe64" } };
    },
    async fixDismiss(context, input) {
      call("fixDismiss", context, input);
      return { ...state.findings.find((entry) => entry.n === input.n), state: "dismissed", reason: input.reason };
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
test("the AI's command never sends --by, --person or run results, and refuses what Vibe64 or the person drives", async (t) => {
  const f = await fixture(t, { unread: ["src/a.js"] });
  for (const args of [
    ["tick", "--by", "person", "src/a.js"], ["leave-out", "src/a.js", "--reason", "x", "--by=person"], ["add", "--person", "src/a.js"],
    ["leave-out", "--person", "--reason", "x", "src/a.js"]
  ]) {
    await assert.rejects(f.run(args), { code: "vibe64_pass_command_by_refused" }, args.join(" "));
  }
  for (const args of [["fix", "check", "1", "--commit", "abc", "--red-exit", "1"], ["fix", "check", "1", "--commit", "abc", "--command", "true"]]) {
    await assert.rejects(f.run(args), { code: "vibe64_pass_command_results_refused" }, args.join(" "));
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

test("status, fix add and fix dismiss go to Genesis as the contract has them, and usage refusals name what they take", async (t) => {
  const f = await fixture(t, { unread: ["src/a.js"], findings: [{ n: 1, summary: "A blank name is accepted", tests: ["tests/form.test.js"], state: "open" }] });

  const status = await f.run(["status", "review"]);
  assert.deepEqual(f.fake.of("status").at(-1), { pass: "review" });
  assert.equal(status.text, "The Review pass over every file, Step 2 of 6: Read every file.\nLedger: 1 file, ticked 0, unread 1, left out 0.\n" +
    "Unread: src/a.js\nFinding 1 (open): A blank name is accepted; tests: tests/form.test.js");
  const changesBefore = f.changes.length;
  await f.run(["status"]);
  assert.equal(f.changes.length, changesBefore, "status changes nothing");
  assert.equal(f.counted.coverage, 0, "only a tick asks read coverage");

  const added = await f.run(["fix", "add", "A blank name is accepted", "--test", "tests/form.test.js", "tests/name.test.js", "--file", "src/form.js"]);
  assert.deepEqual(f.fake.of("fixAdd"), [{ summary: "A blank name is accepted", tests: ["tests/form.test.js", "tests/name.test.js"], files: ["src/form.js"] }]);
  assert.match(added.text, /^Finding 2 added\. .*pass fix check 2 --commit <sha>\.$/u);
  const dismissed = await f.run(["fix", "dismiss", "1", "--reason", "Not a defect: the form allows it on purpose."]);
  assert.equal(dismissed.text, "Finding 1 dismissed: Not a defect: the form allows it on purpose.");
  assert.deepEqual(f.fake.of("fixDismiss"), [{ n: 1, reason: "Not a defect: the form allows it on purpose." }]);

  for (const [args, code] of [
    [["frobnicate"], "vibe64_pass_command_operation_invalid"], [["fix", "frob"], "vibe64_pass_command_fix_operation_invalid"],
    [["status", "a", "b"], "vibe64_pass_command_files_unread"], [["status", "--whole"], "vibe64_pass_command_option_unknown"],
    [["leave-out", "src/a.js"], "vibe64_pass_command_reason_required"], [["add"], "vibe64_pass_command_files_required"],
    [["tick", "--verbose"], "vibe64_pass_command_option_unknown"], [["leave-out", "src/a.js", "--reason"], "vibe64_pass_command_option_value_missing"],
    [["fix", "add", "--test", "t.js"], "vibe64_pass_command_summary_required"], [["fix", "add", "summary"], "vibe64_pass_command_tests_required"],
    [["fix", "check", "one", "--commit", "abc"], "vibe64_pass_command_finding_required"], [["fix", "check", "1"], "vibe64_pass_command_commit_required"],
    [["fix", "dismiss", "1"], "vibe64_pass_command_reason_required"]
  ]) {
    await assert.rejects(f.run(args), { code }, args.join(" "));
  }
  const command = createAgentPassCommand({
    runInSessionProject: (_id, operation) => operation({ store: f.store, sourceRoot: f.sourceRoot }), coverageFor: async () => null,
    ledgerChanged: () => {}, passRun: f.fake.passRun
  });
  await assert.rejects(command("session-1", { args: ["status"], extra: true }), { code: "vibe64_command_input_unread" });
});

// The pass contract's addendum 1 (Genesis 1.11.2): a finding's fix is behaviour (the default), harness, or coverage
// with a break, a patch of the source that breaks what the new tests protect.
test("fix add passes a fix's kind, and a coverage fix's break read from the source as Vibe64's own copy, to Genesis", async (t) => {
  const f = await fixture(t);
  await mkdir(path.join(f.sourceRoot, "patches"), { recursive: true });
  const patch = "diff --git a/src/total.js b/src/total.js\n--- a/src/total.js\n+++ b/src/total.js\n@@ -1 +1 @@\n-a\n+b\n";
  await writeFile(path.join(f.sourceRoot, "patches", "break.patch"), patch);
  // A link that stays in the source is followed.
  await symlink("break.patch", path.join(f.sourceRoot, "patches", "inside.patch"));
  // What Genesis's fix add reads at the path it is given, while it runs.
  const given = [];
  const fixAdd = f.fake.passRun.fixAdd;
  f.fake.passRun.fixAdd = async (context, input) => {
    given.push(input.breakPatch ? await readFile(input.breakPatch, "utf8") : null);
    return fixAdd(context, input);
  };

  const harness = await f.run(["fix", "add", "The total test waits a second", "--test", "tests/total.test.js", "--kind", "harness"]);
  const coverage = await f.run(["fix", "add", "Totals are untested", "--test", "tests/total.test.js", "--kind=coverage", "--break", "patches/break.patch"]);
  await f.run(["fix", "add", "Totals are untested", "--test", "tests/total.test.js", "--break=./patches/inside.patch", "--kind", "coverage"]);
  await f.run(["fix", "add", "A blank total", "--test", "tests/total.test.js", "--kind", "behaviour"]);
  const inputs = f.fake.of("fixAdd");
  const breaks = inputs.map((input) => input.breakPatch).filter(Boolean);
  assert.deepEqual(inputs.map(({ breakPatch, ...input }) => input), [
    { summary: "The total test waits a second", tests: ["tests/total.test.js"], files: [], kind: "harness" },
    { summary: "Totals are untested", tests: ["tests/total.test.js"], files: [], kind: "coverage" },
    { summary: "Totals are untested", tests: ["tests/total.test.js"], files: [], kind: "coverage" },
    { summary: "A blank total", tests: ["tests/total.test.js"], files: [], kind: "behaviour" }
  ]);
  // Genesis reads the patch from Vibe64's own copy, never from the source the session can change meanwhile, and the
  // copy is gone once Genesis has answered.
  assert.deepEqual(given, [null, patch, patch, null]);
  assert.equal(breaks.length, 2);
  for (const file of breaks) {
    assert.ok(path.isAbsolute(file) && !file.startsWith(f.root), file);
    await assert.rejects(readFile(file), { code: "ENOENT" });
  }
  assert.match(harness.text, /^Finding 1 added, a harness fix\. Fix it in a commit of its own, then run vibe64-helper pass fix check 1 --commit <sha>: /u);
  assert.match(coverage.text, /^Finding 1 added, a coverage fix\./u);

  const outside = path.join(f.root, "outside.patch");
  await writeFile(outside, patch);
  await symlink(outside, path.join(f.sourceRoot, "patches", "out.patch"));
  for (const [args, code] of [
    [["--kind", "coverage"], "vibe64_pass_command_break_required"],
    [["--kind", "harness", "--break", "patches/break.patch"], "vibe64_pass_command_break_unread"],
    [["--break", "patches/break.patch"], "vibe64_pass_command_break_unread"],
    [["--kind", "regression"], "vibe64_pass_command_kind_invalid"],
    [["--kind"], "vibe64_pass_command_option_value_missing"],
    [["--kind", "coverage", "--break", "../outside.patch"], "vibe64_pass_command_path_invalid"],
    [["--kind", "coverage", "--break", outside], "vibe64_pass_command_path_invalid"],
    [["--kind", "coverage", "--break", "patches/out.patch"], "vibe64_path_outside_root"],
    [["--kind", "coverage", "--break", "patches/missing.patch"], "vibe64_pass_fix_break_unreadable"],
    [["--kind", "coverage", "--break", "patches"], "vibe64_pass_fix_break_unreadable"]
  ]) {
    await assert.rejects(f.run(["fix", "add", "Totals are untested", "--test", "tests/total.test.js", ...args]), { code }, args.join(" "));
  }
  assert.equal(f.fake.of("fixAdd").length, 4, "Genesis is never asked for a refused kind or break");

  // Genesis's own refusal of the break reaches the AI as it is.
  f.fake.refuse.fixAdd = refusal("PASS_FIX_BREAK_TOUCHES_TESTS", "The break changes tests/total.test.js, a named test.");
  await assert.rejects(f.run(["fix", "add", "Totals are untested", "--test", "tests/total.test.js", "--kind", "coverage", "--break", "patches/break.patch"]),
    { code: "PASS_FIX_BREAK_TOUCHES_TESTS", statusCode: 409, message: "The break changes tests/total.test.js, a named test." });
});

test("fix check refuses a finding of a kind Vibe64 doesn't know before running anything; one of no kind, or behaviour, checks as before", async (t) => {
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [
    { n: 1, summary: "Totals are untested", tests: ["tests/form.test.js"], kind: "coverage", state: "open" },
    { n: 2, summary: "The form test waits a second", tests: ["tests/form.test.js"], kind: "regression", state: "open" },
    { ...BLANK_NAME, n: 3, kind: "behaviour" }
  ] });
  const [parent, fix] = await commits(f, [
    { message: "Before the fix", files: { "src/form.js": "export const form = { name: 'optional' };\n", "tests/form.test.js": "// a blank name is refused\n" } },
    { message: "Refuse a blank name", files: { "src/form.js": "export const form = { name: 'required' };\n" } }
  ]);
  run.startCommit = parent;
  const runner = formRunner();
  const checks = { checkRunner: runner, checkStack: async () => STACK };
  for (const [n, kind] of [[2, "regression"]]) {
    await assert.rejects(f.run(["fix", "check", String(n), "--commit", fix], checks), (error) => {
      assert.equal(error.code, "vibe64_pass_fix_kind_unsupported");
      assert.equal(error.statusCode, 409);
      assert.equal(error.message, `Finding ${n} is a ${kind} fix: Vibe64 can't prove ${kind} fixes yet. ` +
        "Prove it once it can, or dismiss it with its reason (vibe64-helper pass fix dismiss).");
      return true;
    });
  }
  assert.equal(runner.runs.length, 0, "nothing ran");
  assert.equal(f.fake.of("fixCheck").length, 0);
  assert.match((await f.run(["status"])).text, /\nFinding 1 \(open, coverage\): .*\nFinding 2 \(open, regression\): .*\nFinding 3 \(open\): /u);
  const checked = await f.run(["fix", "check", "3", "--commit", fix], checks);
  assert.equal(runner.runs.length, 2);
  assert.equal(f.fake.of("fixCheck")[0].n, 3);
  assert.match(checked.text, /^Finding 3 at [0-9a-f]{12}: proven\./u);
});

// F69, 27 Dec 2026 (the contract's addendum 1): a coverage fix is a test for behaviour that already held, proven on HEAD:
// red with the finding's recorded break laid on, green without it, both with their per-test results and the break's
// digest for Genesis. A break that touches one of its tests, or no longer applies to HEAD, is refused before any run.
const REQUIRED = "export const form = { name: 'required' };\n";
const OPTIONAL = "export const form = { name: 'optional' };\n";
/** A one-line change of `file` as `git diff` writes it. */
const breakOf = (file, from, to) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${from}+${to}`;
const digest = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const FORM_TEST = "tests/form.test.js > tests/form.test.js refuses a blank name";

/**
 * A session whose run's one commit adds a test for a blank name, which src/form.js already refused (REQUIRED), and its
 * coverage finding, added through the AI's command with `patch` as its break (so Vibe64 keeps its copy) and recorded as
 * Genesis records it. Answers the fixture, the commits and the break.
 */
async function coverageFixture(t, patch, files = {}) {
  const run = { ...RUN };
  const f = await fixture(t, { run });
  const [start, fix] = await commits(f, [
    { message: "Refuse a blank name", files: { "src/form.js": REQUIRED, "tests/helpers.js": "// helpers\n", ...files } },
    { message: "Test the blank name", files: { "tests/form.test.js": "// a blank name is refused\n" } }
  ]);
  run.startCommit = start;
  await mkdir(path.join(f.sourceRoot, "patches"), { recursive: true });
  await writeFile(path.join(f.sourceRoot, "patches", "break.patch"), patch);
  const added = await f.run(["fix", "add", "Blank names are untested", "--test", "tests/form.test.js", "--kind", "coverage", "--break", "patches/break.patch"]);
  const broken = { sha256: digest(patch), files: ["src/form.js"] };
  f.fake.state.findings.push({ n: added.pass.n, summary: "Blank names are untested", tests: ["tests/form.test.js"], kind: "coverage", state: "open", break: broken });
  return { f, fix, broken, checks: (runner) => ({ checkRunner: runner, checkStack: async () => STACK }) };
}

test("fix check proves a coverage fix on HEAD: red with its recorded break laid on, green without it, with per-test results and the break's digest", async (t) => {
  const { f, fix, broken, checks } = await coverageFixture(t, breakOf("src/form.js", REQUIRED, OPTIONAL));
  const runner = formRunner();
  const checked = await f.run(["fix", "check", "1", "--commit", fix], checks(runner));
  // Green on a worktree of HEAD, then red on one of HEAD with the break: both beside the source, removed after.
  assert.deepEqual(runner.runs.map(({ red, files, form }) => ({ red, files, form: form.includes("required") })), [
    { red: false, files: ["tests/form.test.js"], form: true },
    { red: true, files: ["tests/form.test.js"], form: false }
  ]);
  for (const ran of runner.runs) assert.notEqual(ran.cwd, f.sourceRoot);
  assert.equal(worktrees(f.sourceRoot), 1);
  const at = `coverage-on-head on HEAD ${fix.slice(0, 12)}`;
  const red = { exit: 1, ref: `red-7 ran unit: node --test ${at} with finding 1's break` };
  const green = { exit: 0, ref: `green-7 ran unit: node --test ${at}` };
  const results = {
    red: { runner: "node --test", passed: 0, failed: 1, skipped: 0, failing: [FORM_TEST], tests: [FORM_TEST] },
    green: { runner: "node --test", passed: 1, failed: 0, skipped: 0, failing: [], tests: [FORM_TEST] },
    break: broken.sha256
  };
  assert.deepEqual(f.fake.of("fixCheck"), [{ n: 1, commit: fix, red, green, results }]);
  assert.equal(checked.text, `Finding 1 at ${fix.slice(0, 12)}: proven. On the session's HEAD (${fix.slice(0, 12)}) with its break its ` +
    `tests exited 1 (${red.ref}); without it, 0 (${green.ref}).`);
});

test("fix check refuses a coverage fix whose break no longer applies to HEAD, saying what Git said, before any run", async (t) => {
  const { f, fix, checks } = await coverageFixture(t, breakOf("src/form.js", "export const form = { name: 'mandatory' };\n", OPTIONAL));
  const runner = formRunner();
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], checks(runner)), (error) => {
    assert.equal(error.code, "vibe64_pass_fix_break_stale");
    assert.match(error.message, /^Finding 1: the recorded break no longer applies to HEAD: error: patch failed: src\/form\.js:1; .*; record a new break\.$/u);
    return true;
  });
  assert.equal(runner.runs.length, 0, "nothing ran");
  assert.equal(f.fake.of("fixCheck").length, 0);
  assert.equal(worktrees(f.sourceRoot), 1);

  // A finding whose break Vibe64 holds no copy of (added before Vibe64 kept them) is refused too, before any run.
  f.fake.state.findings[0].break = { sha256: digest("another patch"), files: ["src/form.js"] };
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], checks(runner)), { code: "vibe64_pass_fix_break_unkept" });
  assert.equal(runner.runs.length, 0);
});

test("fix check refuses a coverage fix whose break changes one of its named tests, before any run", async (t) => {
  const file = "tests/form.test.js";
  const touching = `${breakOf("src/form.js", REQUIRED, OPTIONAL)}${breakOf(file, "// a blank name is refused\n", "// gone\n")}`;
  const { f, fix, checks } = await coverageFixture(t, touching);
  const runner = formRunner();
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], checks(runner)), (error) => {
    assert.equal(error.code, "vibe64_pass_fix_break_touches_tests");
    assert.equal(error.message, `Finding 1: the recorded break changes ${file}, of the tests: a break changes only the source the ` +
      "tests protect; record a new break.");
    return true;
  });
  assert.equal(runner.runs.length, 0, "nothing ran");
  assert.equal(f.fake.of("fixCheck").length, 0);
});

// F81, 27 Dec 2026: a file under a Stack test location that none of the finding's tests is can be the code they protect
// (a project's proof scripts, under a folder its Stack lists as a test location, which its tests check), so its break
// may change it: proven like any other, red with it, green without.
test("fix check proves a coverage fix whose break changes a file under a test location that none of its tests is", async (t) => {
  const helper = "tests/helpers.js";
  const { f, fix, broken, checks } = await coverageFixture(t, breakOf(helper, "// helpers\n", "// gone\n"));
  const runner = formRunner({ passing: async (form, cwd) => (await readFile(path.join(cwd, helper), "utf8")).includes("helpers") });
  const checked = await f.run(["fix", "check", "1", "--commit", fix], checks(runner));
  assert.deepEqual(runner.runs.map(({ red, files }) => ({ red, files })), [
    { red: false, files: ["tests/form.test.js"] },
    { red: true, files: ["tests/form.test.js"] }
  ]);
  const [sent] = f.fake.of("fixCheck");
  assert.deepEqual([sent.red.exit, sent.green.exit, sent.results.break], [1, 0, broken.sha256]);
  assert.deepEqual([sent.results.red.failing, sent.results.green.failing], [[FORM_TEST], []]);
  assert.match(checked.text, new RegExp(`^Finding 1 at ${fix.slice(0, 12)}: proven\\.`, "u"));
});

test("fix check gives Genesis a coverage fix's red run whose tests still pass with the break, which Genesis refuses as not red", async (t) => {
  const other = "export const other = 1;\n";
  const { f, fix, checks } = await coverageFixture(t, breakOf("src/other.js", other, "export const other = 2;\n"), { "src/other.js": other });
  f.fake.refuse.fixCheck = refusal("PASS_FIX_NOT_RED", "The finding's tests passed on the fix with its break applied (1 passed, none failed).");
  const runner = formRunner();
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], checks(runner)),
    { code: "PASS_FIX_NOT_RED", statusCode: 409, message: "The finding's tests passed on the fix with its break applied (1 passed, none failed)." });
  assert.deepEqual(runner.runs.map(({ red }) => red), [false, true]);
  const [sent] = f.fake.of("fixCheck");
  assert.equal(sent.red.exit, 0);
  assert.deepEqual([sent.results.red.passed, sent.results.red.failed], [1, 0], "the per-test results Genesis judges show no test failed");
  assert.equal(f.changes.length, 1, "only the finding's fix add changed the pass");
});

// F69, 27 Dec 2026: a harness fix changes how tests run, never what they prove: its tests pass on the fix's parent as it
// stands and on HEAD, the same tests, and Genesis gets both runs' tests, counts and times (passProof.js proveHarness).
async function harnessFixture(t) {
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [
    { n: 1, summary: "The form test waits a second", tests: ["tests/form.test.js"], kind: "harness", state: "open" }
  ] });
  const [start, parent, fix] = await commits(f, [
    { message: "Start", files: { "src/form.js": OPTIONAL, "tests/form.test.js": "// a blank name is refused\n", "tests/helpers.js": "// waits\n" } },
    { message: "Refuse a blank name", files: { "src/form.js": REQUIRED } },
    { message: "Wait for nothing", files: { "tests/helpers.js": "// waits for nothing\n" } }
  ]);
  run.startCommit = start;
  return { f, parent, fix, checks: (runner) => ({ checkRunner: runner, checkStack: async () => STACK }) };
}

test("fix check proves a harness fix: green on the fix's parent and on HEAD, the same tests, given to Genesis with their counts and times", async (t) => {
  const { f, parent, fix, checks } = await harnessFixture(t);
  const runner = formRunner();
  const checked = await f.run(["fix", "check", "1", "--commit", fix], checks(runner));
  assert.deepEqual(runner.runs.map(({ red, files, cwd }) => ({ red, files, inSource: cwd === f.sourceRoot })), [
    { red: false, files: ["tests/form.test.js"], inSource: false },
    { red: false, files: ["tests/form.test.js"], inSource: false }
  ]);
  assert.equal(worktrees(f.sourceRoot), 1);
  const [sent] = f.fake.of("fixCheck");
  const before = { exit: 0, ref: `green-7 ran unit: node --test harness on ${parent.slice(0, 12)}` };
  const after = { exit: 0, ref: `green-7 ran unit: node --test harness on HEAD ${fix.slice(0, 12)}` };
  assert.deepEqual({ ...sent, results: undefined }, { n: 1, commit: fix, red: before, green: after, results: undefined });
  for (const side of ["before", "after"]) {
    const { durationMs, ...counts } = sent.results[side];
    assert.ok(Number.isInteger(durationMs) && durationMs >= 0, side);
    assert.deepEqual(counts, { runner: "node --test", passed: 1, failed: 0, skipped: 0, failing: [], tests: [FORM_TEST] }, side);
  }
  assert.equal(checked.text, `Finding 1 at ${fix.slice(0, 12)}: proven. On the fix's parent (${parent.slice(0, 12)}) its tests exited 0 ` +
    `(${before.ref}); on the session's HEAD (${fix.slice(0, 12)}), 0 (${after.ref}).`);
});

test("fix check refuses a harness fix whose tests pass on the fix's parent but fail on HEAD, sending Genesis nothing", async (t) => {
  const { f, fix, checks } = await harnessFixture(t);
  // The first run, on the fix's parent, passes; the second, on HEAD, fails.
  const runner = formRunner({ passing: () => runner.runs.length === 1 });
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], checks(runner)), (error) => {
    assert.equal(error.code, "vibe64_pass_fix_not_green");
    assert.match(error.message, /^Finding 1: on HEAD, the tests don't pass: .*; a harness fix's tests pass before it and after it: make them pass, commit, and check again\.$/u);
    return true;
  });
  assert.equal(runner.runs.length, 2);
  assert.equal(f.fake.of("fixCheck").length, 0);
});

test("Genesis's refusals reach the AI with their PASS_ code and message", async (t) => {
  const f = await fixture(t, {
    unread: ["src/a.js"],
    refuse: { tick: refusal("PASS_NOT_IN_LEDGER", "src/a.js is not on the review pass's ledger."), fixDismiss: refusal("PASS_FINDING_UNKNOWN", "This run has no finding 9.") }
  });
  f.reads.set("src/a.js", [whole(4, 1)]);
  await assert.rejects(f.run(["tick", "src/a.js"]), { code: "PASS_NOT_IN_LEDGER", statusCode: 409, message: "src/a.js is not on the review pass's ledger." });
  await assert.rejects(f.run(["fix", "dismiss", "9", "--reason", "gone"]), { code: "PASS_FINDING_UNKNOWN", statusCode: 409, message: "This run has no finding 9." });
  assert.equal(f.changes.length, 0, "a refusal changes nothing");
  // No open run: a tick says how to open one.
  const none = await fixture(t, { run: null });
  await assert.rejects(none.run(["tick"]), { code: "vibe64_pass_run_none" });
  assert.equal((await none.run(["status"])).text, "No pass is running in this session.");
});

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();
const STACK = { verification: [{ label: "unit", argv: ["node", "--test"] }], testFiles: [], scripts: {}, browserSuites: [] };

/**
 * A check runner that passes once form.js, in the folder it runs in, says required (or `passing`, given form.js's text and
 * the folder, says so); each run's folder, side and command
 * kept, with what that folder holds of tests/form.test.js and whether it holds the untracked src/scratch.js.
 */
function formRunner({ passing = (form) => form.includes("required") } = {}) {
  const runs = [];
  return {
    runs,
    async runNamedFiles({ argv, cwd, red, files }) {
      const form = await readFile(path.join(cwd, "src", "form.js"), "utf8");
      const tests = await readFile(path.join(cwd, "tests", "form.test.js"), "utf8").catch(() => null);
      const scratch = await readFile(path.join(cwd, "src", "scratch.js")).then(() => true, () => false);
      runs.push({ cwd, red, files, form, argv, tests, scratch });
      const passes = await passing(form, cwd);
      // Each part's runner prints its own report (THREE_RUNNERS: test:client is vitest, test:e2e Playwright).
      const words = argv.join(" ");
      const runner = /test:client|vitest/u.test(words) ? "vitest" : /test:e2e|playwright/u.test(words) ? "playwright" : "node";
      return { command: [...argv, ...files].join(" "), counts: { pass: passes ? 1 : 0, fail: passes ? 0 : 1 }, exit: passes ? 0 : 1, runId: red ? "red-7" : "green-7",
        output: testRunOutput({ files, passes, runner }) };
    },
    async runWhole() {
      return { command: "verify", counts: { pass: 1, fail: 0 }, exit: 0, runId: "whole" };
    }
  };
}

/**
 * A session's source with commits as `steps` make them, each `{ files: { path: text }, message }`, and its commits in
 * order.
 */
async function commits(f, steps) {
  git(f.sourceRoot, "init", "-q");
  const made = [];
  for (const { files, message } of steps) {
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(f.sourceRoot, file)), { recursive: true });
      await writeFile(path.join(f.sourceRoot, file), text);
    }
    git(f.sourceRoot, "add", "-A");
    git(f.sourceRoot, "commit", "-qm", message);
    made.push(git(f.sourceRoot, "rev-parse", "HEAD"));
  }
  return made;
}

const BLANK_NAME = { n: 1, summary: "A blank name is accepted", tests: ["tests/form.test.js"], state: "open" };
const worktrees = (root) => git(root, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length;

// F55, 27 Dec 2026: a fix check runs on the session's current tree, green on HEAD and red on HEAD with the fix commit's
// other changes reverted, so a later fix of the run that every test needs counts on both sides. Each ref names the mode
// and the commits it ran on.
const onHead = (head, fix) => ({ green: `current-tree on HEAD ${head.slice(0, 12)}`, red: `current-tree on HEAD ${head.slice(0, 12)} with ${fix.slice(0, 12)} reverted` });

test("fix check runs the finding's tests green on a worktree of HEAD and red on HEAD with the fix reverted, and gives Genesis both", async (t) => {
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [BLANK_NAME] });
  const [parent, fix] = await commits(f, [
    { message: "Before the fix", files: { "src/form.js": "export const form = { name: 'optional' };\n", "tests/form.test.js": "// a blank name is refused\n" } },
    { message: "Refuse a blank name", files: { "src/form.js": "export const form = { name: 'required' };\n" } }
  ]);
  run.startCommit = parent;
  // An untracked file of the session's tree is not the fix's: it reaches neither run.
  await writeFile(path.join(f.sourceRoot, "src", "scratch.js"), "// not committed\n");
  const runner = formRunner();
  const checks = { checkRunner: runner, checkStack: async () => STACK };

  const checked = await f.run(["fix", "check", "1", "--commit", fix.slice(0, 10)], checks);
  // Green on a worktree of HEAD (here the fix) first, then red on one of HEAD with the fix reverted; both beside the
  // source, removed after.
  assert.deepEqual(runner.runs.map(({ red, files, form, scratch }) => ({ red, files, form: form.includes("required"), scratch })), [
    { red: false, files: ["tests/form.test.js"], form: true, scratch: false },
    { red: true, files: ["tests/form.test.js"], form: false, scratch: false }
  ]);
  for (const ran of runner.runs) assert.notEqual(ran.cwd, f.sourceRoot);
  assert.equal(worktrees(f.sourceRoot), 1);
  const at = onHead(fix, fix);
  assert.deepEqual(f.fake.of("fixCheck"), [{
    n: 1, commit: fix, red: { exit: 1, ref: `red-7 ran unit: node --test ${at.red}` }, green: { exit: 0, ref: `green-7 ran unit: node --test ${at.green}` }
  }]);
  assert.equal(checked.text, `Finding 1 at ${fix.slice(0, 12)}: proven. On the session's HEAD (${fix.slice(0, 12)}) with the fix reverted its tests ` +
    `exited 1 (red-7 ran unit: node --test ${at.red}); on HEAD, 0 (green-7 ran unit: node --test ${at.green}).`);
  assert.equal(checked.pass.mode, "current-tree");
  assert.equal(checked.pass.head, fix);
  assert.equal(f.changes.length, 1);

  // Genesis judges the evidence: its refusal passes through as it is.
  f.fake.refuse.fixCheck = refusal("PASS_FIX_NOT_RED", "Finding 1's tests pass before the fix too.");
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], { ...checks, checkRunner: formRunner() }),
    { code: "PASS_FIX_NOT_RED", statusCode: 409, message: "Finding 1's tests pass before the fix too." });
  assert.equal(f.changes.length, 1, "a refusal changes nothing");
});

test("fix check runs a test file the fix itself adds on HEAD with the fix reverted, where it fails, the tests as HEAD holds them", async (t) => {
  const finding = { ...BLANK_NAME, tests: ["tests/form.test.js", "tests/name.test.js"] };
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [finding] });
  const [start, , fix] = await commits(f, [
    { message: "Start", files: { "src/form.js": "export const form = {};\n" } },
    { message: "Before the fix", files: { "src/form.js": "export const form = { name: 'optional' };\n", "tests/form.test.js": "// old\n" } },
    { message: "Refuse a blank name", files: {
      "src/form.js": "export const form = { name: 'required' };\n", "tests/form.test.js": "// at the fix\n", "tests/name.test.js": "// new\n"
    } }
  ]);
  run.startCommit = start;
  const runner = formRunner();
  const checked = await f.run(["fix", "check", "1", "--commit", fix], { checkRunner: runner, checkStack: async () => STACK });
  // The red run gets HEAD's tests, tests/name.test.js, which the fix adds, among them: only the fix's other changes go.
  assert.deepEqual(runner.runs.map(({ red, files, tests }) => ({ red, files, tests })), [
    { red: false, files: ["tests/form.test.js", "tests/name.test.js"], tests: "// at the fix\n" },
    { red: true, files: ["tests/form.test.js", "tests/name.test.js"], tests: "// at the fix\n" }
  ]);
  const at = onHead(fix, fix);
  assert.deepEqual(f.fake.of("fixCheck"), [{
    n: 1, commit: fix, red: { exit: 1, ref: `red-7 ran unit: node --test ${at.red}` }, green: { exit: 0, ref: `green-7 ran unit: node --test ${at.green}` }
  }]);
  assert.match(checked.text, /: proven\./u);
});

// 26 Dec 2026, the operator: from 23 Dec a Verification part that lints (bare `eslint`) took any named files, and a
// Stack listing `lint` before its tests gave a fix check's files to it: its red run "passed" (the proof refused, "red
// run exited 0") and its green run proved findings whose tests never ran. A proof's runs are a test runner's alone.
const LINT_FIRST = { ...STACK, verification: [{ label: "lint", argv: ["eslint"] }, ...STACK.verification] };

/** formRunner, where a lint (eslint) passes whatever the form says, as a lint of passing code does. */
function lintFirstRunner() {
  const runner = formRunner();
  const run = runner.runNamedFiles;
  runner.runNamedFiles = async (request) => {
    if (request.argv[0] !== "eslint") return run(request);
    runner.runs.push({ ...request, lint: true });
    return { command: [...request.argv, ...request.files].join(" "), counts: null, exit: 0, runId: "lint-1" };
  };
  return runner;
}

test("fix check's red and green run the tests with the Verification's test runner, never a lint part listed before it", async (t) => {
  const finding = { ...BLANK_NAME, tests: ["tests/form.test.js", "tests/name.test.js"] };
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [finding] });
  const [start, , fix] = await commits(f, [
    { message: "Start", files: { "src/form.js": "export const form = {};\n" } },
    { message: "Before the fix", files: { "src/form.js": "export const form = { name: 'optional' };\n", "tests/form.test.js": "// old\n" } },
    { message: "Refuse a blank name", files: {
      "src/form.js": "export const form = { name: 'required' };\n", "tests/form.test.js": "// at the fix\n", "tests/name.test.js": "// new\n"
    } }
  ]);
  run.startCommit = start;
  const runner = lintFirstRunner();
  await f.run(["fix", "check", "1", "--commit", fix], { checkRunner: runner, checkStack: async () => LINT_FIRST });
  // Green runs both files, the one new on the fix included, with node --test; red runs them on HEAD with the fix
  // reverted with node --test, and fails there.
  assert.deepEqual(runner.runs.map(({ red, files, argv, lint = false }) => ({ red, files, argv, lint })), [
    { red: false, files: ["tests/form.test.js", "tests/name.test.js"], argv: ["node", "--test"], lint: false },
    { red: true, files: ["tests/form.test.js", "tests/name.test.js"], argv: ["node", "--test"], lint: false }
  ]);
  // Each reference names the runner and part it ran with.
  const at = onHead(fix, fix);
  assert.deepEqual(f.fake.of("fixCheck"), [{
    n: 1,
    commit: fix,
    red: { exit: 1, ref: `red-7 ran unit: node --test ${at.red}` },
    green: { exit: 0, ref: `green-7 ran unit: node --test ${at.green}` }
  }]);
});

test("fix check refuses by name a test file only a lint part would take: no lint stands for its run", async (t) => {
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [BLANK_NAME] });
  const [parent, fix] = await commits(f, [
    { message: "Before the fix", files: { "src/form.js": "export const form = { name: 'optional' };\n", "tests/form.test.js": "// test\n" } },
    { message: "Refuse a blank name", files: { "src/form.js": "export const form = { name: 'required' };\n" } }
  ]);
  run.startCommit = parent;
  const runner = lintFirstRunner();
  const lintOnly = { ...STACK, verification: [{ label: "lint", argv: ["eslint"] }] };
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], { checkRunner: runner, checkStack: async () => lintOnly }),
    { code: "vibe64_pass_fix_check_unrun", message: /^Finding 1's tests ran nothing: no part of the Verification runs tests\/form\.test\.js as tests: lint only lints/u });
  assert.deepEqual(runner.runs, []);
  assert.equal(f.fake.of("fixCheck").length, 0);
});

// 26 Dec 2026, a project's Quality pass: after its proofs ran test runners only, its fix checks gave Playwright specs and
// Vitest files to `npm test`, the first Verification part, whose runner lists nothing of its own, so it took them; Node
// failed each spec in half a second and every green failed. A named file goes to the part that owns it: a spec to the
// part whose Playwright config's testDir holds it, a Vitest file to the part whose config includes it, the rest to Node.
const THREE_RUNNERS = {
  verification: [
    { label: "node tests", argv: ["npm", "test"] },
    { label: "client tests", argv: ["npm", "run", "test:client"], include: ["tests/client/**/*.vitest.js"] },
    { label: "browser tests", argv: ["npm", "run", "test:e2e"], testDir: "tests/e2e" }
  ],
  testFiles: [],
  scripts: { test: "node --test", "test:client": "vitest run", "test:e2e": "playwright test" },
  browserSuites: []
};
const THREE_FILES = ["tests/form.test.js", "tests/client/form.vitest.js", "tests/e2e/form.spec.js"];

test("fix check runs each named file with the Verification part that owns it: a spec with Playwright, a Vitest file with Vitest, the rest with Node", async (t) => {
  const finding = { ...BLANK_NAME, tests: THREE_FILES };
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [finding] });
  const tests = Object.fromEntries(THREE_FILES.map((file) => [file, "// a blank name is refused\n"]));
  const [parent, fix] = await commits(f, [
    { message: "Before the fix", files: { "src/form.js": "export const form = { name: 'optional' };\n", ...tests } },
    { message: "Refuse a blank name", files: { "src/form.js": "export const form = { name: 'required' };\n" } }
  ]);
  run.startCommit = parent;
  const runner = Object.assign(formRunner(), { runsBrowserChecks: async () => true });
  await f.run(["fix", "check", "1", "--commit", fix], { checkRunner: runner, checkStack: async () => THREE_RUNNERS });
  // Three groups, each with its own runner, green on HEAD and red on HEAD with the fix reverted.
  const groups = [
    { files: ["tests/form.test.js"], argv: ["npm", "test"] },
    { files: ["tests/client/form.vitest.js"], argv: ["npm", "run", "test:client"] },
    { files: ["tests/e2e/form.spec.js"], argv: ["npm", "run", "test:e2e"] }
  ];
  assert.deepEqual(runner.runs.map(({ red, files, argv }) => ({ red, files, argv })),
    [...groups.map((group) => ({ red: false, ...group })), ...groups.map((group) => ({ red: true, ...group }))]);
  const ran = "node tests: node --test; client tests: vitest; browser tests: playwright test";
  const at = onHead(fix, fix);
  assert.deepEqual(f.fake.of("fixCheck"), [{
    n: 1, commit: fix, red: { exit: 1, ref: `red-7 red-7 red-7 ran ${ran} ${at.red}` }, green: { exit: 0, ref: `green-7 green-7 green-7 ran ${ran} ${at.green}` }
  }]);

  // A host that runs no browser checks runs none of them: the spec is refused by name, never given to Node.
  const noBrowser = formRunner();
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], { checkRunner: noBrowser, checkStack: async () => THREE_RUNNERS }),
    { code: "vibe64_pass_fix_check_unrun", message: /tests\/e2e\/form\.spec\.js is a test of the browser part `browser tests`/u });
  assert.deepEqual(noBrowser.runs, []);
});

// F61, 27 Dec 2026: where a fix check's browser spec runs, so a cap on browser runs lands on the path they take. A spec
// and a node test are two groups, the spec's with its browser part alone, asked of the host as a proof's runs; the
// host is asked once whether it runs browser checks. One that runs none refuses the whole check by name, the node test too.
const SPEC_AND_NODE = { ...THREE_RUNNERS, verification: [THREE_RUNNERS.verification[0], THREE_RUNNERS.verification[2]] };
const SPEC_FILES = ["tests/form.test.js", "tests/e2e/form.spec.js"];

/** formRunner, keeping each request's label and proof mark, and how often it was asked whether it runs browser checks. */
function browserGateRunner(runsBrowser) {
  const runner = formRunner();
  const run = runner.runNamedFiles;
  runner.asked = 0;
  runner.requests = [];
  runner.runNamedFiles = (request) => {
    runner.requests.push({ label: request.label, proof: request.proof, red: request.red, files: request.files });
    return run(request);
  };
  if (runsBrowser !== undefined) {
    runner.runsBrowserChecks = async () => {
      runner.asked += 1;
      return runsBrowser;
    };
  }
  return runner;
}

test("fix check of a spec and a node test on a host that runs browser checks: two groups, the spec with its browser part alone", async (t) => {
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [{ ...BLANK_NAME, tests: SPEC_FILES }] });
  const [parent, fix] = await commits(f, [
    { message: "Before the fix", files: { "src/form.js": "export const form = { name: 'optional' };\n", ...Object.fromEntries(SPEC_FILES.map((file) => [file, "// test\n"])) } },
    { message: "Refuse a blank name", files: { "src/form.js": "export const form = { name: 'required' };\n" } }
  ]);
  run.startCommit = parent;
  const runner = browserGateRunner(true);
  await f.run(["fix", "check", "1", "--commit", fix], { checkRunner: runner, checkStack: async () => SPEC_AND_NODE });
  const groups = [{ label: "node tests", files: ["tests/form.test.js"] }, { label: "browser tests", files: ["tests/e2e/form.spec.js"] }];
  assert.deepEqual(runner.requests, [...groups.map((group) => ({ ...group, proof: true, red: false })), ...groups.map((group) => ({ ...group, proof: true, red: true }))]);
  assert.equal(runner.asked, 1, "asked once, for the proof's one green tree");
  assert.equal(f.fake.of("fixCheck").length, 1);

  // A host that runs none: the whole check is refused, naming the spec's part and how to prove each file, and nothing runs.
  const closed = browserGateRunner(false);
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], { checkRunner: closed, checkStack: async () => SPEC_AND_NODE }), (error) => {
    assert.equal(error.code, "vibe64_pass_fix_check_unrun");
    assert.match(error.message, /tests\/e2e\/form\.spec\.js is a test of the browser part `browser tests`, which runs only where the host runs browser checks, and this host runs none now\./u);
    assert.match(error.message, /vibe64-helper playwright test tests\/e2e\/form\.spec\.js.*, and tests\/form\.test\.js with `vibe64-helper check`/u);
    return true;
  });
  assert.deepEqual(closed.requests, [], "the node test doesn't run either");
  assert.equal(closed.asked, 1);
  // A host runner with no runsBrowserChecks is one that runs none.
  const silent = browserGateRunner();
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], { checkRunner: silent, checkStack: async () => SPEC_AND_NODE }),
    { code: "vibe64_pass_fix_check_unrun", message: /is a test of the browser part `browser tests`/u });
  assert.deepEqual(silent.requests, []);
});

// A browser part whose runner is the project's own (listed with its options) and whose Playwright config names no testDir
// owns no spec: nothing marks the spec a browser test, so the host is never asked whether it runs browser checks, and
// each part is asked in turn until the host's listing names it.
test("fix check of a spec no part owns goes to each part in turn, by the host's listings, never asking whether it runs browser checks", async (t) => {
  const spec = "tests/e2e/form.spec.js";
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [{ ...BLANK_NAME, tests: [spec] }] });
  const [parent, fix] = await commits(f, [
    { message: "Before the fix", files: { "src/form.js": "export const form = { name: 'optional' };\n", [spec]: "// test\n" } },
    { message: "Refuse a blank name", files: { "src/form.js": "export const form = { name: 'required' };\n" } }
  ]);
  run.startCommit = parent;
  const own = {
    verification: [{ label: "application", argv: ["npm", "run", "verify"] }, { label: "browser", argv: ["npm", "run", "verify:browser"] }],
    testFiles: [
      { label: "application", argv: ["node", "tooling/tests.mjs"], listWith: ["--list"] },
      { label: "browser", argv: ["node", "tooling/tests.mjs", "--browser"], listWith: ["--list"] }
    ],
    scripts: { verify: "node tooling/tests.mjs", "verify:browser": "node tooling/tests.mjs --browser" },
    browserSuites: []
  };
  // The host lists the spec only under browser, as its listing would, and refuses it elsewhere saying it lists none.
  const runner = browserGateRunner(false);
  const run0 = runner.runNamedFiles;
  runner.runNamedFiles = (request) => (request.label === "browser" ? run0(request)
    : (runner.requests.push({ label: request.label, refused: true }), { refusal: { reason: `${request.files.join(", ")} is not a file of ${request.label}`, fix: "", listed: [] } }));
  await f.run(["fix", "check", "1", "--commit", fix], { checkRunner: runner, checkStack: async () => own });
  assert.equal(runner.asked, 0, "no browser file, so no question");
  assert.deepEqual(runner.requests, [
    { label: "application", refused: true }, { label: "browser", proof: true, red: false, files: [spec] },
    { label: "application", refused: true }, { label: "browser", proof: true, red: true, files: [spec] }
  ]);
});

test("fix check refuses by name a file no Verification part owns, and one two parts own", async (t) => {
  const stray = "tests/server/form.test.js";
  const files = ["tests/client/form.vitest.js", "tests/e2e/form.spec.js", stray];
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [{ ...BLANK_NAME, tests: files }] });
  const [parent, fix] = await commits(f, [
    { message: "Before the fix", files: { "src/form.js": "export const form = { name: 'optional' };\n", ...Object.fromEntries(files.map((file) => [file, "// test\n"])) } },
    { message: "Refuse a blank name", files: { "src/form.js": "export const form = { name: 'required' };\n" } }
  ]);
  run.startCommit = parent;
  const runner = Object.assign(formRunner(), { runsBrowserChecks: async () => true });
  // Only Vitest and Playwright parts, each owning its own files: a Node test is neither's.
  const owned = { ...THREE_RUNNERS, verification: THREE_RUNNERS.verification.slice(1) };
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], { checkRunner: runner, checkStack: async () => owned }),
    { code: "vibe64_pass_fix_check_unrun", message: /no part of the Verification lists tests\/server\/form\.test\.js/u });
  // A Vitest config including every file under tests/ owns the spec too: refused, naming both parts, before any run.
  runner.runs.length = 0;
  const both = { ...owned, verification: owned.verification.map((part) => (part.include ? { ...part, include: ["tests/**/*.js"] } : part)) };
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], { checkRunner: runner, checkStack: async () => both }),
    { code: "vibe64_pass_fix_check_unrun", message: /tests\/e2e\/form\.spec\.js is a test file of both client tests and browser tests/u });
  assert.deepEqual(runner.runs, []);
});

test("fix check refuses a commit from before the run, or tests the fix doesn't hold: the session's tree proves nothing (scenario A)", async (t) => {
  const finding = { ...BLANK_NAME, tests: ["tests/new.test.js"] };
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [finding] });
  // An old commit made the change before the run began; the run starts at a later commit.
  const [, old, start] = await commits(f, [
    { message: "Start", files: { "src/form.js": "export const form = { name: 'optional' };\n" } },
    { message: "Refuse a blank name, long ago", files: { "src/form.js": "export const form = { name: 'required' };\n" } },
    { message: "The run starts here", files: { "README.md": "shop\n" } }
  ]);
  run.startCommit = start;
  // A new test, never committed: on the session's tree it passes, and it is new on any base.
  await mkdir(path.join(f.sourceRoot, "tests"), { recursive: true });
  await writeFile(path.join(f.sourceRoot, "tests", "new.test.js"), "// passes anywhere\n");
  const runner = formRunner();
  const checks = { checkRunner: runner, checkStack: async () => STACK };
  await assert.rejects(f.run(["fix", "check", "1", "--commit", old], checks), { code: "vibe64_pass_fix_commit_outside_run" });
  await assert.rejects(f.run(["fix", "check", "1", "--commit", start], checks), { code: "vibe64_pass_fix_commit_outside_run" });
  // A commit of the run that doesn't hold the test.
  await writeFile(path.join(f.sourceRoot, "src", "form.js"), "export const form = { name: 'required', trimmed: true };\n");
  git(f.sourceRoot, "commit", "-qam", "A later change");
  const later = git(f.sourceRoot, "rev-parse", "HEAD");
  await assert.rejects(f.run(["fix", "check", "1", "--commit", later], checks),
    { code: "vibe64_pass_fix_tests_missing", message: new RegExp(`^${later.slice(0, 12)} doesn't hold tests/new\\.test\\.js`, "u") });
  // A run that recorded no start commit proves nothing either.
  delete run.startCommit;
  await assert.rejects(f.run(["fix", "check", "1", "--commit", later], checks), { code: "vibe64_pass_fix_commit_outside_run" });
  assert.deepEqual(runner.runs, []);
  assert.equal(f.fake.of("fixCheck").length, 0);
});

test("fix check refuses while tracked files are changed, and routes both runs by HEAD's committed Stack (scenario B)", async (t) => {
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [BLANK_NAME] });
  const stackOf = (argv) => `${JSON.stringify({ ...STACK, verification: [{ label: "unit", argv }] })}\n`;
  const [parent, fix] = await commits(f, [
    { message: "Before the fix", files: {
      "src/form.js": "export const form = { name: 'optional' };\n", "tests/form.test.js": "// a blank name is refused\n",
      "genesis/stack.md": stackOf(["node", "--test"])
    } },
    { message: "Refuse a blank name", files: { "src/form.js": "export const form = { name: 'required' };\n" } },
    { message: "A later Stack", files: { "genesis/stack.md": stackOf(["node", "--test", "--later"]) } }
  ]);
  run.startCommit = parent;
  // The Stack as each run's folder holds it.
  const checkStack = async (root) => JSON.parse(await readFile(path.join(root, "genesis", "stack.md"), "utf8"));
  // An uncommitted Stack whose command runs differently in each folder: refused, nothing runs.
  await writeFile(path.join(f.sourceRoot, "genesis", "stack.md"), stackOf(["sh", "-c", "test -f src/marker"]));
  const refusedRunner = formRunner();
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], { checkRunner: refusedRunner, checkStack }),
    { code: "vibe64_pass_fix_tree_dirty", message: /genesis\/stack\.md/u });
  assert.deepEqual(refusedRunner.runs, []);
  // A staged change is a change too.
  git(f.sourceRoot, "add", "genesis/stack.md");
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], { checkRunner: refusedRunner, checkStack }), { code: "vibe64_pass_fix_tree_dirty" });
  git(f.sourceRoot, "reset", "-q", "--hard");

  const runner = formRunner();
  await f.run(["fix", "check", "1", "--commit", fix], { checkRunner: runner, checkStack });
  // Both run as HEAD's committed Stack declares (F55: the later one, kept on the red side too), never an uncommitted one.
  const later = ["node", "--test", "--later"];
  assert.deepEqual(runner.runs.map(({ red, argv }) => ({ red, argv })), [{ red: false, argv: later }, { red: true, argv: later }]);
  assert.equal(f.fake.of("fixCheck").length, 1);
  assert.equal(worktrees(f.sourceRoot), 1);
});

// F55, 27 Dec 2026, a project's Data pass: finding 74's fix repaired a start-up error, so the test app started only from
// its commit on. Every finding fixed before it ran green at its own commit, where the app didn't start, and red at its
// parent, failing for that reason too: none could be proven. A fix check runs on the session's current tree.
/**
 * A check runner whose tests pass only where the app starts (src/boot.js, in the folder it runs in, says it boots) and
 * form.js says required; each run's folder, side, and what it held kept.
 */
function bootRunner() {
  const runs = [];
  return {
    runs,
    async runNamedFiles({ argv, cwd, red, files }) {
      const boots = (await readFile(path.join(cwd, "src", "boot.js"), "utf8")).includes("boots");
      const required = (await readFile(path.join(cwd, "src", "form.js"), "utf8")).includes("required");
      const tests = await readFile(path.join(cwd, "tests", "form.test.js"), "utf8").catch(() => null);
      runs.push({ red, files, boots, required, tests });
      const passes = boots && required;
      return { command: [...argv, ...files].join(" "), counts: null, exit: passes ? 0 : 1, runId: red ? "red-8" : "green-8",
        output: testRunOutput({ files, passes }) };
    },
    async runWhole() {
      return { command: "verify", counts: null, exit: 0, runId: "whole" };
    }
  };
}

test("fix check proves a fix on HEAD, where a later start-up fix every test needs is present on both sides", async (t) => {
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [BLANK_NAME] });
  const [start, fixA, fixB] = await commits(f, [
    { message: "Start", files: { "src/form.js": "export const form = { name: 'optional' };\n", "src/boot.js": "// fails to start\n" } },
    { message: "Refuse a blank name", files: { "src/form.js": "export const form = { name: 'required' };\n", "tests/form.test.js": "// a blank name is refused\n" } },
    { message: "Start the app again", files: { "src/boot.js": "// boots\n" } }
  ]);
  run.startCommit = start;
  const runner = bootRunner();
  const checked = await f.run(["fix", "check", "1", "--commit", fixA], { checkRunner: runner, checkStack: async () => STACK });
  // Green on HEAD (B present); red on HEAD with A reverted (B still present): it fails for A's reason alone.
  const spec = "// a blank name is refused\n";
  assert.deepEqual(runner.runs, [
    { red: false, files: ["tests/form.test.js"], boots: true, required: true, tests: spec },
    { red: true, files: ["tests/form.test.js"], boots: true, required: false, tests: spec }
  ]);
  const at = onHead(fixB, fixA);
  assert.deepEqual(f.fake.of("fixCheck"), [{
    n: 1, commit: fixA, red: { exit: 1, ref: `red-8 ran unit: node --test ${at.red}` }, green: { exit: 0, ref: `green-8 ran unit: node --test ${at.green}` }
  }]);
  assert.deepEqual([checked.pass.mode, checked.pass.head, checked.pass.base, checked.pass.parent], ["current-tree", fixB, fixB, undefined]);
  assert.equal(worktrees(f.sourceRoot), 1);

  // A later commit that removed the finding's tests leaves HEAD nothing to run: refused, naming HEAD.
  git(f.sourceRoot, "rm", "-q", "tests/form.test.js");
  git(f.sourceRoot, "commit", "-qm", "Drop the test");
  const dropped = git(f.sourceRoot, "rev-parse", "HEAD");
  runner.runs.length = 0;
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fixA], { checkRunner: runner, checkStack: async () => STACK }),
    { code: "vibe64_pass_fix_tests_missing", message: new RegExp(`^The session's HEAD \\(${dropped.slice(0, 12)}\\) doesn't hold tests/form\\.test\\.js`, "u") });
  assert.deepEqual(runner.runs, []);
});

// F67, 27 Dec 2026: a Data pass's fixes, each changed again by its later fixes, fell back to green at the fix commit,
// where their tests failed for want of the later fixes (the app starts only on HEAD): F55's own problem again. The
// fallback runs green on HEAD, and red on the fix's parent with HEAD's tests.
test("fix check falls back to the fix's parent with HEAD's tests when a later commit changed the fix's lines: green on HEAD, and says so in the record", async (t) => {
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [BLANK_NAME] });
  const [parent, fix, later] = await commits(f, [
    { message: "Before the fix", files: { "src/form.js": "export const form = { name: 'optional' };\n", "tests/form.test.js": "// old\n" } },
    { message: "Refuse a blank name", files: { "src/form.js": "export const form = { name: 'required' };\n", "tests/form.test.js": "// at the fix\n" } },
    { message: "Trim it too", files: { "src/form.js": "export const form = { name: 'required', trimmed: true };\n", "tests/form.test.js": "// on HEAD\n" } }
  ]);
  run.startCommit = parent;
  // The test passes only with the later fix too, as a pass's tests do once a later fix lets the app start.
  const runner = formRunner({ passing: (form) => form.includes("required") && form.includes("trimmed") });
  const checked = await f.run(["fix", "check", "1", "--commit", fix], { checkRunner: runner, checkStack: async () => STACK });
  // Green on HEAD, red on the fix's parent, each with HEAD's test.
  assert.deepEqual(runner.runs.map(({ red, form, tests }) => ({ red, required: form.includes("required"), trimmed: form.includes("trimmed"), tests })), [
    { red: false, required: true, trimmed: true, tests: "// on HEAD\n" },
    { red: true, required: false, trimmed: false, tests: "// on HEAD\n" }
  ]);
  const [short, headShort, parentShort] = [fix, later, parent].map((sha) => sha.slice(0, 12));
  const mode = "fallback-parent-with-todays-tests";
  const why = `\\(${mode}: ${short} doesn't revert cleanly on HEAD ${headShort}: .+\\)`;
  const [evidence] = f.fake.of("fixCheck");
  assert.deepEqual([evidence.n, evidence.commit, evidence.red.exit, evidence.green.exit], [1, fix, 1, 0]);
  assert.match(evidence.green.ref, new RegExp(`^green-7 ran unit: node --test ${mode} on HEAD ${headShort} ${why}$`, "u"));
  assert.match(evidence.red.ref, new RegExp(`^red-7 ran unit: node --test ${mode} on ${parentShort} with HEAD ${headShort}'s tests ${why}$`, "u"));
  assert.deepEqual([checked.pass.mode, checked.pass.head, checked.pass.parent, checked.pass.base], [mode, later, parent, parent]);
  assert.match(checked.pass.fallback, /src\/form\.js/u);
  assert.match(checked.text, new RegExp(`: proven\\. The fix doesn't revert cleanly on the session's HEAD \\(${headShort}\\): .+\\. So HEAD's tests ran before the fix \\(on ${parentShort}\\)`, "u"));
  assert.equal(worktrees(f.sourceRoot), 1);
});

test("fix check refuses with no evidence sent: tests failing at the fix, an unknown commit or finding, no check runner", async (t) => {
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [BLANK_NAME] });
  const [start, head] = await commits(f, [
    { message: "Start", files: { "src/form.js": "export const form = {};\n", "tests/form.test.js": "// a blank name is refused\n" } },
    { message: "Not the fix", files: { "src/form.js": "export const form = { name: 'optional' };\n" } }
  ]);
  run.startCommit = start;
  const runner = formRunner();
  const checks = { checkRunner: runner, checkStack: async () => STACK };
  await assert.rejects(f.run(["fix", "check", "1", "--commit", head], checks), { code: "vibe64_pass_fix_not_green" });
  assert.deepEqual(runner.runs.map((run) => run.red), [false], "no red run after a failing green one");
  await assert.rejects(f.run(["fix", "check", "1", "--commit", "f".repeat(40)], checks), { code: "vibe64_pass_command_commit_unknown" });
  await assert.rejects(f.run(["fix", "check", "2", "--commit", head], checks), { code: "vibe64_pass_finding_missing" });
  await assert.rejects(f.run(["fix", "check", "1", "--commit", head], { checkStack: async () => STACK }), { code: "vibe64_pass_fix_check_unrun" });
  assert.equal(f.fake.of("fixCheck").length, 0);
});

// F44, 26 Dec 2026: a fix check's runs were judged by their exit, so a run that ran none of the finding's tests read as
// a pass at the fix and as "red exited 0" (F42), or a red run that failed for something else than its tests as the
// failure Genesis takes. Each run's verdict is read from the tests it ran.
test("fix check refuses a run that ran none of the finding's tests, and a red run that failed with every test passing, sending nothing", async (t) => {
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [BLANK_NAME] });
  const [parent, fix] = await commits(f, [
    { message: "Before the fix", files: { "src/form.js": "export const form = { name: 'optional' };\n", "tests/form.test.js": "// a blank name is refused\n" } },
    { message: "Refuse a blank name", files: { "src/form.js": "export const form = { name: 'required' };\n" } }
  ]);
  run.startCommit = parent;
  /** formRunner, its red runs answered as `red` says. */
  const redAnswers = (red) => {
    const base = formRunner();
    return { runs: base.runs, runWhole: base.runWhole, async runNamedFiles(request) {
      const answer = await base.runNamedFiles(request);
      return request.red ? red(answer) : answer;
    } };
  };
  const none = redAnswers((answer) => ({ ...answer, exit: 0, output: testRunOutput({ files: [], passes: true }) }));
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], { checkRunner: none, checkStack: async () => STACK }), (error) => {
    assert.equal(error.code, "vibe64_pass_fix_check_unrun");
    assert.match(error.message, /^Finding 1's tests ran nothing: on HEAD with the fix reverted, runner node --test ran none of tests\/form\.test\.js/u);
    return true;
  });
  const passed = redAnswers((answer) => ({ ...answer, exit: 1, output: testRunOutput({ files: ["tests/form.test.js"], passes: true }) }));
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], { checkRunner: passed, checkStack: async () => STACK }),
    { code: "vibe64_pass_fix_not_red", message: new RegExp(`^Finding 1's tests pass before the fix \\(on HEAD ${fix.slice(0, 12)} with ${fix.slice(0, 12)} reverted\\): `, "u") });
  assert.equal(f.fake.of("fixCheck").length, 0, "no evidence went to Genesis");
});

test("fix check refuses a finding with no tests, a commit outside the session's history, and a red run with no exit", async (t) => {
  const run = { ...RUN };
  const f = await fixture(t, { run, findings: [BLANK_NAME, { ...BLANK_NAME, n: 2, tests: [] }] });
  const [, parent, fix] = await commits(f, [
    { message: "Root", files: { "README.md": "shop\n" } },
    { message: "Before the fix", files: { "src/form.js": "export const form = { name: 'optional' };\n", "tests/form.test.js": "// a blank name is refused\n" } },
    { message: "Refuse a blank name", files: { "src/form.js": "export const form = { name: 'required' };\n" } }
  ]);
  run.startCommit = parent;
  const runner = formRunner();
  const checks = { checkRunner: runner, checkStack: async () => STACK };
  await assert.rejects(f.run(["fix", "check", "2", "--commit", fix], checks), { code: "vibe64_pass_finding_tests_missing", message: "Finding 2 names no tests to check." });
  // A commit on a branch the session's HEAD never reached.
  git(f.sourceRoot, "checkout", "-q", "-b", "elsewhere", parent);
  await writeFile(path.join(f.sourceRoot, "src", "form.js"), "export const form = { name: 'elsewhere' };\n");
  git(f.sourceRoot, "commit", "-qam", "Elsewhere");
  const elsewhere = git(f.sourceRoot, "rev-parse", "HEAD");
  git(f.sourceRoot, "checkout", "-q", "-");
  git(f.sourceRoot, "checkout", "-q", fix);
  await assert.rejects(f.run(["fix", "check", "1", "--commit", elsewhere], checks), { code: "vibe64_pass_fix_commit_outside" });
  // A red run that answered no exit gave no result.
  const noExit = { runs: runner.runs, runWhole: runner.runWhole, async runNamedFiles(request) {
    const answer = await runner.runNamedFiles(request);
    if (!request.red) return answer;
    const { exit: _exit, ...rest } = answer;
    return rest;
  } };
  await assert.rejects(f.run(["fix", "check", "1", "--commit", fix], { checkRunner: noExit, checkStack: async () => STACK }),
    { code: "vibe64_pass_fix_check_unrun",
      message: new RegExp(`^Finding 1's run before the fix \\(on HEAD ${fix.slice(0, 12)} with ${fix.slice(0, 12)} reverted\\) gave no result: .* answered no exit\\.$`, "u") });
  assert.equal(f.fake.of("fixCheck").length, 0);
});

test("the generated vibe64-pass prints the answer, exits 2 on a refusal (with the usage for its own), and waits longer for a fix check", async (t) => {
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
      // Vibe64's own refusals answer 409 (fix check's, its finding or commit) or carry a vibe64_pass_ code; a failure
      // answers 500.
      const [status, answer] = operation === "status" ? [200, answers.status]
        : operation === "tick" ? [200, { ok: false, error: "src/x.js is not on the review pass's ledger.", code: "PASS_NOT_IN_LEDGER" }]
          : operation === "fix" ? [409, { ok: false, error: "The review pass has no finding 9: pass status lists them.", code: "vibe64_pass_finding_missing" }]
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
  assert.match(refused.stderr, /Vibe64 starts the run and runs its later steps itself \(start, step, review, verify, finish\): you never run them\./u);
  // Every refusal exits 2, Vibe64's own as Genesis's (a 4xx answer, or a vibe64_pass_ code); a failure exits 1.
  for (const [args, exitCode, said] of [
    [["fix", "check", "9", "--commit", "abc"], 2, "The review pass has no finding 9: pass status lists them.\n"],
    [["add", "src/a.js"], 2, "No pass is running in this session.\n"],
    [["leave-out", "src/a.js", "--reason", "x"], 2, "Refused.\n"],
    [["tick-crash"], 1, "genesis pass tick failed (exit 1)\n"]
  ]) {
    assert.deepEqual(await run(helper, args, control(socketPath)), { exitCode, stdout: "", stderr: said }, args.join(" "));
  }
  assert.deepEqual(paths, Array(7).fill("/agent-session-command/pass"));

  // A session that never answers: the command gives up, saying the work may be done and what to do next; a fix check
  // waits for its own, longer time.
  const silentSocketPath = path.join(f.root, "silent.sock");
  const silent = http.createServer(() => {});
  await new Promise((resolve) => { silent.listen(silentSocketPath, resolve); });
  t.after(() => new Promise((resolve) => { silent.close(resolve); silent.closeAllConnections(); }));
  const impatient = path.join(f.root, "vibe64-pass-impatient.mjs");
  await writeFile(impatient, passCommandSource("VIBE64_TEST_PASS_CONTROL", "", { timeoutMs: 200, fixCheckTimeoutMs: 400 }));
  const timedOut = await run(impatient, ["tick"], control(silentSocketPath));
  assert.equal(timedOut.exitCode, 1);
  assert.match(timedOut.stderr, /didn't answer in 0\.2 seconds; it may still be running\. Run vibe64-helper pass status to see what was ticked/u);
  const fixLate = await run(impatient, ["fix", "check", "1", "--commit", "abc"], control(silentSocketPath));
  assert.equal(fixLate.exitCode, 1);
  assert.match(fixLate.stderr, /^The fix check didn't answer in 0\.4 seconds; its runs may still be going on/u);
});

test("through the adapter and Genesis's stand-in, the AI's tick records only the file read whole, as host:vibe64, in Vibe64's state", async (t) => {
  const repo = await makePassRepo({ "src/a.js": "export const a = 1;\n", "src/b.js": "export const b = 2;\n" });
  t.after(() => repo.cleanup());
  const sessionRoot = path.join(repo.root, "..", "session");
  const store = { paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }) };
  const passRun = createGenesisPassRun({ runGenesis: standInRunGenesis });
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
  assert.match((await run(["status"])).text, /^The Review pass over every file, Step 2 of 6: /u);
});
