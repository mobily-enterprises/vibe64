// A `genesis pass …` command line run in the editor's own process, through Genesis's library, answered as Genesis's CLI
// answers it: exit 0 with its JSON, exit 2 with its `PASS_…` refusal, exit 1 with what failed. The pass state lives in
// the editor's private state, which only the editor's own account reaches: on a managed host a command run through the
// execution helper (as the daemon) is refused there with EACCES (26 Dec 2026, the first pass queue started on a managed
// host: "genesis pass queue add failed (exit 1): {"code":"EACCES", ... open '.../plans/passes/queue.json'"}").
// Genesis's own Git commands still go through Vibe64's command spawner and refusals, as every Genesis operation's do
// (runOperation, index.js runGenesisOperation).
import { parseArgs } from "node:util";
import * as genesisCompiler from "genesis-compiler";

// Each pass form Vibe64 runs, with the options it takes beyond `--json` and `--state-dir`, exactly as Genesis's own CLI
// takes them (genesis-compiler src/cli.js PASS_FORMS, 1.12.1), but those the editor gives Genesis itself (the project's
// root, how it is read and its Stack packages). `verify` is the host's own step.
// genesisPassCommands.unit.test.js holds this table to the installed Genesis's.
const FORMS = Object.freeze({
  start: ["whole", "since", "since-last", "request"],
  status: [],
  tick: ["by", "pass"],
  add: ["by", "pass"],
  "leave-out": ["reason", "by", "pass"],
  finding: ["commit", "reason"],
  "step reviewed": ["through"],
  review: [],
  "step verified": ["head", "tree", "exit", "ref", "by"],
  finish: ["no-next"],
  abandon: ["reason"],
  queue: [],
  "queue add": ["whole", "since-last", "request"],
  "queue next": [],
  "queue clear": []
});
const COMMON = ["json", "state-dir"];
const BOOLEANS = new Set(["json", "whole", "since-last", "no-next"]);
const OPTIONS = Object.freeze(Object.fromEntries([...new Set([...COMMON, ...Object.values(FORMS).flat()])].map((name) =>
  [name, { type: BOOLEANS.has(name) ? "boolean" : "string" }])));
const number = (value) => value === undefined ? undefined : Number(value);

/** A refusal of the command line itself, with the code Genesis's CLI gives it. */
function cliError(code, message) {
  return Object.assign(new TypeError(message), { code });
}

/**
 * The Genesis library call for one pass command line, as genesis-compiler's CLI (cli-commands.js runPass) makes it.
 * @param {string[]} args the command line after `genesis`: `pass <form> [operands] [options] [-- files]`
 * @returns {(at: object) => Promise<object>} the call, given Genesis's options (its project root and Stack packages)
 */
function passCall(args) {
  const { values, positionals } = parseArgs({
    args: args.slice(1),
    options: OPTIONS,
    allowPositionals: true,
    strict: true
  });
  const two = positionals.length >= 2 ? `${positionals[0]} ${positionals[1]}` : "";
  const form = Object.hasOwn(FORMS, two) ? two : String(positionals[0] || "");
  if (args[0] !== "pass" || !Object.hasOwn(FORMS, form)) {
    throw new TypeError(`genesis ${args.slice(0, 3).join(" ")} is no pass command Vibe64 runs.`);
  }
  const foreign = Object.keys(values).find((name) => !COMMON.includes(name) && !FORMS[form].includes(name));
  if (foreign) throw cliError("CLI_OPTION_NOT_APPLICABLE", `Option --${foreign} is not applicable to pass ${form}.`);
  const operands = positionals.slice(form.split(" ").length);
  const { by, reason } = values;
  const g = genesisCompiler;
  const scope = values.whole ? "whole" : values["since-last"] ? "since-last" : "since";
  const forms = {
    start: (where) => g.startPass({
      ...where,
      pass: operands[0],
      request: values.request,
      since: values.since,
      scope
    }),
    status: (where) => g.passStatus({ ...where, pass: operands[0] ?? null }),
    tick: (where) => g.tickPassFiles({ ...where, pass: values.pass, files: operands, by }),
    add: (where) => g.setPassFiles({ ...where, pass: values.pass, action: "add", files: operands, by }),
    "leave-out": (where) => g.setPassFiles({
      ...where,
      pass: values.pass,
      action: "leave-out",
      files: operands,
      reason,
      by
    }),
    finding: (where) => g.recordPassFinding({ ...where, summary: operands[0], commit: values.commit ?? null, reason: reason ?? null }),
    "step reviewed": (where) => g.writePassStep({ ...where, step: "reviewed", through: values.through }),
    review: (where) => g.passReviewPrompt(where),
    "step verified": (where) => g.writePassStep({
      ...where,
      step: "verified",
      head: values.head,
      tree: values.tree,
      exit: number(values.exit),
      ref: values.ref,
      by
    }),
    finish: (where) => g.finishPass({ ...where, noNext: Boolean(values["no-next"]) }),
    abandon: (where) => g.abandonPass({ ...where, pass: operands[0], reason }),
    queue: async (where) => ({ queue: await g.passQueue(where) }),
    "queue add": (where) => g.passQueueAdd({
      ...where,
      passes: operands,
      scope: values.whole ? "whole" : "since-last",
      request: values.request
    }),
    "queue next": (where) => g.passQueueNext(where),
    "queue clear": (where) => g.passQueueClear(where)
  };
  return (at) => forms[form]({ ...at, stateDir: values["state-dir"] });
}

/**
 * Runs one pass command line through `runOperation` (Vibe64's guarded Genesis operation, which takes the options and
 * gives the Genesis call its Stack packages) and answers as the CLI does.
 * @param {{ projectRoot: string, args: string[], runOperation: (operation: Function, options: object) => Promise<object> }}
 *   input
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
async function runGenesisPassCommand({ projectRoot, args, runOperation }) {
  try {
    const call = passCall(args);
    const result = await runOperation(call, { projectRoot });
    return { exitCode: 0, stdout: `${JSON.stringify(result)}\n`, stderr: "" };
  } catch (error) {
    const code = String(error?.code || "");
    if (code.startsWith("PASS_")) {
      const refusal = { ...error.details, ok: false, code, message: error.message };
      return { exitCode: 2, stdout: `${JSON.stringify(refusal)}\n`, stderr: "" };
    }
    const failure = { code: code || error?.name || "Error", message: String(error?.message || error) };
    return { exitCode: 1, stdout: "", stderr: JSON.stringify(failure) };
  }
}

export { runGenesisPassCommand };
