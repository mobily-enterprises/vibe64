import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import passLedgers from "../../packages/vibe64-core/src/server/stateUpgrades/20261224-pass-ledgers.js";
import { readWorkPlan } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { readOldPassLedger as readPassLedger } from "../fixtures/oldPassLedger.js";
import { __testables, upgradePassLedgerMove } from "../../packages/vibe64-terminals/src/server/passLedgerMoveUpgrade.js";
import { IO_COUNTED, bytesRead } from "./processIo.js";

// 20261224-pass-ledgers (24 Dec 2026): a running pass moves once from its deep-run plan (a `Deep run:` line and parts
// with Files: lines, as 23 Dec stored them) to its ledger beside the plan, ticked from the ledger the session kept by
// hand in its source's `.git/genesis/passes/ledger/`, in its status layout or its state layout.

const { deepRunPass, planWithoutFileLists } = __testables;
const sha = (text) => createHash("sha256").update(text).digest("hex");
const BASE = "539a57f69f25bdda16c851722ca2f9fb55630e95";

test("a Deep run: request names its pass, as Genesis words its runs now and before 1.10.63", () => {
  assert.deepEqual(deepRunPass("Data pass the whole app."), { pass: "data-pass", since: null });
  assert.deepEqual(deepRunPass("Review the whole app deeply."), { pass: "review", since: null });
  assert.deepEqual(deepRunPass("Give the whole app its visual identity."), { pass: "identity-pass", since: null });
  assert.deepEqual(deepRunPass("Security pass: the changes since commit abc1234, judged against the whole app."),
    { pass: "security-pass", since: "abc1234" });
  assert.deepEqual(deepRunPass("UI masterclass pass deeply: the changes since base commit 0123abcd, judged against the whole app."),
    { pass: "ui-masterclass-pass", since: "0123abcd" });
  assert.deepEqual(deepRunPass("UI pass: the changes since commit 0123abcd, judged against the whole app."), { pass: "ui-pass", since: "0123abcd" });
  assert.equal(deepRunPass("Master pass the whole app."), null);
  assert.equal(deepRunPass("Tidy the server folder."), null);
});

// A deep run's plan as 23 Dec stored it: its `Deep run:` line, the commit it started from, parts with Files: lines (some
// ticked, one with a finding of its own, one only read with its Checked: line), a lens item and fenced code.
const DEEP_PLAN = `Status: active
# Data pass: the whole app

Deep run: Data pass the whole app.

Started from commit ${BASE}.

- [x] Part 1: server
  Files: \`src/server/\`
- [~] Part 2: client
  Files: \`src/client/app.js\`, \`src/client/view.js\`
- [ ] Part 3: database
  Files: \`db/\`
  - [ ] Fix: bound the orders query by its rows
    Tests: \`tests/orders.test.js\`
- [x] Part 4: docs
  Files: \`docs/\`
  Checked: by hand — read in full
- [ ] Every query asks for the rows it uses (lens)

## Technical details

\`\`\`text
- [ ] Part 9: an example in a fence
  Files: \`kept/\`
\`\`\`
`;
const MOVED_PLAN = `Status: active
# Data pass: the whole app

Started from commit ${BASE}.

- [ ] Part 3: database
  - [ ] Fix: bound the orders query by its rows
    Tests: \`tests/orders.test.js\`
- [ ] Every query asks for the rows it uses (lens)

## Technical details

\`\`\`text
- [ ] Part 9: an example in a fence
  Files: \`kept/\`
\`\`\`
`;

test("the moved plan has no Deep run: or Files: line: parts that only read go, a part with other work stays plain", () => {
  assert.deepEqual(planWithoutFileLists(DEEP_PLAN),
    { request: "Data pass the whole app.", text: MOVED_PLAN, dropped: 3, kept: 1, items: 3, parts: [
      { title: "Part 1: server", names: ["src/server/"] },
      { title: "Part 2: client", names: ["src/client/app.js", "src/client/view.js"] },
      { title: "Part 3: database", names: ["db/"] },
      { title: "Part 4: docs", names: ["docs/"] }
    ] });
  assert.equal(planWithoutFileLists(MOVED_PLAN), null, "a plan with no Deep run: line is no deep run's");
});

