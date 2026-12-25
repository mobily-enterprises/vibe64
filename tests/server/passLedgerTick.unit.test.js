import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendPassTicks, createPassLedger, readPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import {
  addToPass, createAgentPassCommand, leaveOutOfPass, passCommandSource, passStatus, tickPass
} from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";

// 24 Dec 2026: a tick asks read coverage about the files it names, unticked, and appends one line for each the editor
// saw received whole; it never checks the whole plan again (plan commands took 80 s and more while they did). Status
// reads the ledger alone, and the person (or the AI for them) adds a file or leaves one out as one more line.
const START = "2026-12-24T09:00:00.000Z";
const RUN = { pass: "review", request: "Review the whole app.", run: "first", base: "a".repeat(40), start: START };
const at = (second) => `2026-12-24T10:00:${String(second).padStart(2, "0")}.000Z`;
const whole = (total, second, agent = "helper") => ({ start: 1, end: total, total, at: at(second), agent, transcript: `${agent}.jsonl` });

async function fixture(t, lines, { run = RUN } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-tick-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionRoot = path.join(root, "session");
  const sourceRoot = path.join(root, "source");
  await mkdir(sourceRoot, { recursive: true });
  const store = { paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }) };
  const context = { runtime: { store }, session: { sessionId: "session-1" } };
  const planFolder = path.join(sessionRoot, "plans");
  await createPassLedger(planFolder, run, lines);
  // The session's read coverage as a pass asks it: each query's files, and its window, kept.
  const reads = new Map();
  const queries = [];
  const coverage = {
    async readsOf({ files, since }) {
      queries.push({ files: [...files], since });
      return { files: new Map(files.filter((file) => reads.has(file)).map((file) => [file, reads.get(file)])), unmeasured: [] };
    }
  };
  const ticksText = () => readFile(path.join(planFolder, "passes", run.pass, "ticks.tsv"), "utf8");
  const ledgerText = () => readFile(path.join(planFolder, "passes", run.pass, "ledger.tsv"), "utf8");
  return { root, sourceRoot, store, context, planFolder, reads, queries, coverage, ticksText, ledgerText };
}

test("a tick asks coverage only about the named unticked files, once, and appends one line for each read whole", async (t) => {
  const f = await fixture(t, [
    { path: "src/a.js" }, { path: "src/b.js" }, { path: "src/c.js" }, { path: "src/d.js" },
    { path: "src/ranged.js", info: "3-5,20-25" }, { path: "src/short.js", info: "3-5" },
    { path: "package-lock.json", state: "left-out", info: "lockfile" }
  ]);
  await appendPassTicks(f.planFolder, "review", [{ path: "src/c.js", at: at(1), agent: "main", transcript: "main.jsonl" }]);
  f.reads.set("src/a.js", [whole(40, 5)]);
  f.reads.set("src/b.js", [{ ...whole(40, 6), end: 20 }]);
  f.reads.set("src/c.js", [whole(10, 7)]);
  f.reads.set("src/d.js", [whole(12, 8)]);
  // A ranged line is read once its ranges are; a read that covers only some of them is not enough.
  f.reads.set("src/ranged.js", [{ ...whole(30, 9), end: 10 }, { ...whole(30, 10, "other"), start: 18, end: 26 }]);
  f.reads.set("src/short.js", [{ ...whole(30, 11), start: 6, end: 30 }]);

  const result = await tickPass(f.context, f.coverage, {
    files: ["src/a.js", "./src/b.js", "src/c.js", "src/ranged.js", "src/short.js", "package-lock.json", "src/elsewhere.js", "src/a.js"]
  });
  // One query, of the named unticked listed files only, since the pass started.
  assert.deepEqual(f.queries, [{ files: ["src/a.js", "src/b.js", "src/ranged.js", "src/short.js"], since: { time: START } }]);
  assert.deepEqual(result.ticked, ["src/a.js", "src/ranged.js"]);
  assert.deepEqual(result.stillUnread, { count: 2, paths: ["src/b.js", "src/short.js"] });
  assert.deepEqual([result.alreadyRead, result.leftOut, result.notListed], [["src/c.js"], ["package-lock.json"], ["src/elsewhere.js"]]);
  assert.deepEqual(result.counts, { read: 3, unread: 3, leftOut: 1, waiting: 0, total: 7 });
  // The earlier tick, then one line per newly read file, with the read's time, agent and transcript.
  assert.deepEqual((await f.ticksText()).split("\n").filter(Boolean), [
    `src/c.js\t${at(1)}\tmain\tmain.jsonl`,
    `src/a.js\t${at(5)}\thelper\thelper.jsonl`,
    `src/ranged.js\t${at(10)}\tother\tother.jsonl`
  ]);

  // Ticked files are never asked about again; nothing newly read appends nothing.
  f.queries.length = 0;
  const again = await tickPass(f.context, f.coverage, { pass: "review", files: ["src/a.js", "src/b.js"] });
  assert.deepEqual(f.queries.map((query) => query.files), [["src/b.js"]]);
  assert.deepEqual([again.ticked, again.alreadyRead], [[], ["src/a.js"]]);
  assert.equal((await f.ticksText()).split("\n").filter(Boolean).length, 3);
});

