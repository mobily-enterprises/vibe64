// The pass command line Vibe64 runs in the editor's process (genesisPassCommands.js) takes, for each form it runs,
// exactly the options the installed Genesis's own CLI takes for that form (genesis-compiler src/cli.js PASS_FORMS),
// but those the editor gives Genesis itself, and refuses the rest as the CLI does. 27 Dec 2026, live: `fix add --kind
// harness` failed with ERR_PARSE_ARGS_UNKNOWN_OPTION, the in-process list having drifted from Genesis 1.11.2's.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { runGenesisPassCommand } from "../../packages/vibe64-genesis/src/server/genesisPassCommands.js";

const CLI = path.join(path.dirname(createRequire(import.meta.url).resolve("genesis-compiler")), "cli.js");
// Options every pass form takes in Genesis's CLI.
const COMMON = ["json", "project-root", "root-mode", "stack-package", "state-dir"];
// What the editor gives Genesis itself, never a command line: the project's root, how it is read, and its Stack packages.
const EDITOR_OWN = ["project-root", "root-mode", "stack-package"];
// `fix check --command` has Genesis start the project's test runner, which in the editor's process would run outside the
// execution gateway: Vibe64 runs a fix's red and green on a test machine itself and sends their results.
const REFUSED = { "fix check": ["command"] };
// The forms Vibe64 does not run in the editor: the host reviews and verifies a run with its own checks.
const NOT_RUN = ["review", "verify"];

/** A `const NAME = {…};` table of Genesis's CLI, evaluated as the literal it is. */
async function cliTable(name) {
  const text = await readFile(CLI, "utf8");
  const start = text.indexOf(`const ${name} = {`);
  assert.ok(start >= 0, `genesis-compiler's cli.js has ${name}`);
  const body = text.slice(start + `const ${name} = `.length, text.indexOf("\n};", start) + 2);
  return Function(`"use strict"; return (${body});`)();
}

const sample = (option, type) => (type === "boolean" ? [`--${option}`]
  : [`--${option}=${{ results: "{}", "red-exit": "1", "green-exit": "0", exit: "0" }[option] ?? "x"}`]);
const operandsOf = (form) => ({ "fix check": ["1"], "fix dismiss": ["1"], start: ["deslop"], abandon: ["deslop"] })[form]
  ?? (["tick", "add", "leave-out", "fix add", "queue add"].includes(form) ? ["a"] : []);

/** Whether the in-process command line takes `option` on `form`: it reaches the Genesis call, or is refused before. */
async function takes(form, option, type) {
  let called = false;
  const result = await runGenesisPassCommand({
    projectRoot: "/nowhere",
    args: ["pass", ...form.split(" "), ...operandsOf(form), ...sample(option, type)],
    runOperation: async () => {
      called = true;
      return {};
    }
  });
  assert.equal(called, result.exitCode === 0, `${form} --${option}: ${result.stderr}`);
  return called;
}

test("each pass form takes exactly the options Genesis's CLI takes for it, but the editor's own", async () => {
  const forms = await cliTable("PASS_FORMS");
  const options = await cliTable("PASS_OPTIONS");
  const drift = [];
  for (const [form, { options: own = [] }] of Object.entries(forms)) {
    if (NOT_RUN.includes(form)) continue;
    for (const [option, { type }] of Object.entries(options)) {
      const expected = (COMMON.includes(option) || own.includes(option)) && !EDITOR_OWN.includes(option)
        && !(REFUSED[form] ?? []).includes(option);
      if (await takes(form, option, type) !== expected) drift.push(`${form} --${option}: ${expected ? "refused" : "taken"}`);
    }
  }
  assert.deepEqual(drift, []);
});

// What Genesis's CLI refuses before any call, the in-process command line refuses as it does (exit 1, its code).
test("an option on a form that takes none of it, and results that are no JSON, are refused before Genesis runs", async () => {
  const refused = async (args) => {
    const result = await runGenesisPassCommand({ projectRoot: "/nowhere", args, runOperation: async () => assert.fail("Genesis ran") });
    assert.equal(result.exitCode, 1);
    return JSON.parse(result.stderr).code;
  };
  assert.equal(await refused(["pass", "tick", "--kind=harness", "--", "a.js"]), "CLI_OPTION_NOT_APPLICABLE");
  assert.equal(await refused(["pass", "fix", "check", "1", "--commit", "c", "--results=not json"]), "CLI_ARGUMENT_INVALID");
  assert.equal(await refused(["pass", "status", "--project-root=/"]), "ERR_PARSE_ARGS_UNKNOWN_OPTION");
});