async function put(filePath, contents) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, contents);
}

/** Every file below root, by its path from root, with its text; a link as where it points. */
async function snapshot(root) {
  const files = {};
  const walk = async (folder) => {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files[path.relative(root, full)] = entry.isSymbolicLink() ? `-> ${full}` : await readFile(full, "utf8");
    }
  };
  await walk(root);
  return files;
}

/** A plan pair as the plan store keeps it: its documents by revision and current.json naming them. */
async function putPlan(plansRoot, text, progress) {
  await put(path.join(plansRoot, "plan", `${sha(text)}.md`), text);
  await put(path.join(plansRoot, "progress", `${sha(progress)}.md`), progress);
  await put(path.join(plansRoot, "current.json"), JSON.stringify({ schemaVersion: 1, planRevision: sha(text), progressRevision: sha(progress) }) + "\n");
}

/** A state root with one project, and a session whose managed source is a Git repository holding `files`. */
async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-ledgers-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const systemRoot = path.join(root, "state");
  const projectRuntimeRoot = path.join(systemRoot, "projects/project-one");
  const store = createVibe64SessionStore({ projectContextRoot: projectRuntimeRoot, projectRuntimeRoot });
  const session = async (sessionId, files) => {
    const source = path.join(root, "sources/sessions/active", sessionId, "source");
    await mkdir(source, { recursive: true });
    const git = (...args) => execFileSync("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" }).trim();
    git("init", "-q");
    for (const [name, content] of Object.entries(files)) {
      if (typeof content === "object") {
        await mkdir(path.dirname(path.join(source, name)), { recursive: true });
        await symlink(content.link, path.join(source, name));
      } else {
        await put(path.join(source, name), content);
      }
    }
    git("add", "-A");
    git("commit", "-qm", "files");
    await store.createSession({ sessionId, runtimeKind: "genesis",
      metadata: { source_path: source, source_path_authority: "managed_session_source", source_kind: "session_clone" } });
    return { source, head: git("rev-parse", "HEAD"), plansRoot: path.join(store.paths().activeSessionsRoot, sessionId, "plans"),
      hand: path.join(source, ".git/genesis/passes/ledger") };
  };
  return { root, systemRoot, store, session };
}

// A session's source: what its hand ledger lists, but for a file deleted since it was listed unread.
const SOURCE = Object.freeze({
  "src/server/api.js": "export const api = 1;\n",
  "src/client/app.js": "export const app = 1;\n",
  "src/client/view.js": "export const view = 1;\n",
  "db/schema.sql": "create table orders (id int);\n",
  "docs/guide.md": "# Guide\n",
  "notes/agents.md": "# Notes for agents\n",
  "bin/python": { link: "/usr/bin/python3" }
});
const PROGRESS = "# Progress\n\n- Read the server and the docs.\n";
const backups = (systemRoot) => path.join(systemRoot, "upgrades/backups/20261224-pass-ledgers");

/** Each file's tick in a ledger: [path, at, agent], for every ticked file. */
const ticksOf = (ledger) => [...ledger.files].filter(([, file]) => file.tick).map(([file, { tick }]) => [file, tick.at, tick.agent]).sort();
const leftOutOf = (ledger) => [...ledger.files].filter(([, file]) => file.state === "left-out").map(([file, { info }]) => [file, info]).sort();

