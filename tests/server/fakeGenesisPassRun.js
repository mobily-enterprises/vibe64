// A stand-in for Genesis's pass runs (genesisPassRun.js's adapter), in memory, keyed by session: the contract's six
// steps and their refusals (pass-contract.md, with the Genesis side's amendments), so routing tests drive a pass with no
// Genesis installed. `head` is the session source's HEAD as the test moves it (a commit, a record commit); `reviewed`
// and `verified` count only while their commit is HEAD, as Genesis derives them on read.
const MARKERS = Object.freeze(["started", "read", "fixed", "reviewed", "verified", "finished"]);
const NAMES = Object.freeze({ started: "Start", read: "Read", fixed: "Fix", reviewed: "Review", verified: "Verify", finished: "Finish" });

const refusal = (code, message, details = {}) => Object.assign(new Error(message), { code, statusCode: 409, ...details });

/**
 * @param {{ head?: string, files?: string[], titles?: Record<string, string>, masterOrder?: string[] }} [options]
 *   `files`: what a started run's ledger lists, unread
 */
function createFakeGenesisPassRun({ head = "a".repeat(40), files = ["src/a.js"], titles = {}, masterOrder = [] } = {}) {
  const sessions = new Map();
  const calls = [];
  let clock = 0;
  const fake = { head, calls, sessions };
  const of = (context) => {
    const id = context?.session?.sessionId || "session";
    if (!sessions.has(id)) sessions.set(id, { run: null, done: [], queue: null, records: new Set() });
    return sessions.get(id);
  };
  const title = (pass) => titles[pass] || pass;
  const at = () => new Date(Date.UTC(2026, 11, 26, 0, 0, clock++)).toISOString();

  function markers(run) {
    if (!run) return [];
    return run.steps.filter(({ step, evidence }) => step === "started" || step === "read" || step === "fixed" ||
      (step === "reviewed" && evidence.through === fake.head) || (step === "verified" && evidence.head === fake.head));
  }
  const has = (run, step) => markers(run).some((entry) => entry.step === step);
  const unread = (run) => [...run.ledger.entries()].filter(([, line]) => line.state === "unread" && !line.ticked).map(([file]) => file);
  const waiting = (run) => [...run.ledger.entries()].filter(([, line]) => line.state === "waiting").map(([file]) => file);
  function settleRead(run) {
    if (!has(run, "read") && !unread(run).length && !waiting(run).length) run.steps.push({ step: "read", at: at(), by: "host:vibe64", evidence: {} });
  }
  function status(run, queue) {
    if (!run) return { run: null, queue };
    const present = markers(run).map(({ step }) => step);
    const missing = MARKERS.find((step) => !present.includes(step)) || "finished";
    const n = MARKERS.indexOf(missing) + 1;
    return {
      run: { ...run.record },
      step: { n, of: 6, name: NAMES[missing] },
      steps: markers(run).map((entry) => ({ ...entry })),
      ledger: {
        total: run.ledger.size,
        ticked: [...run.ledger.values()].filter((line) => line.ticked).length,
        leftOut: [...run.ledger.entries()].filter(([, line]) => line.state === "left-out").map(([path, line]) => ({ path, reason: line.info })),
        waiting: waiting(run).map((path) => ({ path, reason: run.ledger.get(path).info })),
        unread: unread(run).slice(0, 50),
        unreadCount: unread(run).length
      },
      findings: run.findings.map((finding) => ({ ...finding })),
      queue
    };
  }
  function begin(state, { pass, scope, request = "", queueId = null }) {
    if (state.run) throw refusal("PASS_RUN_OPEN", `${title(state.run.record.pass)} is open: vibe64-helper pass status, or abandon it.`);
    const kind = scope?.kind === "since-last" && !state.records.has(pass) ? "whole" : scope?.kind || "whole";
    const record = {
      schema: "genesis.pass.v1", runId: `${pass}-2026122${clock}`, pass, title: title(pass), scope: { ...scope, kind },
      startCommit: fake.head, startedAt: at(), request, queueId
    };
    state.run = { record, ledger: new Map(files.map((file) => [file, { state: "unread", info: "", ticked: false }])), findings: [],
      steps: [{ step: "started", at: record.startedAt, by: "host:vibe64", evidence: {} }] };
    settleRead(state.run);
    return { run: { ...record }, ledger: { total: files.length, leftOut: [] }, prompt: `genesis prompt --task ${pass}` };
  }
  const open = (state) => {
    if (!state.run) throw refusal("PASS_NO_RUN", "No pass run is open.");
    return state.run;
  };
  const call = (name, fn) => async (context, input = {}) => {
    calls.push([name, input]);
    return fn(of(context), input, context);
  };

  return Object.assign(fake, Object.freeze({
    stateDir: () => "/fake/genesis/passes",
    start: call("start", (state, input) => begin(state, input)),
    status: call("status", (state) => status(state.run, state.queue)),
    tick: call("tick", (state, { files: named = [] }) => {
      const run = open(state);
      const ticked = [];
      for (const file of named) {
        const line = run.ledger.get(file);
        if (!line) throw refusal("PASS_NOT_IN_LEDGER", `${file} is not on the ledger.`);
        if (!line.ticked) ticked.push(file);
        line.ticked = true;
      }
      settleRead(run);
      return { ticked, already: named.filter((file) => !ticked.includes(file)), unread: unread(run).length };
    }),
    add: call("add", (state, { files: named = [] }) => {
      const run = open(state);
      for (const file of named) run.ledger.set(file, { state: "unread", info: "", ticked: false });
      return { added: named };
    }),
    leaveOut: call("leaveOut", (state, { files: named = [], reason = "", by = "agent" }) => {
      const run = open(state);
      for (const file of named) run.ledger.set(file, { state: by === "person" ? "left-out" : "waiting", info: reason, ticked: false });
      settleRead(run);
      return { leftOut: named };
    }),
    fixAdd: call("fixAdd", (state, { summary, tests = [], files: named = [] }) => {
      const run = open(state);
      const n = run.findings.length + 1;
      run.findings.push({ n, summary, files: named, tests, state: "open" });
      return { n };
    }),
    fixCheck: call("fixCheck", (state, { n, commit, red, green }) => {
      const finding = open(state).findings.find((entry) => entry.n === n);
      if (red?.exit === 0) throw refusal("PASS_FIX_NOT_RED", "The test passed before the fix.");
      if (green?.exit !== 0) throw refusal("PASS_FIX_NOT_GREEN", "The test fails after the fix.");
      Object.assign(finding, { state: "proven", proof: { commit, red, green, by: "host:vibe64" } });
      return { n, state: "proven" };
    }),
    fixDismiss: call("fixDismiss", (state, { n, reason }) => {
      Object.assign(open(state).findings.find((entry) => entry.n === n), { state: "dismissed", reason });
      return { n, state: "dismissed" };
    }),
    step: call("step", (state, input) => {
      const run = open(state);
      const before = MARKERS[MARKERS.indexOf(input.step) - 1];
      if (!has(run, before)) throw refusal("PASS_STEP_OUT_OF_ORDER", `${input.step} needs ${before} first.`, { missing: [before] });
      const unproven = run.findings.filter((finding) => finding.state === "open").map(({ n }) => n);
      if (input.step === "fixed" && unproven.length) {
        throw refusal("PASS_STEP_UNPROVEN", `Finding ${unproven.join(", ")} is open: prove or dismiss it.`, { open: unproven });
      }
      const { step, ...evidence } = input;
      run.steps.push({ step, at: at(), by: "host:vibe64", evidence: { findings: run.findings.length, ...evidence } });
      return status(run, state.queue);
    }),
    finish: call("finish", (state) => {
      const run = open(state);
      const missing = MARKERS.slice(0, 5).filter((step) => !has(run, step));
      if (missing.length || run.findings.some((finding) => finding.state === "open")) {
        throw refusal("PASS_STEPS_MISSING", `The run can't finish: missing ${missing.join(", ")}.`, { missing });
      }
      const records = run.record.scope.kind !== "since";
      const recordCommit = records ? `${run.record.pass.slice(0, 1)}${"0".repeat(39)}`.slice(0, 40) : null;
      if (recordCommit) {
        fake.head = recordCommit;
        state.records.add(run.record.pass);
      }
      run.steps.push({ step: "finished", at: at(), by: "host:vibe64", evidence: { recordCommit } });
      state.done.push(run);
      state.run = null;
      if (state.queue) {
        const item = state.queue.items.find((entry) => entry.runId === run.record.runId);
        if (item) item.state = "finished";
      }
      return { recordCommit, recordedAt: at(), next: null };
    }),
    abandon: call("abandon", (state, { reason }) => {
      const run = open(state);
      run.steps.push({ step: "abandoned", at: at(), by: "person", evidence: { reason } });
      state.done.push(run);
      state.run = null;
      return { abandoned: run.record.runId };
    }),
    queueAdd: call("queueAdd", (state, { passes, scope = "whole", verify = "each", request = "" }) => {
      const order = (pass) => (masterOrder.indexOf(pass) + 1) || Infinity;
      const known = state.queue?.items || [];
      const items = [...known, ...passes.filter((pass) => !known.some((item) => item.pass === pass))
        .map((pass) => ({ pass, state: "queued", runId: null }))].sort((one, other) => order(one.pass) - order(other.pass));
      state.queue = { schema: "genesis.pass-queue.v1", id: state.queue?.id || "queue-1", request, scope, verify, items };
      return { queue: state.queue };
    }),
    queueNext: call("queueNext", (state) => {
      const item = state.queue?.items.find((entry) => entry.state === "queued");
      if (!item) return { next: null };
      const answer = begin(state, { pass: item.pass, scope: { kind: state.queue.scope }, request: state.queue.request, queueId: state.queue.id });
      Object.assign(item, { state: "running", runId: answer.run.runId });
      return answer;
    }),
    queue: call("queue", (state) => ({ queue: state.queue }))
  }));
}

export { createFakeGenesisPassRun };
