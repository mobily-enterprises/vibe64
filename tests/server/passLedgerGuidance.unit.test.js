import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { initializeGenesisProject, renderGenesisPrompt } from "../../packages/vibe64-genesis/src/server/index.js";
import { PERSON_ACTS_INSTRUCTION, VIBE64_PLAN_COMMAND_INSTRUCTIONS, vibe64Driver } from "../../packages/vibe64-genesis/src/server/promptContext.js";
import { assistantPassReviewMessage } from "../../packages/vibe64-runtime/src/shared/assistantFinishing.js";
import { planCommandSource } from "../../packages/vibe64-terminals/src/server/agentPlanCommand.js";
import { PASS_USAGE } from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";
import { helpersRunningLine } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";

// 26 Dec 2026: passes come out of plans (the owner's decision). A pass makes no plan; its state is Genesis's, which the
// AI reaches only through `vibe64-helper pass`. 28 Dec 2026, the owner: a pass reads, fixes (each finding recorded with
// `pass finding`, its commit or why not), is reviewed and runs its tests once at the end; no finding is checked on its
// own, and the AI takes its recommended option instead of asking. Genesis owns the pass prompt: Vibe64 never rewrites
// it, and composes it with the host's variables (GENESIS_PASS_COMMAND, GENESIS_PASS_HOST), so Genesis names Vibe64's
// command and, from its host mode on, only the agent's own steps. Vibe64's session guidance says the host's split.
const run = promisify(execFile);
// Genesis's own pass guidance, as the genesis-compiler Vibe64 composes prompts with installs it.
const GENESIS_PASS_GUIDANCE = path.join(path.dirname(createRequire(import.meta.url).resolve("genesis-compiler")), "..", "prompts", "pass-ledger.txt");
const flat = (text) => text.replace(/\s+/gu, " ");
const HOST_ENV = Object.freeze({ GENESIS_PASS_COMMAND: "vibe64-helper pass", GENESIS_PASS_HOST: "vibe64" });

// The pass run as the pass's AI must read it in the session guidance.
const PROCEDURE = [
  /`vibe64-helper pass status` says where it stands and lists what is unread/u,
  /in batches by directory order, about 6,500 lines a batch\. A file over that, or one a reader couldn't finish, is a batch of its own with explicit line ranges/u,
  /A helper's brief says only what to read and what to report: each finding with its file and lines\. It needs no run line/u,
  /After each batch, run `vibe64-helper pass tick <the batch's files>`/u,
  /`vibe64-helper pass add <file>`/u,
  /`vibe64-helper pass leave-out <file> --reason '<why>'`, which then waits for the person's own Leave out or Add in the chat's Passes/u,
  /Fix each finding in a commit of its own, with its test where it changes what the code does, and record it: `vibe64-helper pass finding '<what and why>' --commit <sha>`/u,
  /A finding you don't fix is recorded with why not: `vibe64-helper pass finding '<what>' --reason '<why not>'`/u,
  /Never run a check per finding: once your fixes are in, run the focused tests of what you changed together, in one check naming every file\./u,
  /A fix never sends a file back to be read\./u,
  /Where you would ask the person, take your recommended option, say which in your reply, and go on: a pass never waits on a question\./u,
  /When nothing is unread or waiting, every finding is recorded, your focused tests pass and nothing is uncommitted, end your turn\./u,
  /Vibe64 then has the run's whole diff reviewed, tests included \(its findings come back to you the same way\), finishes the pass \(its record commit\) and saves\. A pass has no final check: the whole Verification runs only when the person asks for it\./u
];
// What the old plan-bound guidance said.
const GONE = [
  /holds only the work/u,
  /fix item on the plan/u,
  /readers' batch item/u,
  /no test covers reading/u,
  /the plan is the run's checklist/u,
  /A plan already there for this run/u,
  /vibe64-helper pass start/u,
  /--person/u,
  // What the per-finding proof and the pass's final check said (28 Dec 2026: findings are only recorded, a pass runs its
  // focused tests and finishes after its review, and the whole Verification runs only when the person asks).
  /pass fix/u,
  /proven or dismissed/u,
  /Step N of 6/u,
  /Run only focused checks/u,
  /final check on|as the final check|tests run once|verify, finish/u
];