test("a hand ledger in the status layout becomes the ledger, its reads the ticks; a check changes nothing and a second run nothing", async (t) => {
  const { systemRoot, store, session } = await workspace(t);
  const data = await session("data", SOURCE);
  // The status layout: `# path\tstatus\ttime\tagent`, read or unread; left-out files and the run's start in files of their own.
  await put(path.join(data.hand, "data-pass.tsv"), [
    "# path\tstatus\ttime\tagent",
    "db/schema.sql\tread\t2026-12-24T01:10:00.000Z\tmain",
    "docs/guide.md\tread\t2026-12-24T01:12:00.000Z\thelper",
    "src/client/app.js\tread\t2026-12-24T00:57:05.600Z\thelper",
    "src/client/view.js\tunread\t\t",
    // Listed unread, and deleted since: left out as deleted, so it never holds the pass open.
    "src/old.js\tunread\t\t",
    "src/server/api.js\tread\t2026-12-24T00:57:05.087Z\thelper",
    ""
  ].join("\n"));
  await put(path.join(data.hand, "data-pass.leftout.tsv"), "notes/agents.md\tGenesis/agent configuration\nbin/python\tsymlink to a runtime\n");
  await put(path.join(data.hand, "data-pass.json"), JSON.stringify({ pass: "data-pass", start: "2026-12-24T00:55:42Z", base: BASE }));
  await put(path.join(data.hand, "tick.py"), "# the session's own ticker\n");
  await putPlan(data.plansRoot, DEEP_PLAN, PROGRESS);
  // deep-run.json, the gate's record, goes with the move; its start and inventory lose to the hand ledger's.
  await put(path.join(data.plansRoot, "deep-run.json"),
    JSON.stringify({ schemaVersion: 2, inventory: ["src/server/api.js"], startedAt: "2026-12-23T09:00:00.000Z" }));
  // A plan that is no deep run's, and a completed deep run's, are left byte for byte.
  const plain = await session("plain", { "a.js": "a();\n" });
  await putPlan(plain.plansRoot, "Status: active\n# Plan\n\n- [ ] Build it\n  Files: `a.js`\n", PROGRESS);
  const done = await session("done", { "a.js": "a();\n" });
  await putPlan(done.plansRoot, DEEP_PLAN.replace("Status: active", "Status: completed"), PROGRESS);

  const context = { systemRoot, backupRoot: backups(systemRoot), report: () => {}, upgradePassLedgerMove };
  assert.equal(passLedgers.id, "20261224-pass-ledgers");
  await assert.rejects(passLedgers.run({ systemRoot, backupRoot: backups(systemRoot), report: () => {} }), /candidate upgrade-state command/u);
  const before = await snapshot(systemRoot);
  const handBefore = await snapshot(data.hand);
  await passLedgers.run({ ...context, apply: false });
  assert.deepEqual(await snapshot(systemRoot), before, "the check writes nothing");

  await passLedgers.run({ ...context, apply: true });
  const ledger = await readPassLedger(data.plansRoot, "data-pass");
  assert.deepEqual(ledger.record, { schemaVersion: 1, pass: "data-pass", request: "Data pass the whole app.", run: "first", base: BASE,
    since: null, start: "2026-12-24T00:55:42Z" });
  assert.deepEqual(ticksOf(ledger), [
    ["db/schema.sql", "2026-12-24T01:10:00.000Z", "main"],
    ["docs/guide.md", "2026-12-24T01:12:00.000Z", "helper"],
    ["src/client/app.js", "2026-12-24T00:57:05.600Z", "helper"],
    ["src/server/api.js", "2026-12-24T00:57:05.087Z", "helper"]
  ], "every file the hand ledger read is ticked as it read it");
  assert.deepEqual(leftOutOf(ledger), [["bin/python", "symlink to a runtime"], ["notes/agents.md", "Genesis/agent configuration"],
    ["src/old.js", "deleted"]]);
  assert.deepEqual(ledger.unreadPaths, ["src/client/view.js"]);
  // A hand ledger's own reasons were the AI's: they wait for the person (the old format, oldPassLedger.js), a deleted file
  // is left out by the ledger's rule.
  assert.deepEqual([ledger.read, ledger.unread, ledger.leftOut, ledger.waiting], [4, 1, 1, 2]);

  const plan = await readWorkPlan({ runtime: { store }, session: { sessionId: "data" } });
  assert.equal(plan.text, MOVED_PLAN, "the plan store reads the moved plan");
  assert.doesNotMatch(plan.text.split("```")[0], /^\s*(?:Deep run|Files):/mu);
  assert.equal(plan.progressText, PROGRESS, "Progress is kept");
  await assert.rejects(lstat(path.join(data.plansRoot, "deep-run.json")), { code: "ENOENT" });
  assert.deepEqual(await snapshot(data.hand), handBefore, "the hand ledger is only read");
  const record = path.relative(systemRoot, path.join(data.plansRoot, "current.json"));
  assert.equal((await snapshot(backups(systemRoot)))[path.join("before", record)], before[record], "the plan's pair record is backed up");
  for (const other of [plain, done]) {
    const folder = path.relative(systemRoot, other.plansRoot);
    const kept = (files) => Object.fromEntries(Object.entries(files).filter(([file]) => file.startsWith(folder)));
    assert.deepEqual(kept(await snapshot(systemRoot)), kept(before), `${folder} is left as it is`);
  }

  const after = await snapshot(systemRoot);
  await passLedgers.run({ ...context, apply: true });
  assert.deepEqual(await snapshot(systemRoot), after, "a retry changes nothing");
  await passLedgers.run({ ...context, backupRoot: path.join(systemRoot, "upgrades/backups/again"), apply: true });
  assert.deepEqual(await snapshot(systemRoot), after, "a second run finds nothing to move and backs nothing up");
});