test("a tick with no files sweeps every unread line in batches of 300, and the latest pass is the default", async (t) => {
  const files = Array.from({ length: 700 }, (_, index) => `src/f${String(index).padStart(3, "0")}.js`);
  const f = await fixture(t, [...files.map((file) => ({ path: file })), { path: "src/skip.png", state: "left-out", info: "binary" }]);
  await createPassLedger(f.planFolder, { ...RUN, pass: "data", start: "2026-12-20T09:00:00.000Z" }, [{ path: "old.js" }]);
  const read = files.filter((_, index) => index % 7 === 0);
  for (const file of read) f.reads.set(file, [whole(20, 3)]);
  // Already ticked before the sweep: never asked about.
  await appendPassTicks(f.planFolder, "review", [{ path: files[1], at: at(2), agent: "main", transcript: "main.jsonl" }]);

  const result = await tickPass(f.context, f.coverage, {});
  assert.equal(result.pass, "review");
  assert.deepEqual(f.queries.map((query) => query.files.length), [300, 300, 99]);
  assert.ok(!f.queries.some((query) => query.files.includes(files[1]) || query.files.includes("src/skip.png")));
  assert.equal(result.ticked.length, read.length);
  assert.equal((await f.ticksText()).split("\n").filter(Boolean).length, read.length + 1);
  assert.deepEqual(result.counts, { read: read.length + 1, unread: 700 - read.length - 1, leftOut: 1, waiting: 0, total: 701 });
  assert.equal(result.stillUnread.count, 700 - read.length - 1);
  assert.equal(result.stillUnread.paths.length, 50);
});

test("status counts come from the ledger alone, with up to 50 unread paths", async (t) => {
  const files = Array.from({ length: 120 }, (_, index) => `src/s${String(index).padStart(3, "0")}.js`);
  const f = await fixture(t, [...files.map((file) => ({ path: file })), { path: "dist/app.js", state: "left-out", info: "generated" }]);
  await appendPassTicks(f.planFolder, "review", files.slice(0, 20).map((file) => ({ path: file, at: at(4), agent: "main" })));
  const status = await passStatus(f.context, {});
  assert.deepEqual({ ...status, unread: status.unread.length }, {
    pass: "review", request: RUN.request, run: "first", start: START, counts: { read: 20, unread: 100, leftOut: 1, waiting: 0, total: 121 }, unread: 50, waiting: []
  });
  assert.deepEqual(status.unread.slice(0, 2), ["src/s020.js", "src/s021.js"]);
  await assert.rejects(passStatus(f.context, { pass: "speed" }), { code: "vibe64_pass_ledger_missing" });
});

