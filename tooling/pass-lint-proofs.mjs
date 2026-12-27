#!/usr/bin/env node
// Lists a project's pass findings recorded as proven by a run that linted their test files instead of running them
// (26 Dec 2026, the operator: from 23 Dec a Verification part that lints took a fix check's files when the Stack listed
// it before its tests, so its green run proved findings whose tests never ran). Read only.
//
// Usage: node tooling/pass-lint-proofs.mjs <project source> --checks <check-runs.json> --passes <pass state folder>...
//   <project source>: the project's source folder, whose Stack (genesis/stack.md) and package.json say which
//     Verification parts lint, as a fix check routes them (planItemChecks.js readStackChecks, testFileRunners.js);
//   --checks: the project's check records (`checks/check-runs.json` in its state), which name what each run ran;
//   --passes: a folder holding Genesis pass state (each `<pass>/run/` and `<pass>/done/<runId>/` with its
//     findings.jsonl), searched whole; give it once per folder.
//
// A finding's proof names its red and green runs (`--red-ref`, `--green-ref`): since 26 Dec each reference names the
// Verification part and runner it ran with (`chk_1 ran unit: node --test`), read as it is. An earlier reference names
// only run ids, looked up in the check records: a record keeps its Verification command, so a run of a part that
// lints is told by it. A run the records no longer keep (they keep the newest 2000), or a proof that names no run,
// can't be told: those are listed as unknown. A part is judged by the Stack as the source has it now, not as the
// fix commit had it. Exit 0 with nothing found, 1 when a proof ran a linter, 2 for a usage error.
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LINTER_NAMES, namedFilesPlan } from "../packages/vibe64-genesis/src/server/testFileRunners.js";
import { FIX_COMMIT_PAIR, FIX_ON_CURRENT_TREE, FIX_ON_PARENT } from "../packages/vibe64-terminals/src/server/passProof.js";
import { readStackChecks } from "../packages/vibe64-terminals/src/server/planItemChecks.js";

const LINTERS = LINTER_NAMES.split(", ");
// Where a reference's runners end: its runs new before the fix, or (since 27 Dec, F55) the mode and commits it ran on,
// the commit pair's in a reference written before F67.
const RAN = new RegExp(`(?:^| )ran (.+?)(?= new-on-| ${FIX_ON_CURRENT_TREE} | ${FIX_ON_PARENT} | ${FIX_COMMIT_PAIR} |$)`, "u");

/** Every findings.jsonl under `root`, with the pass and run its folder names. */
async function findingFiles(root) {
  const found = [];
  const walk = async (folder) => {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const at = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(at);
      else if (entry.name === "findings.jsonl") {
        const parts = path.relative(root, folder).split(path.sep);
        const done = parts.at(-2) === "done";
        found.push({ file: at, pass: parts.at(done ? -3 : -2) || "", run: done ? parts.at(-1) : "open" });
      }
    }
  };
  await walk(path.resolve(root));
  return found;
}

/** Each finding's last row: a proven one's proof. */
async function provenFindings(file) {
  const text = await readFile(file, "utf8").catch(() => "");
  const last = new Map();
  for (const line of text.split("\n")) {
    try {
      const row = JSON.parse(line);
      if (Number.isInteger(row?.n)) last.set(row.n, row);
    } catch {
      // A torn or empty line: Genesis skips it too.
    }
  }
  return [...last.values()].filter((row) => row.state === "proven" && row.proof);
}

/** Whether a Verification command lints, as a proof's plan judges it (namedFilesPlan's `lints`). */
const lintsWith = (argv, scripts) => namedFilesPlan({ argv, files: [], scripts, tests: true }).lints || null;

/**
 * What one side of a proof ran: `{ lint, what }` with `lint` the linter's name or null, or `{ unknown }` saying why it
 * can't be told.
 */
