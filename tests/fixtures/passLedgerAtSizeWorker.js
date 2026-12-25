// A helper ticking a pass's ledger, or a restarted editor, each in a process of its own, over the at-size pass of
// passLedgerAtSize.unit.test.js; `<mode> <setup JSON>`. Each answers one JSON line per line it reads on its input.
// - `tick`: prints "ready" once loaded; each "tick" ticks its next `batch` of `files` (tickPass over read coverage of
//   the session's transcripts) and answers `{ ms, workMs, ticked, unread }`.
// - `editor`: an editor just started: new module instances, empty caches. Prints its first plan read's `{ ms, pass }`;
//   then "watch" reads the ledger over and over until "stop", which answers the read counts it saw; "fold" answers the
//   ledger as this process has folded it; "measure" times a plan read, a refused complete, a plan write (with the
//   source's state, as the agent's plan command takes it) and a tick of `files`, and answers each with its time.
// Each time is its wall-clock `ms` and its `workMs`, the CPU time it took (commandWork.js), which the test bounds.
import path from "node:path";
import { createInterface } from "node:readline";

import { manageWorkPlan, planDirectory, readWorkPlan, readWorkPlanPage } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { readPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import { tickPass } from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";
import { sessionSourceState } from "../../packages/vibe64-terminals/src/server/planSourceChanges.js";
import { createReadCoverage } from "../../packages/vibe64-terminals/src/server/readCoverage/readCoverage.js";
import { timedWork as timed } from "./commandWork.js";

const [mode, setupJson] = process.argv.slice(2);
const setup = JSON.parse(setupJson);
const store = {
  paths: () => ({ sessionRoot: setup.stateRoot, conversationsRoot: path.join(setup.stateRoot, "conversations") }),
  readMetadataValue: async () => ""
};
const context = { runtime: { store }, session: setup.session };
const planFolder = planDirectory(context);
// A command's read coverage, made for it as the editor makes one per command (agentSessionCommand.js coverageFor).
const coverage = () => createReadCoverage({
  sourceRoot: setup.source, connectedRoots: [], transcripts: async () => setup.transcripts, stateDirectory: setup.coverageDirectory, resolveTurn: async () => null
});
const print = (value) => process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);

const planRead = () => manageWorkPlan(context, { operation: "read" }, "junior");
const fold = async () => {
  const ledger = await readPassLedger(planFolder, setup.pass);
  return { ...ledger, files: [...ledger.files] };
};

/** Reads the ledger until `watching.stopped`, keeping each read count that differs from the one before. */
async function watch(watching) {
  const seen = [];
  let reads = 0;
  while (!watching.stopped) {
    const { read } = await readPassLedger(planFolder, setup.pass);
    reads += 1;
    if (seen.at(-1) !== read) seen.push(read);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { reads, seen };
}

async function measure() {
  const read = await timed(planRead);
  const plan = await readWorkPlan(context);
  const complete = await timed(() => manageWorkPlan(context, {
    operation: "complete", expectedRevision: plan.revision, expectedProgressRevision: plan.progressRevision || ""
  }, "review").then(() => null, (error) => ({ code: error.code, params: error.params })));
  const page = await readWorkPlanPage(context);
  const write = await timed(() => manageWorkPlan(context, {
    operation: "write", text: setup.rewrite, expectedRevision: page.revision, expectedProgressRevision: page.progressRevision || "",
    readThrough: page.readThrough
  }, "junior", { agent: true, sourceState: () => sessionSourceState(store, setup.session.sessionId, setup.session) }));
  const tick = await timed(() => tickPass(context, coverage(), { pass: setup.pass, files: setup.files }));
  const after = await timed(planRead);
  return {
    read: { ms: read.ms, workMs: read.workMs, pass: read.result.pass },
    complete: { ms: complete.ms, workMs: complete.workMs, refused: complete.result },
    write: { ms: write.ms, workMs: write.workMs, changed: write.result.revision !== page.revision },
    tick: { ms: tick.ms, workMs: tick.workMs, asked: tick.result.asked, ticked: tick.result.ticked.length, counts: tick.result.counts },
    after: { ms: after.ms, workMs: after.workMs, pass: after.result.pass }
  };
}

const input = createInterface({ input: process.stdin });
if (mode === "tick") {
  let next = 0;
  print("ready");
  for await (const line of input) {
    if (line !== "tick") continue;
    const files = setup.files.slice(next, next += setup.batch);
    const { ms, workMs, result } = await timed(() => tickPass(context, coverage(), { pass: setup.pass, files }));
    print({ ms, workMs, ticked: result.ticked.length, unread: result.stillUnread.count });
  }
} else {
  const first = await timed(planRead);
  print({ ms: first.ms, workMs: first.workMs, pass: first.result.pass });
  let watching = null;
  for await (const line of input) {
    if (line === "watch") {
      const state = { stopped: false };
      watching = { state, seen: watch(state) };
    } else if (line === "stop") {
      watching.state.stopped = true;
      print(await watching.seen);
    } else if (line === "fold") {
      print(await fold());
    } else if (line === "measure") {
      print(await measure());
    }
  }
}