test("the pass prompt Vibe64 composes is Genesis's own, word for word, rendered with the host's variables", async (t) => {
  const saved = Object.fromEntries(Object.keys(HOST_ENV).map((name) => [name, process.env[name]]));
  for (const name of Object.keys(HOST_ENV)) delete process.env[name];
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-guidance-"));
  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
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
  // Genesis read the host's variables when it composed the prompt.
  for (const [name, value] of Object.entries(HOST_ENV)) assert.equal(process.env[name], value, name);
  // Genesis's pass guidance is in the prompt exactly as Genesis writes it for this host: its `[host]` blocks in place of
  // its `[standalone]` ones (GENESIS_PASS_HOST), its command and host Vibe64's, and nothing of it is rewritten (the
  // request, Genesis's own, aside).
  const source = (await readFile(GENESIS_PASS_GUIDANCE, "utf8")).trim();
  assert.match(source, /^\[standalone\]\n[\s\S]*?^\[host\]\n[\s\S]*?^\[end\]\n/mu, "Genesis's guidance has blocks for a host");
  const guidance = source
    .replace(/^\[standalone\]\n[\s\S]*?(?:^\[host\]\n([\s\S]*?))?^\[end\]\n/gmu, (_, hosted = "") => hosted)
    .replace(/^\[host\]\n([\s\S]*?)^\[end\]\n/gmu, (_, hosted) => hosted)
    .replaceAll("{passCommand}", HOST_ENV.GENESIS_PASS_COMMAND).replaceAll("{passHost}", HOST_ENV.GENESIS_PASS_HOST)
    .replaceAll("{pass}", "review");
  const pieces = guidance.split("{request}");
  assert.ok(pieces.length > 1 && pieces.every((piece) => piece.length > 200));
  for (const piece of pieces) assert.ok(rendered.prompt.includes(piece), "Genesis's PASS LEDGER is in the prompt as it is");
  assert.doesNotMatch(rendered.prompt, /^\[(?:standalone|host|end)\]$/mu, "no block marker is left");
  assert.doesNotMatch(rendered.prompt, /vibe64-helper pass start review --whole/u, "the host starts the run, not the AI");
  assert.doesNotMatch(rendered.prompt, /`genesis pass\b/u);
});

test("the host's variables are one constant, and the pass adapter runs Genesis with them", async () => {
  const { GENESIS_PASS_HOST_ENV } = await import("../../packages/vibe64-genesis/src/server/index.js");
  assert.deepEqual(GENESIS_PASS_HOST_ENV, HOST_ENV);
  assert.ok(Object.isFrozen(GENESIS_PASS_HOST_ENV));
});

test("every session's guidance says how a pass runs, for a prompt or skill Vibe64 does not compose", () => {
  const guidance = vibe64Driver({ scope: "session", conversationKind: "main",
    session: { managedDatabaseRefresh: false, managedEnvironment: false, managedGit: false, managedPreview: false } });
  const text = flat(guidance);
  assert.match(text, /Passes: a Genesis pass runs in no plan, never in `vibe64-helper plan`: its state is Genesis's, which Vibe64 keeps where no agent writes, reached only through `vibe64-helper pass`/u);
  assert.match(text, /Vibe64 starts a pass and says so in the pass's turn/u);
  // A run "since it last ran" counts from the pass's own record; one over another commit finishes with no record.
  assert.match(text, /A pass "since it last ran" runs since its last record \(since-last\), never since another commit, whose run finishes without a record/u);
  for (const words of PROCEDURE) assert.match(text, words);
  for (const words of GONE) assert.doesNotMatch(text, words);
  // The host's split: of the commands Genesis names, the AI's are its own steps; the rest are Vibe64's or the person's.
  assert.match(text, /Of the pass commands Genesis's prompt or a pass's skill names, yours are status, tick, add, leave-out and finding: Vibe64 runs start, step, review, finish and queue itself, and abandon is the person's, from the chat's Passes; it refuses them from you, so when your part is done, end your turn\. Run only focused tests: never the whole suite\./u);
  assert.doesNotMatch(text, /DEEP RUN/u);
  // The plan commands' guidance and the person's acts no longer put a pass in a plan or a leave-out as the person's.
  assert.match(flat(VIBE64_PLAN_COMMAND_INSTRUCTIONS), /A Genesis pass runs in no plan: its state is Genesis's, reached only through `vibe64-helper pass`; never make or write a plan for one, even where Genesis says its checklist is a plan or names a file for it/u);
  assert.doesNotMatch(VIBE64_PLAN_COMMAND_INSTRUCTIONS, /is the plan it runs in/u);
  assert.match(flat(PERSON_ACTS_INSTRUCTION), /`vibe64-helper pass leave-out <file> --reason '<why>'`, then tell them it waits for their own Leave out in the chat's Passes/u);
  assert.doesNotMatch(PERSON_ACTS_INSTRUCTION, /--person/u);
});

test("the plan command's help describes no pass plan, and a resumed turn's helpers line is unchanged", () => {
  const help = planCommandSource("VIBE64_CONTROL", "/control.json");
  assert.match(help, /A Genesis pass runs in no plan: never make, write or queue one for it; its state is Genesis\\'s, reached through vibe64-helper pass \(--help\), which says where it stands\./u);
  for (const words of [/A pass\\'s plan/u, /readers\\' batches/u, /vibe64-helper pass start/u, /Deep run: line/u, /indented Files: line/u,
    /only the person accepts a part as it is/u]) {
    assert.doesNotMatch(help, words);
  }
  assert.equal(helpersRunningLine([{ id: "a1b2", kind: "local_agent", label: "Read src/server" }]),
    "These helpers were running: a1b2 (Read src/server). Resume each by its id with SendMessage rather than starting it again.");
});

// 28 Dec 2026, the owner: a finding is only a record, its fix commit or why it isn't fixed, and the pass's tests run
// once, at its end. The pass command's help and the run's Review and Deslop say so, and ask for no check per finding.
test("the pass command's help and a pass's review record findings with pass finding and ask for no fix check", () => {
  assert.match(PASS_USAGE, /^ {2}vibe64-helper pass finding "<what and why>" --commit <sha>$/mu);
  assert.match(PASS_USAGE, /^ {2}vibe64-helper pass finding "<what>" --reason "<why not fixed>"$/mu);
  assert.match(flat(PASS_USAGE), /It runs nothing: never run a check per finding; run the focused tests of what you changed together, once your fixes are in\./u);
  assert.match(flat(PASS_USAGE), /A pass has no final check: the whole Verification runs only when the person asks\./u);
  const review = assistantPassReviewMessage({ title: "Security pass" });
  assert.match(review, /^Security pass's Review and Deslop: the run read every file on its ledger and recorded each finding/u);
  assert.match(review, /read the whole diff, tests included/u);
  assert.match(review, /refuse a weakened assertion, a deleted check or a behaviour fix with no test\./u);
  assert.match(review, /fix it in a commit of its own and record it with vibe64-helper pass finding "<what and why>" --commit <sha>, or, left unfixed, with --reason "<why not>"/u);
  assert.match(review, /Run the focused tests of what you changed together, in one check naming every file, never a check per finding and never the whole test suite: a pass has no final check, and the whole Verification runs only when the person asks for it\./u);
  assert.match(review, /Done: every finding is recorded \(vibe64-helper pass status\), your focused tests pass and nothing is uncommitted/u);
  assert.match(review, /Where you would ask the person, take your recommended option, say which in your final reply, and go on\./u);
  for (const text of [PASS_USAGE, review]) {
    assert.doesNotMatch(text, /fix add|fix check|fix dismiss|proven or dismissed|see it fail|--kind|--break|runs the final check|tests run once/u);
  }
  assert.doesNotMatch(review, /Needs you|numbered questions/u, "a pass's review asks the person nothing");
});
