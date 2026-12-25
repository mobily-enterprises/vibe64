import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { initializeGenesisProject, renderGenesisPrompt } from "../../packages/vibe64-genesis/src/server/index.js";
import { vibe64Driver } from "../../packages/vibe64-genesis/src/server/promptContext.js";
import { workPlanItems } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";
import { planCommandSource } from "../../packages/vibe64-terminals/src/server/agentPlanCommand.js";
import { planDirectory } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { createPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import { PASS_USAGE, createAgentPassCommand } from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";
import { helpersRunningLine } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";

// 24 Dec 2026: a pass keeps its files in a ledger beside its plan, so the plan holds only the work, and what the pass's
// AI reads says how to work with it: start the ledger, read in batches, tick after each, fix what it finds. Genesis
// 1.10.66's DEEP RUN still asks for a `Deep run:` first line, parts with Files: lines, that line in every helper's
// brief, a host refusing a part's tick, accepting a part as it is and a coverage check (the gate that made plan commands
// take 80 s and more, and sent 214 files back to be read for one missing brief line, 23 Dec 2026).
const run = promisify(execFile);

// The ledger workflow, as the pass's AI must read it (whitespace as Genesis or Vibe64 wraps it).
const WORKFLOW = [
  /run `vibe64-helper pass start --pass review --request 'Review the whole app\.'`/u,
  /Tell the person at once, in one short paragraph, what it printed: the files to read, and which it leaves out and why\. Never wait for an answer/u,
  /in batches by directory order, about 6,500 lines a batch\. A file over that, or one a reader couldn't finish, is a batch of its own with explicit line ranges/u,
  /A helper's brief says only what to read and what to report: each finding with its file and lines\. It needs no run line/u,
  /After each batch, run `vibe64-helper pass tick <the batch's files>`/u,
  /Each finding becomes a fix item on the plan with its test\. A fix never sends a file back to be read\./u,
  /The plan holds only the work \(the readers' batches, the findings and their fixes\): no `Files:` lines, no parts and no `Deep run:` line\./u,
  /The pass is done when `vibe64-helper pass status` shows nothing unread, nothing waiting for the person, and every fix is proven\./u,
  // A file the AI leaves out, at the person's word or not, waits for the person's own Leave out (the owner's decision 34,
  // 24 Dec 2026); what the start leaves out by its rules needs no one.
  /what it leaves out by its rules needs no one\./u,
  /A file you leave out, at their word or on your own, still holds the pass open: it waits for the person's own Leave out or Add in the chat's Passes, which only they can do, so tell them which files wait and why/u,
  // A reader batch's item has no test of its own: its proof is the ledger's ticks, written as the plan's by-hand proof,
  // and its Item coverage line names the ledger (every full tick needs a passed check or a Checked: by hand line).
  /A readers' batch item has no test: once `vibe64-helper pass tick` has ticked its files, write under it `Checked: by hand — no test covers reading; its files are ticked on the pass's ledger` and full-tick it; its Item coverage line names the ledger's ticks\./u
];
// The Checked line the guidance gives a batch item, as the plan reads it: a proof by hand.
const BATCH_PROOF = "Checked: by hand — no test covers reading; its files are ticked on the pass's ledger";
// What Genesis's DEEP RUN says that the ledger replaces, each by words of its own instruction.
const REPLACED = [
  /Its first line is exactly this, the run's request word for word/u,
  /^ {2}Deep run: /mu,
  /each part is a checklist item with an indented\s+`Files:` line/u,
  /The parts together cover the inventory exactly/u,
  /The host may check this and refuse the checklist/u,
  /A file the run's own commits change after it was read stays read/u,
  /A part too big to read in full is split into smaller parts/u,
  /Every helper agent's brief carries the checklist's `Deep run:` line/u,
  /Only the person accepts\s+a part as it is/u,
  /When the host offers a read-coverage check/u,
  /give\s+each part to its own agent/u
];

test("the pass prompt Vibe64 composes gives the ledger workflow in place of the deep run's parts, brief line and acceptance", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-guidance-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await run("git", ["init", "-q", "--initial-branch=main"], { cwd: root });
  await initializeGenesisProject({ projectRoot: root });
  await writeFile(path.join(root, "genesis", "blueprint.md"), "# Blueprint\n\nA small app whose people keep a list of contacts.\n");
  await writeFile(path.join(root, "app.js"), "export const app = 1;\n");
  await run("git", ["add", "-A"], { cwd: root });
  await run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "app"], { cwd: root });

  const rendered = await renderGenesisPrompt({
    environment: process.env,
    action: { genesisTask: "review" },
    input: { request: "Review the whole app.", automaticGenesisTask: true },
    onGenesisUnavailable: (error) => { throw error; },
    projectRoot: root
  });
  assert.equal(rendered.context.task, "review");
  const deepRun = rendered.prompt.slice(rendered.prompt.indexOf("\nDEEP RUN\n"), rendered.prompt.indexOf("\nPASS REPORT\n"));
  assert.ok(deepRun.length > 1000, "the prompt has its DEEP RUN section");
  for (const words of WORKFLOW) assert.match(deepRun.replace(/\s+/gu, " "), words);
  for (const words of REPLACED) assert.doesNotMatch(rendered.prompt, words);
  // The rest of Genesis's DEEP RUN stays as Genesis wrote it: the inventory, reading in full, evidence, commits, report.
  for (const heading of ["The ledger", "The inventory", "Every file read in full", "Ticks need evidence a reader can check",
    "Batches and several agents", "Changes and commits", "Report"]) {
    assert.match(deepRun, new RegExp(`\\n\\n${heading}\\n\\n- `, "u"), heading);
  }
  assert.match(deepRun, /Search never counts as reading/u);
  assert.match(deepRun, /Commit your own work as you go/u);
  assert.match(deepRun, /writes its final report to `<pass folder>\/<helper id>-report\.md`/u);
  assert.match(deepRun, /make one cross-subsystem pass for what no batch alone can see/u);
  assert.ok(deepRun.indexOf("\nThe ledger\n") < deepRun.indexOf("\nThe inventory\n"), "the ledger comes first, where the checklist was");
  // No part is left anywhere in it, the report's account of how the run was done included: the run works in batches.
  assert.doesNotMatch(deepRun.replaceAll("no parts", ""), /\bparts\b/u);
  assert.match(deepRun.replace(/\s+/gu, " "), /with several agents \(how many, over which batches\), or as one agent working through the batches in turn/u);
});

test("a readers' batch item proven as the guidance says reads as proven by hand", () => {
  const { items } = workPlanItems(`# Review\n\n- [x] 1. Read batch 1: src/server/\n  ${BATCH_PROOF}\n`);
  assert.deepEqual([items[0].status, items[0].byHand], ["byHand", BATCH_PROOF.replace(/^Checked: by hand — /u, "")]);
});

test("every session's guidance says how a pass works with its ledger, for a prompt or skill Vibe64 does not compose", () => {
  const guidance = vibe64Driver({ scope: "session", conversationKind: "main",
    session: { managedDatabaseRefresh: false, managedEnvironment: false, managedGit: false, managedPreview: false } });
  const flat = guidance.replace(/\s+/gu, " ");
  assert.match(flat, /Pass ledgers: Vibe64 keeps a Genesis pass's files in its own ledger, one line a file/u);
  assert.match(flat, /run `vibe64-helper pass start --pass <pass id> --request '<the pass's request, word for word>'`/u);
  for (const words of WORKFLOW.slice(1)) assert.match(flat, words);
  assert.match(flat, /This replaces what Genesis's DEEP RUN or a pass's skill says about the checklist's `Deep run:` first line, parts and their `Files:` lines, the run line in every helper's brief, a host refusing a part's tick, accepting a part as it is and the read-coverage check\./u);
});

test("the plan command's help and a resumed turn's helpers line say the ledger's words, not the deep run's", () => {
  const help = planCommandSource("VIBE64_CONTROL", "/control.json");
  assert.match(help, /A pass\\'s plan holds only the work \(its readers\\' batches, its findings and their fixes\): no Deep run: line, no parts and no Files: lines\./u);
  assert.match(help, /vibe64-helper pass start/u);
  assert.doesNotMatch(help, /A deep run\\'s plan starts with a line Deep run:/u);
  assert.doesNotMatch(help, /indented Files: line/u);
  assert.doesNotMatch(help, /only the person accepts a part as it is/u);
  assert.equal(helpersRunningLine([{ id: "a1b2", kind: "local_agent", label: "Read src/server" }]),
    "These helpers were running: a1b2 (Read src/server). Resume each by its id with SendMessage rather than starting it again.");
});

test("vibe64-helper pass start starts the ledger with the pass and its request, and prints the counts and what to tell the person", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-start-command-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessionRoot = path.join(root, "session");
  const store = {
    paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }),
    readSession: async () => ({ metadata: { source_path: "/source" } })
  };
  const started = [];
  const changed = [];
  const command = createAgentPassCommand({
    runInSessionProject: (_sessionId, operation) => operation({ store, descriptor: { metadata: { source_kind: "session_clone" } }, sourceRoot: "/source" }),
    coverageFor: async () => assert.fail("start asks no read coverage"),
    // The pass pages follow a new ledger at once (passRunPage.js's refreshSoon).
    ledgerChanged: (change) => { changed.push(change); },
    // The first run (passLedgerStart.js): it makes the ledger beside the plan and answers the words for the person.
    startLedger: async (context, options) => {
      started.push({ session: context.session, folder: planDirectory(context), options });
      await createPassLedger(planDirectory(context), { pass: options.pass, request: options.request, run: "first",
        base: "a".repeat(40), since: null, start: "2026-12-24T09:00:00.000Z" },
      [{ path: "src/a.js" }, { path: "src/b.js" }, { path: "package-lock.json", state: "left-out", info: "lockfile" }]);
      return { pass: options.pass, total: 3, unread: 2, leftOut: { lockfile: 1 }, leftOutFiles: { lockfile: ["package-lock.json"] },
        text: "Listed 2 files to read for the review pass; left out 1: 1 lockfile (package-lock.json). Reading starts now; name any file to add." };
    }
  });
  const answer = await command("session-1", { args: ["start", "--pass", "review", "--request", "Review the whole app."] });
  assert.deepEqual(started, [{
    session: { metadata: { source_path: "/source" }, id: "session-1", sessionId: "session-1" },
    folder: path.join(sessionRoot, "plans"),
    options: { pass: "review", request: "Review the whole app." }
  }]);
  assert.equal(answer.text, "The review pass: read 0 of 2, unread 2, left out 1.\n" +
    "Listed 2 files to read for the review pass; left out 1: 1 lockfile (package-lock.json). Reading starts now; name any file to add.");
  assert.deepEqual(answer.pass.counts, { read: 0, unread: 2, leftOut: 1, waiting: 0, total: 3 });
  assert.deepEqual(changed, [{ sessionId: "session-1", sourceRoot: "/source" }], "a start refreshes the pass pages once");
  // --request=… reads as --request …; the pass and its request are both needed, and start takes no files.
  await command("session-1", { args: ["start", "--pass=data-pass", "--request=Data pass the whole app."] });
  assert.deepEqual(started[1].options, { pass: "data-pass", request: "Data pass the whole app." });
  // The owner's choice, 24 Dec 2026: Passes' "Read every file again" is a real full read, even for a pass done before:
  // --every-file starts the ledger with no commit to count from (since: null), so it lists every file.
  await command("session-1", { args: ["start", "--pass", "ux-pass", "--request", "UX pass the whole app.", "--every-file"] });
  assert.deepEqual(started[2].options, { pass: "ux-pass", request: "UX pass the whole app.", since: null });
  for (const [args, code] of [[["start", "--request", "Review the whole app."], "vibe64_pass_command_pass_required"],
    [["start", "--pass", "review"], "vibe64_pass_command_request_required"],
    [["start", "--pass", "review", "--request", "Review the whole app.", "src/a.js"], "vibe64_pass_command_files_unread"],
    [["start", "--pass", "review", "--request", "Review the whole app.", "--person"], "vibe64_pass_command_option_unknown"]]) {
    await assert.rejects(command("session-1", { args }), { code }, args.join(" "));
  }
  assert.equal(started.length, 3, "a refused start starts nothing");
  assert.match(PASS_USAGE, /^Usage: vibe64-helper pass start --pass <id> --request <the pass's request, word for word> \[--every-file\]$/mu);
});
