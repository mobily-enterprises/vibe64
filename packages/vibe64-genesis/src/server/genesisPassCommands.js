// A `genesis pass …` command line run in the editor's own process, through Genesis's library, answered as Genesis's CLI
// answers it: exit 0 with its JSON, exit 2 with its `PASS_…` refusal, exit 1 with what failed. The pass state lives in
// the editor's private state, which only the editor's own account reaches: on a managed host a command run through the
// execution helper (as the daemon) is refused there with EACCES (26 Dec 2026, the first pass queue started on a managed
// host: "genesis pass queue add failed (exit 1): {"code":"EACCES", ... open '.../plans/passes/queue.json'"}").
// Genesis's own Git commands still go through Vibe64's command spawner and refusals, as every Genesis operation's do
// (runOperation, index.js runGenesisOperation).
import { parseArgs } from "node:util";
import * as genesisCompiler from "genesis-compiler";

// The options of Genesis's `pass` command line (genesis-compiler src/cli.js PASS_OPTIONS) that Vibe64 sends.
const OPTIONS = Object.freeze({
  json: { type: "boolean" },
  "state-dir": { type: "string" },
  ...Object.fromEntries(["whole", "since-last", "checkpoint", "no-next"].map((name) => [name, { type: "boolean" }])),
  ...Object.fromEntries(["since", "request", "by", "pass", "reason", "commit", "red-exit", "red-ref", "green-exit",
    "green-ref", "through", "head", "tree", "exit", "ref", "verify"].map((name) => [name, { type: "string" }])),
  ...Object.fromEntries(["test", "file"].map((name) => [name, { type: "string", multiple: true }]))
});
const TWO_WORD_FORMS = new Set(["fix add", "fix check", "fix dismiss", "step fixed", "step reviewed", "step verified",
  "queue add", "queue next", "queue clear"]);
const number = (value) => value === undefined ? undefined : Number(value);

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
  const form = TWO_WORD_FORMS.has(two) ? two : String(positionals[0] || "");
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
    "fix add": (where) => g.addPassFinding({ ...where, summary: operands[0], tests: values.test, files: values.file ?? [] }),
    "fix check": (where) => g.checkPassFinding({
      ...where,
      n: Number(operands[0]),
      commit: values.commit,
      redExit: number(values["red-exit"]),
      redRef: values["red-ref"],
      greenExit: number(values["green-exit"]),
      greenRef: values["green-ref"],
      by
    }),
    "fix dismiss": (where) => g.dismissPassFinding({ ...where, n: Number(operands[0]), reason }),
    "step fixed": (where) => g.writePassStep({ ...where, step: "fixed" }),
    "step reviewed": (where) => g.writePassStep({ ...where, step: "reviewed", through: values.through }),
    "step verified": (where) => g.writePassStep({
      ...where,
      step: "verified",
      head: values.head,
      tree: values.tree,
      exit: number(values.exit),
      ref: values.ref,
      by,
      checkpoint: Boolean(values.checkpoint)
    }),
    finish: (where) => g.finishPass({ ...where, noNext: Boolean(values["no-next"]) }),
    abandon: (where) => g.abandonPass({ ...where, pass: operands[0], reason }),
    queue: async (where) => ({ queue: await g.passQueue(where) }),
    "queue add": (where) => g.passQueueAdd({
      ...where,
      passes: operands,
      scope: values.whole ? "whole" : "since-last",
      verify: values.verify,
      request: values.request
    }),
    "queue next": (where) => g.passQueueNext(where),
    "queue clear": (where) => g.passQueueClear(where)
  };
  if (args[0] !== "pass" || !Object.hasOwn(forms, form)) {
    throw new TypeError(`genesis ${args.slice(0, 3).join(" ")} is no pass command Vibe64 runs.`);
  }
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