test("a hand ledger in the state layout, in a routed chat's plan, and deep runs with only their inventory move too", async (t) => {
  const { systemRoot, store, session } = await workspace(t);
  const review = await session("review", SOURCE);
  // The state layout: `path\tstate\ttime\tagent_or_reason`, read, unread or left-out, and the start in `<pass>.start`.
  await put(path.join(review.hand, "review.tsv"), [
    "path\tstate\ttime\tagent_or_reason",
    "bin/python\tleft-out\t\tlink",
    "docs/guide.md\tleft-out\t\tgenerated by the docs build",
    "src/client/app.js\tread\t2026-12-24T01:00:19.530Z\tmain:39970a2b-59d2-44f3-bb16-fe992d94d34c",
    "src/client/view.js\tunread\t\t",
    "src/server/api.js\tread\t2026-12-22T12:45:54.674Z\thelper:agent-ad88af4bd4d7faa5e",
    "an odd line",
    ""
  ].join("\n"));
  await put(path.join(review.hand, "review.start"), "2026-12-22T12:40:00Z\n");
  const plan = DEEP_PLAN.replaceAll("Data pass", "Review").replace("Review the whole app.", "Review the whole app deeply.");
  const chatPlans = path.join(store.paths().activeSessionsRoot, "review/conversations/helper/plans");
  await putPlan(chatPlans, plan, PROGRESS);
  // No hand ledger: the deep run's own inventory, its start and base from deep-run.json, and nothing ticked until
  // `pass tick` asks read coverage. A connected copy's file is out of scope; one deleted since is left out.
  const quiet = await session("quiet", SOURCE);
  await putPlan(quiet.plansRoot, DEEP_PLAN.replaceAll("Data pass", "Security pass"), PROGRESS);
  await put(path.join(quiet.plansRoot, "deep-run.json"), JSON.stringify({ schemaVersion: 2, startedAt: "2026-12-23T09:00:00.000Z",
    startCommit: quiet.head, inventory: ["db/schema.sql", "src/client/app.js", "src/gone.js", "../connected/lib/x.js"] }));
  // A run since a commit: its inventory's ranges are the ranges its ledger reads.
  const since = await session("since", SOURCE);
  const request = `Test pass: the changes since commit ${since.head.slice(0, 12)}, judged against the whole app.`;
  await putPlan(since.plansRoot, DEEP_PLAN.replace("Deep run: Data pass the whole app.", `Deep run: ${request}`), PROGRESS);
  await put(path.join(since.plansRoot, "deep-run.json"), JSON.stringify({ schemaVersion: 2, startedAt: "2026-12-23T10:00:00.000Z",
    startCommit: since.head, inventory: ["src/client/app.js:1-1", "src/server/api.js:1-1", "src/server/api.js:3-4"] }));

  const messages = [];
  const report = (level, message) => messages.push(`${level}: ${message}`);
  await upgradePassLedgerMove({ systemRoot, backupRoot: backups(systemRoot), report, apply: true });

  const ledger = await readPassLedger(chatPlans, "review");
  assert.deepEqual({ ...ledger.record, base: "" }, { schemaVersion: 1, pass: "review", request: "Review the whole app deeply.", run: "first",
    base: "", since: null, start: "2026-12-22T12:40:00Z" });
  assert.equal(ledger.record.base, review.head, "with no base kept by hand, the source's HEAD");
  assert.deepEqual(ticksOf(ledger), [
    ["src/client/app.js", "2026-12-24T01:00:19.530Z", "main:39970a2b-59d2-44f3-bb16-fe992d94d34c"],
    ["src/server/api.js", "2026-12-22T12:45:54.674Z", "helper:agent-ad88af4bd4d7faa5e"]
  ]);
  assert.deepEqual(leftOutOf(ledger), [["bin/python", "link"], ["docs/guide.md", "generated by the docs build"]]);
  assert.deepEqual(ledger.unreadPaths, ["src/client/view.js"]);
  assert.equal((await readWorkPlan({ runtime: { store }, session: { sessionId: "review" }, routingConversationId: "helper" })).text,
    MOVED_PLAN.replaceAll("Data pass", "Review"));
  assert.ok(messages.some((message) => message.startsWith("warning: ") && message.includes("1 line(s)")), "the odd line is reported");

  const quietLedger = await readPassLedger(quiet.plansRoot, "security-pass");
  assert.deepEqual([quietLedger.record.start, quietLedger.record.base, quietLedger.read], ["2026-12-23T09:00:00.000Z", quiet.head, 0]);
  assert.deepEqual(quietLedger.unreadPaths, ["db/schema.sql", "src/client/app.js"]);
  assert.deepEqual(leftOutOf(quietLedger), [["src/gone.js", "deleted"]]);
  assert.ok(messages.some((message) => message.includes("quiet: the security-pass pass moves to its ledger") && message.includes("pass tick")));

  const sinceLedger = await readPassLedger(since.plansRoot, "test-pass");
  assert.deepEqual({ ...sinceLedger.record }, { schemaVersion: 1, pass: "test-pass", request, run: "since", base: since.head,
    since: since.head.slice(0, 12), start: "2026-12-23T10:00:00.000Z" });
  assert.deepEqual([...sinceLedger.files].map(([file, { state, info }]) => [file, state, info]),
    [["src/client/app.js", "unread", "1-1"], ["src/server/api.js", "unread", "1-1,3-4"]]);
});