function judgeRef(ref, { records, stack }) {
  const text = String(ref || "");
  const ran = RAN.exec(text);
  if (ran) {
    const parts = ran[1].split("; ").map((part) => part.slice(part.lastIndexOf(": ") + 2));
    return { lint: parts.find((runner) => LINTERS.includes(runner)) || null, what: ran[1] };
  }
  const ids = text.split(" ").filter((word) => word && !word.startsWith("new-on-"));
  if (!ids.length) return { unknown: "it names no run (each test file was new before the fix)", none: true };
  const judged = [];
  for (const id of ids) {
    const record = records.get(id);
    if (!record) return { unknown: `check ${id} is no longer in the check records` };
    const argv = (record.argv || []).map(String);
    const entry = stack.verification.find(({ argv: declared }) => declared.length < argv.length
      && declared.every((word, index) => word === argv[index]) && argv[declared.length] === "--");
    const command = entry ? (stack.testFiles.find(({ label }) => label === entry.label)?.argv || entry.argv) : argv;
    judged.push({ lint: lintsWith(command, stack.scripts), what: `${entry ? `${entry.label}: ` : ""}${record.command || argv.join(" ")}` });
  }
  return { lint: judged.find((run) => run.lint)?.lint || null, what: judged.map((run) => run.what).join("; ") };
}

/**
 * The proofs whose red or green ran a linter (`linted`), and those that can't be told (`unknown`).
 * @param {{ source: string, checks: string, passes: string[], stack?: object }} input stack: the Stack's checks as
 *   readStackChecks reads them, read from `source` when not given
 */
async function lintProofs({ source, checks, passes, stack: given = null }) {
  const stack = given || await readStackChecks(path.resolve(source));
  const parsed = JSON.parse(await readFile(checks, "utf8"));
  const records = new Map((parsed.records || []).filter((record) => record?.kind === "check-run").map((record) => [String(record.runId), record]));
  const linted = [];
  const unknown = [];
  for (const root of passes) {
    for (const { file, pass, run } of await findingFiles(root)) {
      for (const finding of await provenFindings(file)) {
        const where = { pass, run, n: finding.n, commit: finding.proof.commit, by: finding.proof.by };
        for (const side of ["red", "green"]) {
          const judged = judgeRef(finding.proof[side]?.ref, { records, stack });
          if (judged.lint) linted.push({ ...where, side, linter: judged.lint, ran: judged.what });
          else if (judged.unknown && !(judged.none && side === "red")) unknown.push({ ...where, side, why: judged.unknown });
        }
      }
    }
  }
  return { linted, unknown };
}

function usage(message) {
  process.stderr.write(`${message}\nUsage: node tooling/pass-lint-proofs.mjs <project source> --checks <check-runs.json> --passes <folder>...\n`);
  process.exit(2);
}

async function main(args) {
  const input = { source: "", checks: "", passes: [] };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--checks") input.checks = args[++index] || "";
    else if (arg === "--passes") input.passes.push(args[++index] || "");
    else if (!arg.startsWith("-") && !input.source) input.source = arg;
    else usage(`Unknown argument: ${arg}`);
  }
  if (!input.source || !input.checks || !input.passes.length || input.passes.includes("")) usage("Name the source, --checks and --passes.");
  const { linted, unknown } = await lintProofs(input);
  for (const proof of linted) {
    process.stdout.write(`LINTED ${proof.pass} run ${proof.run} finding ${proof.n} commit ${proof.commit}: its ${proof.side} run ` +
      `ran ${proof.linter} (${proof.ran})\n`);
  }
  for (const proof of unknown) {
    process.stdout.write(`UNKNOWN ${proof.pass} run ${proof.run} finding ${proof.n} commit ${proof.commit}: its ${proof.side} run ` +
      `can't be told: ${proof.why}\n`);
  }
  process.stdout.write(`${linted.length} proof side(s) ran a linter; ${unknown.length} can't be told.\n`);
  process.exitCode = linted.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) await main(process.argv.slice(2));

export { lintProofs };