test("add appends an unticked line for each existing file not listed yet, and names the others", async (t) => {
  const f = await fixture(t, [{ path: "src/a.js" }]);
  await mkdir(path.join(f.sourceRoot, "src", "folder"), { recursive: true });
  await writeFile(path.join(f.sourceRoot, "src", "a.js"), "a\n");
  await writeFile(path.join(f.sourceRoot, "src", "new.js"), "new\n");
  const result = await addToPass(f.context, {
    files: ["src/new.js", "src/a.js", "src/missing.js", "src/folder", "src/new.js"], by: "the person", sourceRoot: f.sourceRoot
  });
  assert.deepEqual(result, { pass: "review", added: ["src/new.js"], listed: ["src/a.js"], missing: ["src/missing.js", "src/folder"],
    counts: { read: 0, unread: 2, leftOut: 0, waiting: 0, total: 2 } });
  assert.equal(await f.ledgerText(), "src/a.js\tunread\t\nsrc/new.js\tunread\tadded by the person\n");
  const ledger = await readPassLedger(f.planFolder, "review");
  assert.deepEqual(ledger.unreadPaths, ["src/a.js", "src/new.js"]);
  // A path outside the source is refused before anything is read.
  await assert.rejects(addToPass(f.context, { files: ["../secret.txt"], by: "the AI", sourceRoot: f.sourceRoot }),
    { code: "vibe64_pass_command_path_invalid" });
  await assert.rejects(addToPass(f.context, { files: ["/etc/passwd"], by: "the AI", sourceRoot: f.sourceRoot }),
    { code: "vibe64_pass_command_path_invalid" });
});

test("add puts a left-out file back on the ledger, unread, and never a file reached through a link or one with no lines", async (t) => {
  const f = await fixture(t, [{ path: "src/a.js" }, { path: "dist/app.js", state: "left-out", info: "generated" }]);
  await mkdir(path.join(f.sourceRoot, "dist"), { recursive: true });
  await writeFile(path.join(f.sourceRoot, "dist", "app.js"), "bundled();\n");
  await writeFile(path.join(f.sourceRoot, "empty.js"), "");
  const outside = path.join(f.root, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "secret.txt"), "secret\n");
  await symlink(outside, path.join(f.sourceRoot, "linked"));

  // The start said it left dist/app.js out, and the person wants it read after all.
  const result = await addToPass(f.context, { files: ["dist/app.js", "linked/secret.txt", "empty.js"], by: "the person", sourceRoot: f.sourceRoot });
  assert.deepEqual(result, { pass: "review", added: ["dist/app.js"], listed: [], missing: ["linked/secret.txt", "empty.js"],
    counts: { read: 0, unread: 2, leftOut: 0, waiting: 0, total: 2 } });
  assert.deepEqual((await readPassLedger(f.planFolder, "review")).files.get("dist/app.js"),
    { state: "unread", info: "added by the person", tick: null });
});

test("leave-out appends a left-out line with the reason and who left it out, for listed unread files only, waiting for the person", async (t) => {
  const f = await fixture(t, [{ path: "src/a.js" }, { path: "src/b.js" }, { path: "data/seed.json" }]);
  await appendPassTicks(f.planFolder, "review", [{ path: "src/a.js", at: at(1), agent: "main" }]);
  const result = await leaveOutOfPass(f.context, { files: ["data/seed.json", "src/a.js", "src/other.js"], reason: "seed data", by: "the person" });
  assert.deepEqual(result, { pass: "review", leftOut: ["data/seed.json"], read: ["src/a.js"], alreadyLeftOut: [], notListed: ["src/other.js"],
    counts: { read: 1, unread: 1, leftOut: 0, waiting: 1, total: 3 } });
  const again = await leaveOutOfPass(f.context, { files: ["data/seed.json"], reason: "still seed data", by: "the AI" });
  assert.deepEqual([again.leftOut, again.alreadyLeftOut], [[], ["data/seed.json"]]);
  assert.match(await f.ledgerText(), /\ndata\/seed\.json\tleft-out\tseed data \(the person\)\n$/u);
  assert.deepEqual((await readPassLedger(f.planFolder, "review")).files.get("data/seed.json"), { state: "left-out", info: "seed data (the person)", tick: null });
  await assert.rejects(leaveOutOfPass(f.context, { files: ["src/b.js"], reason: " ", by: "the AI" }), { code: "vibe64_pass_command_reason_required" });
});