// A part the person accepted as it was (deepRunCoverage.js's `accepted`, until 24 Dec 2026): its record names it by
// title and by its files' key, the files the parts' Files: names gave it (a path, a folder, a glob; the most specific
// name wins).
const acceptance = (title, files, reason) => ({ key: sha(`vibe64-deep-run-part-v1\0${files.join("\n")}`), title, reason,
  by: "the person", at: "2026-12-23T11:00:00.000Z" });

test("parts the person accepted as they were come over left out, with their reason, unless they were read", async (t) => {
  const { systemRoot, session } = await workspace(t);
  const plan = DEEP_PLAN.replace("Files: `docs/`", "Files: `docs/*.md`");
  const inventory = ["db/schema.sql", "docs/guide.md", "src/client/app.js", "src/client/view.js", "src/server/api.js"];
  const accepted = [
    acceptance("Part 1: server", ["src/server/api.js"], "vendored"),
    acceptance("Part 2: client", ["src/client/app.js", "src/client/view.js"], "generated by the client build"),
    acceptance("Part 4: docs", ["docs/guide.md"], "written by the docs tool"),
    // Accepted when the part covered other files: no part of the plan has those files now, so its files stay to read.
    acceptance("Part 3: database", ["db/old.sql"], "dropped tables")
  ];
  const quiet = await session("quiet", SOURCE);
  await putPlan(quiet.plansRoot, plan, PROGRESS);
  await put(path.join(quiet.plansRoot, "deep-run.json"), JSON.stringify({ schemaVersion: 2, startedAt: "2026-12-23T09:00:00.000Z",
    inventory, accepted }));
  // With a hand ledger, a file it read stays ticked; one it left to read is left out as the person accepted it.
  const hand = await session("hand", SOURCE);
  await putPlan(hand.plansRoot, plan, PROGRESS);
  await put(path.join(hand.plansRoot, "deep-run.json"), JSON.stringify({ schemaVersion: 2, startedAt: "2026-12-23T09:00:00.000Z",
    inventory, accepted: accepted.slice(1, 2) }));
  await put(path.join(hand.hand, "data-pass.tsv"), [
    "path\tstate\ttime\tagent_or_reason",
    "src/client/app.js\tread\t2026-12-24T01:00:19.530Z\tmain",
    "src/client/view.js\tunread\t\t",
    "src/server/api.js\tunread\t\t",
    ""
  ].join("\n"));
  await put(path.join(hand.hand, "data-pass.start"), "2026-12-22T12:40:00Z\n");

  const messages = [];
  await upgradePassLedgerMove({ systemRoot, backupRoot: backups(systemRoot), report: (level, message) => messages.push(`${level}: ${message}`),
    apply: true });

  const ledger = await readPassLedger(quiet.plansRoot, "data-pass");
  assert.deepEqual(leftOutOf(ledger), [
    ["docs/guide.md", "accepted as it was: written by the docs tool (the person)"],
    ["src/client/app.js", "accepted as it was: generated by the client build (the person)"],
    ["src/client/view.js", "accepted as it was: generated by the client build (the person)"],
    ["src/server/api.js", "accepted as it was: vendored (the person)"]
  ]);
  assert.deepEqual(ledger.unreadPaths, ["db/schema.sql"]);
  assert.ok(messages.some((message) => message.startsWith("warning: ") && message.includes("quiet") && message.includes("“Part 3: database”")),
    "an acceptance no part of the plan matches is named");

  const handLedger = await readPassLedger(hand.plansRoot, "data-pass");
  assert.deepEqual(ticksOf(handLedger), [["src/client/app.js", "2026-12-24T01:00:19.530Z", "main"]]);
  assert.deepEqual(leftOutOf(handLedger), [["src/client/view.js", "accepted as it was: generated by the client build (the person)"]]);
  assert.deepEqual(handLedger.unreadPaths, ["src/server/api.js"]);
});

