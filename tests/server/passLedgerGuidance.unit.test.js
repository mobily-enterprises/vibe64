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
import { planCommandSource } from "../../packages/vibe64-terminals/src/server/agentPlanCommand.js";
import { helpersRunningLine } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";

// 26 Dec 2026: passes come out of plans (the owner's decision). A pass makes no plan; its state is Genesis's, which the
// AI reaches only through `vibe64-helper pass`; it runs Genesis's six steps, of which Vibe64 starts it and does the
// review, the final check, the finish and the save; each finding is proven red then green by `fix check` on a test
// machine. Genesis owns the pass prompt: Vibe64 never rewrites it, and composes it with the host's variables
// (GENESIS_PASS_COMMAND, GENESIS_PASS_HOST), so Genesis names Vibe64's command and, from its host mode on, only the
// agent's own steps. Vibe64's session guidance says the host's split.
const run = promisify(execFile);
// Genesis's own pass guidance, as the genesis-compiler Vibe64 composes prompts with installs it.
const GENESIS_PASS_GUIDANCE = path.join(path.dirname(createRequire(import.meta.url).resolve("genesis-compiler")), "..", "prompts", "pass-ledger.txt");
const flat = (text) => text.replace(/\s+/gu, " ");
const HOST_ENV = Object.freeze({ GENESIS_PASS_COMMAND: "vibe64-helper pass", GENESIS_PASS_HOST: "vibe64" });

// The pass run as the pass's AI must read it in the session guidance.
const PROCEDURE = [
  /`vibe64-helper pass status` says where it stands \(Step N of 6\)/u,
  /in batches by directory order, about 6,500 lines a batch\. A file over that, or one a reader couldn't finish, is a batch of its own with explicit line ranges/u,
  /A helper's brief says only what to read and what to report: each finding with its file and lines\. It needs no run line/u,
  /After each batch, run `vibe64-helper pass tick <the batch's files>`/u,
  /`vibe64-helper pass add <file>`/u,
  /`vibe64-helper pass leave-out <file> --reason '<why>'`, which then waits for the person's own Leave out or Add in the chat's Passes/u,
  /commit its fix with the test that proves it, run `vibe64-helper pass fix add '<summary>' --test <file>\.\.\. \[--file <file>\.\.\.\]`, then `vibe64-helper pass fix check <n> --commit <sha>`/u,
  /Vibe64 runs that test on a test machine on the session's HEAD, green there and red there with the commit's other changes reverted \(when they don't revert cleanly, red on the commit's parent with its test files laid on it and green at the commit\), and records both results: never run or report them yourself/u,
  /A finding that needs no change is dismissed with its reason: `vibe64-helper pass fix dismiss <n> --reason '<why>'`/u,
  /A fix never sends a file back to be read\./u,
  /Vibe64 then runs the Review and Deslop of the run's changes \(its findings come back to you the same way\), the final check on test machines, finishes the pass \(its record commit\) and saves/u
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
  /--person/u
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
  assert.match(text, /Of the pass commands Genesis's prompt or a pass's skill names, yours are status, tick, add, leave-out and fix add, check and dismiss: Vibe64 runs start, step, review, verify, finish and queue itself, and abandon is the person's, from the chat's Passes; it refuses them from you, so when your part is done, end your turn\. Run only focused checks: never lint, the whole suite or a final check yourself\./u);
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