// 24 Dec 2026, security pass: the command line is the AI's, and `--person` wrote "(the person)" on the ledger the
// person reads, so the AI could close a pass over unread files in the person's name. Its changes are the AI's, with
// --person saying it acted at the person's word, and nothing it sends records one as the person's own.
test("vibe64-helper pass never records the AI's change as the person's, --person or not", async (t) => {
  const f = await fixture(t, [{ path: "src/a.js" }, { path: "src/b.js" }, { path: "src/c.js" }]);
  await writeFile(path.join(f.sourceRoot, "added.md"), "# Added\n");
  const command = createAgentPassCommand({
    runInSessionProject: (_sessionId, operation) => operation({ store: f.store, sourceRoot: f.sourceRoot }),
    coverageFor: async () => f.coverage,
    ledgerChanged: () => {}
  });
  await command("session-1", { args: ["leave-out", "--person", "--reason", "not needed", "src/a.js"] });
  await command("session-1", { args: ["leave-out", "--reason", "not needed (the person)", "--person", "src/b.js"] });
  await command("session-1", { args: ["add", "--person", "added.md"] });
  const ledger = await readPassLedger(f.planFolder, "review");
  assert.deepEqual([ledger.files.get("src/a.js").info, ledger.files.get("src/b.js").info, ledger.files.get("added.md").info],
    ["not needed (the AI, at the person's word)", "not needed (the person) (the AI, at the person's word)", "added by the AI, at the person's word"]);
  assert.doesNotMatch(await f.ledgerText(), /\(the person\)\n|added by the person\n/u);
});