/** One apply of the upgrade: the bytes it read through read calls (rchar) and its wall time in milliseconds. */
async function measuredApply(systemRoot) {
  const before = bytesRead();
  const started = performance.now();
  await passLedgers.run({ systemRoot, backupRoot: backups(systemRoot), report: () => {}, upgradePassLedgerMove, apply: true });
  return { read: bytesRead() - before, ms: performance.now() - started };
}

// An upgrade's cost follows what it changes, never what is stored (docs/state-upgrades.md, the size rule): it reads each
// active session's current plan to find a deep run, never a session's other plans, Progress, transcripts or an archive.
test("its cost follows the current plans, never the sessions' other files or archives", IO_COUNTED, async (t) => {
  const small = await workspace(t);
  await putPlan(path.join(small.store.paths().activeSessionsRoot, "one/plans"), "Status: active\n# Plan\n\n- [ ] One\n", PROGRESS);
  const smallRun = await measuredApply(small.systemRoot);

  const large = await workspace(t);
  const archive = path.join(large.store.paths().archivedSessionsRoot, "old.tar.gz");
  await put(archive, "");
  await truncate(archive, 4 * 1024 ** 3);
  for (let index = 0; index < 300; index += 1) {
    const plans = path.join(large.store.paths().activeSessionsRoot, `s${index}/plans`);
    await putPlan(plans, `Status: active\n# Plan ${index}\n\n- [ ] One\n`, PROGRESS);
    for (const file of [`plan/${"0".repeat(64)}.md`, "progress/old.md", "../transcripts/main.jsonl"]) {
      await put(path.join(plans, file), "");
      await truncate(path.join(plans, file), 16 * 1024 ** 2);
    }
  }
  const largeRun = await measuredApply(large.systemRoot);
  assert.ok(largeRun.read - smallRun.read < 1024 * 1024, `14 GiB more stored read ${largeRun.read - smallRun.read} bytes more`);
  assert.ok(largeRun.ms < 10_000, `the large apply took ${Math.round(largeRun.ms)} ms`);
});