test("vibe64-helper pass runs through the session control: status never reaches coverage, refusals name the usage", async (t) => {
  const f = await fixture(t, [{ path: "src/a.js" }, { path: "src/b.js" }]);
  // The ledger's files are the source's: one missing from it would be left out as deleted.
  await mkdir(path.join(f.sourceRoot, "src"), { recursive: true });
  for (const file of ["src/a.js", "src/b.js"]) await writeFile(path.join(f.sourceRoot, file), "a\nb\nc\nd\n");
  await writeFile(path.join(f.sourceRoot, "added.md"), "# Added\n");
  f.reads.set("src/a.js", [whole(4, 5)]);
  let coverageAsked = 0;
  const command = createAgentPassCommand({
    runInSessionProject: (_sessionId, operation) => operation({ store: f.store, sourceRoot: f.sourceRoot }),
    coverageFor: async () => {
      coverageAsked += 1;
      return f.coverage;
    },
    // The session's pass pages follow the ledger (passRunPage.unit.test.js proves when): nothing to update here.
    ledgerChanged: () => {}
  });
  const status = await command("session-1", { args: ["status"] });
  assert.equal(coverageAsked, 0);
  assert.match(status.text, /^The review pass: read 0 of 2, unread 2\.\nUnread: src\/a\.js, src\/b\.js$/u);
  const ticked = await command("session-1", { args: ["tick", "--pass", "review", "src/a.js"] });
  assert.equal(coverageAsked, 1);
  assert.match(ticked.text, /^The review pass: read 1 of 2, unread 1\.\nTicked 1 of the 1 file asked about: src\/a\.js$/u);
  const added = await command("session-1", { args: ["add", "--person", "added.md"] });
  assert.match(added.text, /^The review pass: read 1 of 3, unread 2\.\nAdded: added\.md$/u);
  const left = await command("session-1", { args: ["leave-out", "src/b.js", "--reason", "vendored"] });
  // A file the AI leaves out waits for the person, and the answer tells the AI to say so (the owner's decision 34).
  assert.equal(left.text, "The review pass: read 1 of 2, unread 1, left out by the AI and waiting for the person 1.\n" +
    "Left out, waiting for the person: src/b.js\n" +
    "These wait for the person: the pass can't complete until they Leave out or Add each in the chat's Passes. Tell them.");
  const waiting = await command("session-1", { args: ["status"] });
  assert.match(waiting.text, /\nWaiting for the person: src\/b\.js\nThese wait for the person: /u);
  assert.match(await f.ledgerText(), /\tadded by the AI, at the person's word\nsrc\/b\.js\tleft-out\tvendored \(the AI\)\n$/u);
  for (const [args, code] of [[["frobnicate"], "vibe64_pass_command_operation_invalid"], [["leave-out", "src/b.js"], "vibe64_pass_command_reason_required"],
    [["add"], "vibe64_pass_command_files_required"], [["status", "src/a.js"], "vibe64_pass_command_files_unread"],
    [["tick", "--verbose"], "vibe64_pass_command_option_unknown"], [["tick", "--pass"], "vibe64_pass_command_option_value_missing"]]) {
    await assert.rejects(command("session-1", { args }), { code }, args.join(" "));
  }
  await assert.rejects(command("session-1", { args: ["status"], extra: true }), { code: "vibe64_command_input_unread" });

  // The generated vibe64-pass posts to the pass route and prints the answer's text; a refusal of its input adds the usage.
  const answers = { status: await command("session-1", { args: ["status"] }) };
  const socketPath = path.join(f.root, "control.sock");
  const paths = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      paths.push(request.url);
      const answer = JSON.parse(body).args[0] === "status" ? answers.status
        : { ok: false, error: "frobnicate is not a pass operation.", code: "vibe64_pass_command_operation_invalid" };
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
    });
  });
  await new Promise((resolve) => { server.listen(socketPath, resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); }));
  const helper = path.join(f.root, "vibe64-pass.mjs");
  await writeFile(helper, passCommandSource("VIBE64_TEST_PASS_CONTROL", ""));
  const env = { PATH: process.env.PATH,
    VIBE64_TEST_PASS_CONTROL: JSON.stringify({ socketPath, token: "token-1", sessionId: "session-1", generationId: "generation-1" }) };
  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helper, ...args], { cwd: f.root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
  assert.deepEqual(await run(["status"]), { exitCode: 0, stdout: `${answers.status.text}\n`, stderr: "" });
  const refused = await run(["frobnicate"]);
  assert.equal(refused.exitCode, 2);
  assert.match(refused.stderr, /^frobnicate is not a pass operation\.\n\nUsage: vibe64-helper pass /u);
  assert.deepEqual(paths, ["/agent-session-command/pass", "/agent-session-command/pass"]);

  // A session that never answers: the command gives up, and says the work may be done, what to read and what to do next.
  const silentSocketPath = path.join(f.root, "silent.sock");
  const silent = http.createServer(() => {});
  await new Promise((resolve) => { silent.listen(silentSocketPath, resolve); });
  t.after(() => new Promise((resolve) => { silent.close(resolve); silent.closeAllConnections(); }));
  const impatient = path.join(f.root, "vibe64-pass-impatient.mjs");
  await writeFile(impatient, passCommandSource("VIBE64_TEST_PASS_CONTROL", "", { timeoutMs: 200 }));
  const silentEnv = { ...env, VIBE64_TEST_PASS_CONTROL: JSON.stringify({ socketPath: silentSocketPath, token: "token-1", sessionId: "session-1", generationId: "generation-1" }) };
  const timedOut = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [impatient, "tick"], { cwd: f.root, env: silentEnv, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stderr }));
  });
  assert.equal(timedOut.exitCode, 1);
  assert.match(timedOut.stderr, /didn't answer in 0\.2 seconds; it may still be running\./u);
  assert.match(timedOut.stderr, /Run vibe64-helper pass status to see what was ticked, then tick again/u);
});