// 20261224-pass-ledgers is released, so it is never changed (docs/state-upgrades.md), yet what it writes goes through
// live helpers: ledgerRangesText and PLAN_LIMIT. These are the bytes it wrote as released, written out here with neither;
// a change to one that alters them fails here, and its old form is then frozen into the upgrade (27 Dec 2026 data pass).
test("what it writes stays byte for byte as released, whatever the live helpers it calls become", async (t) => {
  const { systemRoot, session } = await workspace(t);
  const since = await session("since", SOURCE);
  const request = `Test pass: the changes since commit ${since.head.slice(0, 12)}, judged against the whole app.`;
  await putPlan(since.plansRoot, DEEP_PLAN.replace("Deep run: Data pass the whole app.", `Deep run: ${request}`), PROGRESS);
  await put(path.join(since.plansRoot, "deep-run.json"), JSON.stringify({ schemaVersion: 2, startedAt: "2026-12-23T10:00:00.000Z",
    startCommit: since.head, inventory: ["src/server/api.js:3-4", "src/client/app.js:1-1", "src/server/api.js:1-1"] }));
  await upgradePassLedgerMove({ systemRoot, backupRoot: backups(systemRoot), report: () => {}, apply: true });
  const ledger = path.join(since.plansRoot, "passes", "test-pass");
  assert.equal(await readFile(path.join(ledger, "ledger.tsv"), "utf8"), "src/client/app.js\tunread\t1-1\nsrc/server/api.js\tunread\t3-4,1-1\n",
    "each file's ranges in the inventory's order, as released");
  assert.equal(await readFile(path.join(ledger, "ticks.tsv"), "utf8"), "");
  assert.equal(await readFile(path.join(ledger, "pass.json"), "utf8"), JSON.stringify({ schemaVersion: 1, pass: "test-pass", request,
    run: "since", base: since.head, since: since.head.slice(0, 12), start: "2026-12-23T10:00:00.000Z" }) + "\n");

  // A plan over 256 KiB is refused, as released.
  const big = await workspace(t);
  const huge = await big.session("huge", SOURCE);
  await putPlan(huge.plansRoot, DEEP_PLAN + "x".repeat(256 * 1024), PROGRESS);
  await assert.rejects(upgradePassLedgerMove({ systemRoot: big.systemRoot, backupRoot: backups(big.systemRoot), report: () => {}, apply: false }),
    /is unreadable \(over 262144 bytes\)/u);
});
