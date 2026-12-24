import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { passPlanChange } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import { createAssistantRoutingPlanFinish } from "../../packages/vibe64-terminals/src/server/assistantRoutingPlanFinish.js";
import { manageWorkPlan, planDirectory } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { appendPassTicks, createPassLedger } from "../../packages/vibe64-terminals/src/server/passLedger.js";
import { createAgentPassCommand, leaveOutOfPass } from "../../packages/vibe64-terminals/src/server/passLedgerCommands.js";
import {
  ANNOUNCED_METADATA,
  createPassesCommandGroup,
  createPassRunPages,
  PAGES_METADATA,
  passRunPageData,
  REFRESH_MIN_INTERVAL_MS
} from "../../packages/vibe64-terminals/src/server/passRunPage.js";

// `vibe64-helper passes page`: the session's pass or Master pass as a page everyone on the project can open, from
// Genesis's run status (genesis.pass-run.v1). The command publishes it once, then replaces its data; a pass's plan
// change updates each page that exists, with its own run, at most every 30 seconds (a change inside them is sent once
// they pass), and never fails its caller.

const STATUS = {
  schema: "genesis.pass-run.v1",
  run: "master-pass",
  request: "Master pass the whole app.",
  state: "running",
  step: { pass: "security-pass", kind: "catch-up", round: 1 },
  passes: [{ id: "review", title: "Review", state: "settled", runs: [], questions: [] }],
  catchUps: [],
  bounces: [],
  changes: []
};

// With a session root, the session's store keeps its plans there, as a session's does.
function world({ status = STATUS, failInspect = false, gitDirectory = null, sessionRoot = null } = {}) {
  let clock = Date.parse("2026-12-18T10:00:00Z");
  const metadata = new Map();
  const calls = [];
  const warnings = [];
  const scheduled = [];
  const gitAsked = [];
  let published = 0;
  // Each page's current version, as the pages service keeps it: every write adds one. An archived page stays readable.
  const versions = new Map([["page-1", 1], ["page-2", 1]]);
  const archived = new Set();
  const written = (id) => {
    versions.set(id, (versions.get(id) || 0) + 1);
    return { id, title: "Passes: Master pass", link: `/app/project/shop/pages/${id}`, version: versions.get(id) };
  };
  const pages = {
    publishPage: async (input) => {
      calls.push(["publish", input]);
      const id = `page-${++published}`;
      versions.set(id, 1);
      return { ok: true, page: { id, title: input.title, link: `/app/project/shop/pages/${id}`, version: 1 } };
    },
    updatePageData: async (input) => {
      calls.push(["data", input]);
      return { ok: true, page: written(input.pageId) };
    },
    updatePage: async (input) => {
      calls.push(["layout", input]);
      return { ok: true, page: written(input.pageId) };
    },
    // A page that doesn't exist is refused as the pages service refuses it.
    readPage: async ({ pageId }) => {
      if (!versions.has(pageId)) throw Object.assign(new Error(`No page ${pageId} exists in this project.`), { code: "vibe64_pages_not_found", status: 404 });
      return { ok: true, page: { id: pageId, version: versions.get(pageId), archived: archived.has(pageId) } };
    }
  };
  const store = {
    readMetadataValue: async (_sessionId, key) => metadata.get(key) || "",
    writeMetadataValue: async (_sessionId, key, value) => metadata.set(key, value),
    ...(sessionRoot ? { paths: () => ({ sessionRoot, conversationsRoot: path.join(sessionRoot, "conversations") }) } : {})
  };
  const passRunPages = createPassRunPages({
    readPages: () => pages,
    inspectRun: async ({ projectRoot, run }) => {
      calls.push(["inspect", { projectRoot, run }]);
      if (failInspect) throw new Error("Genesis is unavailable.");
      return status;
    },
    storeFor: async () => store,
    pageAuthor: async () => ({ id: "alice", name: "Alice" }),
    logger: { warn: (details, message) => warnings.push(message) },
    gitDirectoryOf: async (sourceRoot) => {
      gitAsked.push(sourceRoot);
      if (!gitDirectory) throw new Error("Not a Git repository.");
      return gitDirectory;
    },
    now: () => clock,
    schedule: (run, ms) => scheduled.push({ run, ms })
  });
  return { passRunPages, store, calls, gitAsked, metadata, warnings, scheduled, versions, archived, advance: (ms) => { clock += ms; } };
}

const decoded = (base64) => JSON.parse(Buffer.from(base64, "base64").toString("utf8"));
// The session's pages by run, as their ids (a record, or an earlier editor's id alone).
const pageIds = (w) => Object.fromEntries(Object.entries(JSON.parse(w.metadata.get(PAGES_METADATA) || "{}"))
  .map(([run, entry]) => [run, typeof entry === "string" ? entry : entry.id]));
const record = (w, run = "master-pass") => JSON.parse(w.metadata.get(PAGES_METADATA) || "{}")[run];
// The data.json the page was last sent, published with it or alone.
const lastData = (w) => {
  const [kind, input] = w.calls.filter(([name]) => ["publish", "data", "layout"].includes(name)).at(-1);
  return decoded(kind === "data" ? input.data : input.files.at(-1).base64);
};

// A session's Git directory of its own, with the Master pass ledger when one is given; removed after the test.
const LEDGER = "genesis/passes/master-pass.md";
async function gitDirectoryWith(t, ledger = null) {
  const gitDirectory = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-run-ledger-"));
  t.after(() => rm(gitDirectory, { recursive: true, force: true }));
  await mkdir(path.join(gitDirectory, "genesis", "passes"), { recursive: true });
  if (ledger !== null) await writeFile(path.join(gitDirectory, LEDGER), ledger);
  return gitDirectory;
}
const ledgerText = (now) => ["# Master pass", "", "## Passes", "", "- Now: an older line outside the section", "",
  "## Running now", "", "- Started: 02:10", `- Now: ${now}`, "- Now: a later line", "", "## Log", ""].join("\n");

test("the page's data is Genesis's run status as it is, with when it was read", () => {
  const now = new Date("2026-12-18T10:00:00Z");
  assert.deepEqual(passRunPageData(STATUS, now), { ...STATUS, generatedAt: "2026-12-18T10:00:00.000Z" });
  assert.deepEqual(passRunPageData({ schema: "genesis.pass-run.v1", run: "master-pass", state: "none" }, now).state, "none");
});

test("passes page publishes the page once, with the run's data, then replaces only its data", async () => {
  const w = world();
  const group = createPassesCommandGroup(w.passRunPages);
  const out = [];
  const output = { stdout: (text) => out.push(text), stderr: (text) => out.push(text) };
  const request = { sessionId: "s1", sourceRoot: "/source", args: ["page"] };
  assert.deepEqual(await group.run(request, output), { exit: 0 });
  const [, published] = w.calls.find(([kind]) => kind === "publish");
  assert.equal(published.title, "Passes: Master pass");
  assert.deepEqual(published.files.map((file) => file.path), ["index.html", "view.js", "data.json"]);
  assert.match(Buffer.from(published.files[0].base64, "base64").toString("utf8"), /fetch\("data\.json"\)/u);
  assert.equal(decoded(published.files[2].base64).state, "running");
  assert.deepEqual(pageIds(w), { "master-pass": "page-1" });
  assert.match(out.join(""), /\[Passes: Master pass\]\(\/app\/project\/shop\/pages\/page-1\)/u);
  await group.run(request, output);
  assert.deepEqual(w.calls.filter(([kind]) => kind === "publish").length, 1);
  const [, data] = w.calls.at(-1);
  assert.equal(data.pageId, "page-1");
  // Another run's page is a page of its own, never the Master pass's page with that run's data.
  await group.run({ ...request, args: ["page", "--run", "review"] }, output);
  const [, reviewPage] = w.calls.at(-1);
  assert.equal(reviewPage.title, "Passes: review");
  assert.deepEqual(pageIds(w), { "master-pass": "page-1", review: "page-2" });
  assert.deepEqual(w.calls.filter(([kind]) => kind === "inspect").map(([, input]) => input),
    [{ projectRoot: "/source", run: "master-pass" }, { projectRoot: "/source", run: "master-pass" }, { projectRoot: "/source", run: "review" }]);
  assert.deepEqual(await group.run({ ...request, args: ["list"] }, output), { exit: 2 });
  assert.deepEqual(await group.run({ ...request, args: ["page", "--all"] }, output), { exit: 2 });
});

test("a plan change updates an existing page at most every 30 seconds, and a session without one is left alone", async () => {
  const w = world();
  assert.equal(await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" }), false);
  assert.equal(w.calls.length, 0);
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": "page-1" }));
  const sent = [];
  for (let change = 0; change < 3; change += 1) {
    sent.push(await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" }));
    w.advance(5_000);
  }
  assert.deepEqual(sent, [true, false, false]);
  w.advance(REFRESH_MIN_INTERVAL_MS);
  assert.equal(await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" }), true);
  assert.equal(w.calls.filter(([kind]) => kind === "data").length, 2);
});

test("a failing update is logged and never fails the plan change", async () => {
  const w = world({ failInspect: true });
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": "page-1" }));
  assert.equal(await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" }), false);
  assert.deepEqual(w.warnings, ["The pass-run page could not be updated."]);
});

test("a plan change updates each of the session's pages with its own run", async () => {
  const w = world();
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": "page-1", review: "page-2" }));
  assert.equal(await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" }), true);
  const sent = w.calls.filter(([kind]) => kind !== "publish").map(([kind, input]) => kind === "inspect" ? input.run : input.pageId);
  assert.deepEqual(sent, ["master-pass", "page-1", "review", "page-2"]);
});

test("a plan change inside the 30 seconds reaches the page once they pass, sent once", async () => {
  const w = world();
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": "page-1" }));
  await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" });
  w.advance(10_000);
  await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" });
  await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" });
  assert.deepEqual(w.scheduled.map(({ ms }) => ms), [REFRESH_MIN_INTERVAL_MS - 10_000], "one later update, at the window's end");
  w.advance(REFRESH_MIN_INTERVAL_MS - 10_000);
  await w.scheduled[0].run();
  assert.equal(w.calls.filter(([kind]) => kind === "data").length, 2);
});

// The owner's case (a workspace's Master pass, release 60): nothing published the run's page and the AI hand-built one. Now a
// Master pass needs no command: its first pass plan publishes the page, and the chat shows its link (24 Dec 2026: keyed
// on a running Master pass or an open pass ledger, agentSessionCommand.js passPlanChange, no longer a `Deep run:` line).
const MASTER_PASS = { task: "master-pass", messageId: "m1", status: "working" };

test("a Master pass's first pass plan publishes its page once; later plans and other requests only update pages", async () => {
  const w = world();
  const change = (request) => w.passRunPages.passPlanChanged({ sessionId: "s1", sourceRoot: "/source", request });
  const page = await change(MASTER_PASS);
  assert.equal(page.title, "Passes: Master pass");
  assert.deepEqual(pageIds(w), { "master-pass": "page-1" });
  assert.equal(w.metadata.get(ANNOUNCED_METADATA), "m1");
  w.advance(REFRESH_MIN_INTERVAL_MS);
  assert.equal(await change(MASTER_PASS), null, "the same Master pass shows its link once");
  assert.equal(await change({ task: "review", messageId: "m2" }), null, "a single pass's plan publishes nothing");
  assert.equal(w.calls.filter(([kind]) => kind === "publish").length, 1);
  // A later Master pass in the same session brings the same page up to date and shows its link again.
  w.advance(REFRESH_MIN_INTERVAL_MS);
  const next = await change({ ...MASTER_PASS, messageId: "m3" });
  assert.equal(next.id, "page-1");
  assert.equal(w.calls.filter(([kind]) => kind === "publish").length, 1);
  assert.equal(w.metadata.get(ANNOUNCED_METADATA), "m3");
});

// Which plan changes the pages follow: a plan new or write while the session's pass ledger is open, or inside a running
// Master pass (its first pass plan, before any ledger), whatever the plan's text says; a read, or a plan of no pass, none.
test("the pass pages follow a plan new or write while a pass ledger is open or a Master pass runs, never a Deep run: line", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-plan-change-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = { session: { sessionId: "s1" }, runtime: { store: {
    paths: () => ({ sessionRoot: path.join(root, "s1"), conversationsRoot: path.join(root, "s1", "conversations") })
  } } };
  const write = { operation: "write", text: "# Review\n\nDeep run: Review the whole app.\n\n- [ ] 1. Read\n" };
  assert.equal(await passPlanChange(context, write, null), false, "a `Deep run:` line alone is no pass");
  assert.equal(await passPlanChange(context, { operation: "new", text: "# Review\n" }, MASTER_PASS), true, "a running Master pass");
  assert.equal(await passPlanChange(context, { operation: "read" }, MASTER_PASS), false, "a read changes nothing");
  await createPassLedger(planDirectory(context), { pass: "review", request: "Review the whole app.", run: "first", base: "a".repeat(40),
    start: "2026-12-24T09:00:00.000Z" }, [{ path: "src/a.js" }]);
  assert.equal(await passPlanChange(context, { operation: "write", text: "# Review\n" }, null), true, "an open pass ledger");
  assert.equal(await passPlanChange(context, { operation: "progress-write", progressText: "# Progress\n" }, null), false);
});

test("a Master pass page that can't be published is logged and never fails the plan change", async () => {
  const w = world({ failInspect: true });
  assert.equal(await w.passRunPages.passPlanChanged({ sessionId: "s1", sourceRoot: "/source", request: MASTER_PASS }), null);
  assert.deepEqual(w.warnings, ["The Master pass page could not be published."]);
  assert.equal(w.metadata.get(ANNOUNCED_METADATA), undefined, "the next plan change tries again");
});

test("the Master pass page's link joins the chat of the Master pass request, and of no other", async () => {
  const notices = [];
  // The session's saved routing request, as routing keeps it (schema version 8).
  let state = { ...MASTER_PASS, schemaVersion: 8, delivery: "accepted" };
  const planFinish = createAssistantRoutingPlanFinish({
    records: { writeNotice: async (_context, _state, notice) => notices.push(notice) },
    publish: async () => {}, onPlanCompleted: () => "", finishPlanPass: async () => null, finishMasterPass: async () => null,
    logger: { warn: () => {} }
  });
  const context = { session: { sessionId: "s1" }, runtime: { store: { readMetadataValue: async () => JSON.stringify(state) } } };
  const page = { id: "page-1", title: "Passes: Master pass", link: "/app/project/shop/pages/page-1" };
  await planFinish.masterPassPageShown(context, page);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /^Master pass started\. Its live page, which Vibe64 keeps current from Genesis's run status: \[Passes: Master pass\]\(\/app\/project\/shop\/pages\/page-1\)$/u);
  state = { ...state, task: "review" };
  await planFinish.masterPassPageShown(context, page);
  assert.equal(notices.length, 1, "a request that replaced the Master pass shows no link");
});

// A project's Master pass (20 Dec 2026): an AI replaced the run page's layout with a better one of its own. Vibe64 gives a
// page its newer layout only while nobody else changed it since Vibe64 last wrote it; a page changed by hand keeps its
// layout for good and gets only its data, with one warning.
test("a page Vibe64 published, and nobody changed since, gets Vibe64's newer layout with its data", async () => {
  const w = world();
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  const published = record(w);
  assert.equal(published.handMade, false);
  assert.match(published.layout, /^[0-9a-f]{16}$/u);
  assert.deepEqual(w.calls.find(([kind]) => kind === "publish")[1].files.map((file) => file.path), ["index.html", "view.js", "data.json"]);
  // An older layout of Vibe64's own: the next send replaces it, layout and data together.
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": { ...published, layout: "0000000000000000" } }));
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  const [, layout] = w.calls.at(-1);
  assert.equal(w.calls.at(-1)[0], "layout");
  assert.deepEqual(layout.files.map((file) => file.path), ["index.html", "view.js", "data.json"]);
  assert.deepEqual([record(w).layout, record(w).version, record(w).handMade], [published.layout, 2, false]);
  // The same layout again: only the data changes.
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal(w.calls.at(-1)[0], "data");
  assert.deepEqual(w.warnings, []);
});

test("a page someone changed by hand keeps its layout for good and gets only its data, saying so once", async () => {
  const w = world();
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  // Someone's own layout (pages update), then a Vibe64 layout newer than the one it wrote.
  w.versions.set("page-1", 7);
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": { ...record(w), layout: "0000000000000000" } }));
  const page = await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal(w.calls.at(-1)[0], "data", "its layout stays");
  assert.equal(page.keptLayout, true);
  assert.deepEqual([record(w).handMade, record(w).version], [true, 8]);
  assert.deepEqual(w.warnings, ["The pass-run page's layout was changed by hand, so Vibe64 keeps it and updates only its data."]);
  // Even once its version is Vibe64's last write again, it stays hand-made, and the warning is not repeated.
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal(w.calls.at(-1)[0], "data");
  assert.equal(w.calls.filter(([kind]) => kind === "layout").length, 0);
  assert.equal(w.warnings.length, 1);
});

test("an earlier editor's page, kept by its id alone, keeps its layout; a page gone is published again", async () => {
  const w = world();
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": "page-1" }));
  assert.equal((await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" })).keptLayout, true);
  assert.deepEqual(w.calls.filter(([kind]) => kind !== "inspect").map(([kind]) => kind), ["data"]);
  w.metadata.set(PAGES_METADATA, JSON.stringify({ "master-pass": { id: "page-gone", version: 3, layout: "x", handMade: false } }));
  const again = await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal(w.calls.at(-1)[0], "publish");
  assert.equal(record(w).id, again.id);
});

test("an archived page is published again as a new page, and the session keeps the new one", async () => {
  const w = world();
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal(record(w).id, "page-1");
  w.archived.add("page-1");
  const again = await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.deepEqual(w.calls.filter(([kind]) => ["publish", "data", "layout"].includes(kind)).map(([kind]) => kind), ["publish", "publish"],
    "the archived page gets neither data nor layout");
  assert.equal(again.id, "page-2");
  assert.deepEqual([record(w).id, record(w).handMade], ["page-2", false]);
});

test("a refresh of several pages keeps every run's record", async () => {
  const w = world();
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source", run: "review" });
  w.advance(REFRESH_MIN_INTERVAL_MS);
  assert.equal(await w.passRunPages.refreshSoon({ sessionId: "s1", sourceRoot: "/source" }), true);
  assert.deepEqual(Object.keys(JSON.parse(w.metadata.get(PAGES_METADATA))), ["master-pass", "review"]);
  assert.deepEqual([record(w).version, record(w, "review").version], [2, 2]);
});

// A project's Master pass page (21 Dec 2026, version 66) shows the step running now in words, which Genesis's run
// status lacks: the Master pass ledger's `## Running now` section's first `- Now:` line, read from the session's Git
// directory, bounded and through no link. Anything missing gives none, never an error.
test("a Master pass page's data says the step running now in words, from the ledger; another run's page has none", async (t) => {
  const step = "Speed (pass 6 of 9), fixing: all 23 parts read; findings merged into 8 workstreams";
  const w = world({ gitDirectory: await gitDirectoryWith(t, ledgerText(`${step.replace("fixing:", "fixing:\t ")}   `)) });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal(lastData(w).nowStep, step);
  assert.deepEqual(w.gitAsked, ["/source"]);
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source", run: "review" });
  assert.equal("nowStep" in lastData(w), false);
  assert.deepEqual(w.gitAsked, ["/source"], "a single pass's page reads no ledger");
});

test("a ledger without its Running now section, no ledger or no Git directory gives no step, and the page is sent", async (t) => {
  const cases = [
    await gitDirectoryWith(t, "# Master pass\n\n## Passes\n\n- Now: not the Running now section\n"),
    await gitDirectoryWith(t, "# Master pass\n\n## Running now\n\n- Started: 02:10\n\n## Log\n\n- Now: after the section\n"),
    await gitDirectoryWith(t),
    null
  ];
  for (const gitDirectory of cases) {
    const w = world({ gitDirectory });
    await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
    assert.equal(lastData(w).state, "running");
    assert.equal("nowStep" in lastData(w), false, String(gitDirectory));
    assert.deepEqual(w.warnings, []);
  }
});

test("any heading ends a ledger section: a step or a Now line under a deeper heading is not the section's", async (t) => {
  const ledger = ["# Master pass", "", "## Running now", "", "### Earlier", "- Now: under a deeper heading", "", "## Steps", "",
    "Pass: speed-pass", "- [x] Read every part: 23 of 23 parts", "###### Notes", "- [ ] Fix and prove: 7 of 9 findings"].join("\n");
  const w = world({ gitDirectory: await gitDirectoryWith(t, ledger) });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal("nowStep" in lastData(w), false);
  assert.deepEqual(lastData(w).passSteps, { pass: "speed-pass", steps: [{ name: "Read every part", done: 23, total: 23, unit: "parts" }] });
});

test("a step longer than 600 characters is cut to 600, ending with an ellipsis", async (t) => {
  const w = world({ gitDirectory: await gitDirectoryWith(t, ledgerText("x".repeat(2_000))) });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  const { nowStep } = lastData(w);
  assert.equal(nowStep.length, 600);
  assert.equal(nowStep, `${"x".repeat(599)}…`);
});

test("a ledger that is a link is never followed", async (t) => {
  const gitDirectory = await gitDirectoryWith(t);
  const elsewhere = await gitDirectoryWith(t, ledgerText("read through a link"));
  await symlink(path.join(elsewhere, LEDGER), path.join(gitDirectory, LEDGER));
  const w = world({ gitDirectory });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal("nowStep" in lastData(w), false);
});

// A project's Master pass page (21 Dec 2026, version 66) shows the running pass's own steps, from the ledger's
// `## Steps` section (the format agreed with Genesis: `Pass:`, then the five fixed steps), and counts each pass's
// commits from the run log's `fix` events. Both are read bounded and through no link, for the Master pass's page only,
// and anything missing or malformed gives none, never an error.
const STEPS_SECTION = ["## Steps", "", "Pass: speed-pass", "- [x] Read every part: 23 of 23 parts", "- [~] Fix and prove: 7 of 9 findings",
  "- [ ] Checkpoint: 0 of 1 run", "- [ ] Catch-ups: 0 of 0 catch-ups", "- [ ] Record: 0 of 1 step"];
const stepsLedger = (section = STEPS_SECTION) => ["# Master pass", "", "## Running now", "", "- Now: fixing", "", ...section, "", "## Log",
  "", "- [ ] Later: 1 of 1 thing"].join("\n");
const EVENTS = "genesis/passes/master-pass.events.jsonl";
async function gitDirectoryWithLog(t, log, ledger = null) {
  const gitDirectory = await gitDirectoryWith(t, ledger);
  if (log !== null) await writeFile(path.join(gitDirectory, EVENTS), log);
  return gitDirectory;
}

test("a Master pass page's data has the running pass's steps from the ledger's Steps section", async (t) => {
  const w = world({ gitDirectory: await gitDirectoryWith(t, stepsLedger()) });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.deepEqual(lastData(w).passSteps, {
    pass: "speed-pass",
    steps: [
      { name: "Read every part", done: 23, total: 23, unit: "parts" },
      { name: "Fix and prove", done: 7, total: 9, unit: "findings" },
      { name: "Checkpoint", done: 0, total: 1, unit: "run" },
      { name: "Catch-ups", done: 0, total: 0, unit: "catch-ups" },
      { name: "Record", done: 0, total: 1, unit: "step" }
    ]
  });
  assert.equal(lastData(w).nowStep, "fixing", "one ledger gives both the steps and the step in words");
});

test("malformed step lines and a done above its total are skipped; no Pass line or no valid step gives no steps", async (t) => {
  const malformed = ["## Steps", "Pass: review", "- [x] Read every part: 23 of 23 parts", "- [ ] Fix and prove: seven of 9 findings",
    "- [ ] Checkpoint 0 of 1 run", "* [ ] Catch-ups: 0 of 1 catch-ups", "- [ ] Record: 2 of 1 step", "- [ ] Negative: -1 of 1 step",
    "- [ ] Fraction: 1.5 of 2 steps"];
  let w = world({ gitDirectory: await gitDirectoryWith(t, stepsLedger(malformed)) });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.deepEqual(lastData(w).passSteps, { pass: "review", steps: [{ name: "Read every part", done: 23, total: 23, unit: "parts" }] });
  for (const section of [STEPS_SECTION.filter((line) => !line.startsWith("Pass:")), ["## Steps", "Pass: review", "- [ ] Record: 2 of 1 step"],
    ["## Running later", ...STEPS_SECTION.slice(1)]]) {
    w = world({ gitDirectory: await gitDirectoryWith(t, stepsLedger(section)) });
    await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
    assert.equal("passSteps" in lastData(w), false, section.join("|"));
    assert.deepEqual(w.warnings, []);
  }
});

test("over 20 steps are cut to 20, and a name or unit to 80 characters", async (t) => {
  const many = ["## Steps", "Pass: review", `- [ ] ${"n".repeat(200)}: 1 of 2 ${"u".repeat(200)}`,
    ...Array.from({ length: 30 }, (_, index) => `- [ ] Step ${index}: 0 of 1 step`)];
  const w = world({ gitDirectory: await gitDirectoryWith(t, stepsLedger(many)) });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  const { steps } = lastData(w).passSteps;
  assert.equal(steps.length, 20);
  assert.equal(steps[0].name, `${"n".repeat(79)}…`);
  assert.equal(steps[0].unit, `${"u".repeat(79)}…`);
  assert.equal(steps.at(-1).name, "Step 18");
});

test("the run log's fix events count each pass's commits; other kinds and broken lines are ignored", async (t) => {
  const log = [
    ...Array.from({ length: 3 }, () => ({ kind: "fix", pass: "speed-pass", commit: "c" })),
    { kind: "fix", pass: "review" },
    { kind: "start", pass: "review" },
    { kind: "end", pass: "speed-pass" }
  ].map((event) => JSON.stringify(event)).join("\n").concat("\n{\"kind\": \"fix\", \"pass\": broken\n");
  const w = world({ gitDirectory: await gitDirectoryWithLog(t, log) });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.deepEqual(lastData(w).fixCounts, { "speed-pass": 3, review: 1 });
  assert.equal("passSteps" in lastData(w), false, "no ledger, no steps, and the counts still come");
});

test("a run log over 4 MiB or none gives no counts, and the page is sent", async (t) => {
  const fix = `${JSON.stringify({ kind: "fix", pass: "review" })}\n`;
  for (const gitDirectory of [await gitDirectoryWithLog(t, fix.repeat(Math.ceil((4 * 1024 * 1024 + 1) / fix.length))), await gitDirectoryWithLog(t, null)]) {
    const w = world({ gitDirectory });
    await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
    assert.equal(lastData(w).state, "running");
    assert.equal("fixCounts" in lastData(w), false);
    assert.deepEqual(w.warnings, []);
  }
});

test("a single pass's page has neither steps nor counts", async (t) => {
  const log = `${JSON.stringify({ kind: "fix", pass: "review" })}\n`;
  const w = world({ gitDirectory: await gitDirectoryWithLog(t, log, stepsLedger()) });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source", run: "review" });
  assert.equal("passSteps" in lastData(w), false);
  assert.equal("fixCounts" in lastData(w), false);
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.deepEqual([lastData(w).passSteps.pass, lastData(w).fixCounts], ["speed-pass", { review: 1 }]);
});

// 23 Dec 2026: a project's Master pass page read the ledger's "Review: 65 of 149 parts read in full ... 9% of this pass" all
// night, the ledger unwritten since 18:34, while Vibe64's plan bar said 156 of 157 built, and its "updated" time was only
// when the page was sent. The page's data now carries the plan's count, read as the plan bar reads it (the plan's summary,
// with its step and record), and when the plan and the ledger were last written.
// 24 Dec 2026: a pass's plan holds no `Deep run:` line any more; whose run the plan's count is comes from the session's
// current pass ledger (pass.json), never from parsing the plan.
// The run status while the Security pass's run since bbb2222 runs: the page's count is that run's plan's.
const securityRunning = (run = { kind: "since", from: { id: "bbb2222ccc3333", short: "bbb2222" } }, fields = {}) => ({
  ...STATUS,
  step: { pass: "security-pass", kind: run.kind, round: run.round ?? null },
  passes: [...STATUS.passes, { id: "security-pass", title: "Security pass", state: "running", runs: [{ ...run, endedAt: null }], questions: [] }],
  ...fields
});
const SECURITY_SINCE = { pass: "security-pass", request: "Security pass: the changes since commit bbb2222, judged against the whole app.",
  run: "since", since: "bbb2222ccc3333dd", base: "c".repeat(40), start: "2026-12-23T08:00:00.000Z" };
const SECURITY_FIRST = { ...SECURITY_SINCE, request: "Security pass the whole app.", run: "first", since: null };
const plainPlan = (items) => `# Security pass\n\n${items}`;
const planFolderOf = (w) => path.join(w.store.paths().sessionRoot, "plans");

// A session with its plan (none when text is null) and the pass ledgers given, each `{ run, lines }`.
async function sessionWithPlan(t, text, status = securityRunning(), ledgers = [{ run: SECURITY_SINCE, lines: [{ path: "src/a.js" }] }]) {
  const sessionRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-run-plan-"));
  t.after(() => rm(sessionRoot, { recursive: true, force: true }));
  const w = world({ sessionRoot, status });
  if (text !== null) {
    await manageWorkPlan({ runtime: { store: w.store }, session: { sessionId: "s1" } }, { operation: "new", text }, "senior");
    // When the plan was last saved, the plan view's time while the AI's own update has none.
    const at = new Date("2026-12-23T08:31:00Z");
    await utimes(path.join(sessionRoot, "plans", "current.json"), at, at);
  }
  for (const ledger of ledgers) await createPassLedger(planFolderOf(w), ledger.run, ledger.lines);
  return w;
}

test("a page's data has the session's plan count, as the plan bar reads it, and when the plan was last brought up to date", async (t) => {
  let w = await sessionWithPlan(t, plainPlan("- [~] Part 1: config\n- [~] Part 2: server\n- [ ] Part 3: client\n"));
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.deepEqual(lastData(w).plan, { built: 2, items: 3, updatedAt: "2026-12-23T08:31:00.000Z" });
  // Past building (every item proven), every item counts, as the plan bar's Review and Deslop says.
  w = await sessionWithPlan(t, plainPlan("- [x] Part 1: config\n  Checked: by hand — read on screen: shown\n"));
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source", run: "review" });
  assert.deepEqual(lastData(w).plan, { built: 1, items: 1, updatedAt: "2026-12-23T08:31:00.000Z" }, "a single pass's page too");
  // No plan, or a plan that can't be read (this store keeps no plans), leaves the count out and the page is sent.
  w = await sessionWithPlan(t, null);
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal("plan" in lastData(w), false);
  w = world();
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.deepEqual(["plan" in lastData(w), lastData(w).state, w.warnings], [false, "running", []]);
});

// 23 Dec 2026: the page showed whatever plan the session had, so between passes, or while a catch-up ran, it led with
// the count of a plan the run had finished with. The count is the plan's only while the session's current pass ledger
// (the one started last) is the run going on now, as the run status names it: its pass, and its run (a first run for a
// full run, a run since a commit for a run since that commit or a catch-up from it).
test("a current pass ledger of another run than the one going on now gives no count", async (t) => {
  const items = plainPlan("- [~] Part 1: config\n- [ ] Part 2: server\n");
  const counted = async (status, ledgers) => {
    const w = await sessionWithPlan(t, items, status, ledgers);
    await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
    const { plan } = lastData(w);
    return plan ? plan.built : "no count";
  };
  const ledger = (run) => [{ run, lines: [{ path: "src/a.js" }] }];
  assert.equal(await counted(undefined, ledger(SECURITY_SINCE)), 1, "the run since that commit");
  assert.equal(await counted(securityRunning({ kind: "catch-up", round: 1, from: "bbb2222" }), ledger(SECURITY_SINCE)), 1, "a catch-up from it");
  assert.equal(await counted(securityRunning({ kind: "full", from: null }), ledger(SECURITY_FIRST)), 1, "a first run while the full run runs");
  // The ledger started last is the current one: an earlier pass's ledger beside it changes nothing.
  assert.equal(await counted(undefined, [{ run: { ...SECURITY_FIRST, pass: "review", start: "2026-12-22T08:00:00.000Z" }, lines: [] },
    ...ledger(SECURITY_SINCE)]), 1, "an earlier pass's ledger beside it");
  for (const [status, ledgers, why] of [
    [undefined, ledger({ ...SECURITY_SINCE, since: "9999999" }), "an earlier round's"],
    [undefined, ledger(SECURITY_FIRST), "the pass's first run while a run since a commit runs"],
    [securityRunning({ kind: "full", from: null }), ledger(SECURITY_SINCE), "a run since a commit while the full run runs"],
    [undefined, ledger({ ...SECURITY_SINCE, pass: "review" }), "another pass's"],
    [undefined, [{ run: { ...SECURITY_FIRST, pass: "review", start: "2026-12-24T08:00:00.000Z" }, lines: [] }, ...ledger(SECURITY_SINCE)],
      "a later pass's ledger is the current one"],
    [undefined, [], "no ledger"],
    [{ ...securityRunning(), step: null }, ledger(SECURITY_SINCE), "between passes"],
    [securityRunning(undefined, { state: "finished" }), ledger(SECURITY_SINCE), "a finished run"],
    [{ ...securityRunning(), passes: STATUS.passes }, ledger(SECURITY_SINCE), "a step whose pass the status doesn't list"]
  ]) assert.equal(await counted(status, ledgers), "no count", why);
});

// 24 Dec 2026 (the owner's design): each pass keeps its files in a ledger beside the plan, and the Passes page and the
// Master pass page show it: the request it runs, read, unread and left out by reason, and the first unread files, from
// pass.json and its lines alone; a Master pass's page shows every pass's ledger, a single pass's page its own.
const REVIEW_FIRST = { pass: "review", request: "Review the whole app.", run: "first", since: null, base: "a".repeat(40),
  start: "2026-12-22T08:00:00.000Z" };
const reviewLines = [
  ...Array.from({ length: 25 }, (_, index) => ({ path: `src/file-${String(index).padStart(2, "0")}.js` })),
  { path: "package-lock.json", state: "left-out", info: "lockfile" },
  { path: "yarn.lock", state: "left-out", info: "lockfile" },
  { path: "logo.png", state: "left-out", info: "binary" },
  { path: "vendor/x.js", state: "left-out", info: "vendored copy (the person)" }
];

test("a page shows each pass's ledger: its request, read, unread and left out by reason, and the first unread files", async (t) => {
  const w = await sessionWithPlan(t, null, securityRunning(), [{ run: REVIEW_FIRST, lines: reviewLines },
    { run: SECURITY_SINCE, lines: [{ path: "src/a.js" }, { path: "src/b.js", info: "3-9" }] }]);
  await appendPassTicks(planFolderOf(w), "review", [{ path: "src/file-00.js", at: "2026-12-22T09:00:00.000Z", agent: "helper" },
    { path: "src/file-03.js", at: "2026-12-22T09:01:00.000Z", agent: "main" }]);
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  const { passLedgers } = lastData(w);
  assert.deepEqual(Object.keys(passLedgers).sort(), ["review", "security-pass"]);
  assert.deepEqual(passLedgers.review, {
    request: "Review the whole app.", run: "first", since: null, start: "2026-12-22T08:00:00.000Z", goingOn: false,
    read: 2, unread: 23, leftOut: 4,
    leftOutReasons: [{ reason: "lockfiles", count: 2 }, { reason: "binary files", count: 1 }, { reason: "vendored copy (the person)", count: 1 }],
    unreadPaths: reviewLines.slice(0, 25).map((line) => line.path).filter((file) => !["src/file-00.js", "src/file-03.js"].includes(file)).slice(0, 20)
  });
  assert.deepEqual(passLedgers["security-pass"], {
    request: SECURITY_SINCE.request, run: "since", since: SECURITY_SINCE.since, start: SECURITY_SINCE.start, goingOn: true,
    read: 0, unread: 2, leftOut: 0, leftOutReasons: [], unreadPaths: ["src/a.js", "src/b.js"]
  });
  // A single pass's page has its own ledger only; a pass without one has none, and the page is sent.
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source", run: "review" });
  assert.deepEqual(Object.keys(lastData(w).passLedgers), ["review"]);
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source", run: "data-pass" });
  assert.deepEqual(["passLedgers" in lastData(w), w.warnings], [false, []]);
});

test("after a tick or a file left out, the next send shows the ledger's new counts", async (t) => {
  const w = await sessionWithPlan(t, null, securityRunning(), [{ run: SECURITY_SINCE, lines: [{ path: "src/a.js" }, { path: "src/b.js" }] }]);
  const counts = async () => {
    await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
    const { read, unread, leftOut, unreadPaths } = lastData(w).passLedgers["security-pass"];
    return { read, unread, leftOut, unreadPaths };
  };
  assert.deepEqual(await counts(), { read: 0, unread: 2, leftOut: 0, unreadPaths: ["src/a.js", "src/b.js"] });
  await appendPassTicks(planFolderOf(w), "security-pass", [{ path: "src/a.js", at: "2026-12-23T09:00:00.000Z", agent: "helper" }]);
  assert.deepEqual(await counts(), { read: 1, unread: 1, leftOut: 0, unreadPaths: ["src/b.js"] });
  const context = { runtime: { store: w.store }, session: { sessionId: "s1" } };
  await leaveOutOfPass(context, { files: ["src/b.js"], reason: "generated", by: "the person" });
  assert.deepEqual(await counts(), { read: 1, unread: 0, leftOut: 1, unreadPaths: [] });
  assert.deepEqual(lastData(w).passLedgers["security-pass"].leftOutReasons, [{ reason: "generated (the person)", count: 1 }]);
});

// Live: a tick, add or leave-out that appends to a ledger updates the session's pass pages as a plan change does
// (refreshSoon: at most every 30 s), once per command whatever it appended; one that appends nothing, and status, don't.
test("a tick, add or leave-out that appends updates the pass pages once per command; one that appends nothing doesn't", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-pass-run-live-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = path.join(root, "source");
  await mkdir(sourceRoot, { recursive: true });
  await writeFile(path.join(sourceRoot, "added.md"), "added\n");
  await writeFile(path.join(sourceRoot, "later.md"), "later\n");
  const store = { paths: () => ({ sessionRoot: path.join(root, "session"), conversationsRoot: path.join(root, "session", "conversations") }) };
  await createPassLedger(path.join(root, "session", "plans"), SECURITY_SINCE, [{ path: "src/a.js" }, { path: "src/b.js" }, { path: "src/c.js" }]);
  const whole = { start: 1, end: 10, total: 10, at: "2026-12-23T09:00:00.000Z", agent: "helper", transcript: "helper.jsonl" };
  const coverage = { readsOf: async ({ files }) => ({ files: new Map(files.filter((file) => file !== "src/c.js").map((file) => [file, [whole]])), unmeasured: [] }) };
  const changes = [];
  const command = createAgentPassCommand({
    runInSessionProject: (_sessionId, operation) => operation({ store, sourceRoot }),
    coverageFor: async () => coverage,
    ledgerChanged: (change) => changes.push(change)
  });
  await command("s1", { args: ["status"] });
  assert.equal(changes.length, 0, "status reads the ledger alone");
  await command("s1", { args: ["tick"] });
  assert.deepEqual(changes, [{ sessionId: "s1", sourceRoot }], "two files ticked, one update");
  await command("s1", { args: ["tick", "src/a.js", "src/c.js"] });
  assert.equal(changes.length, 1, "a tick that ticks nothing updates nothing");
  await command("s1", { args: ["add", "--person", "added.md"] });
  await command("s1", { args: ["add", "added.md"] });
  assert.equal(changes.length, 2, "an add that adds nothing updates nothing");
  await command("s1", { args: ["leave-out", "--reason", "generated", "src/c.js", "added.md"] });
  await command("s1", { args: ["leave-out", "--reason", "generated", "src/c.js"] });
  assert.equal(changes.length, 3, "a leave-out that leaves nothing out updates nothing");
  // A command whose page update fails, or never answers, still answers: the update is never waited on.
  const failing = createAgentPassCommand({
    runInSessionProject: (_sessionId, operation) => operation({ store, sourceRoot }),
    coverageFor: async () => coverage,
    ledgerChanged: () => new Promise(() => {})
  });
  assert.equal((await failing("s1", { args: ["add", "--person", "later.md"] })).ok, true);
});

test("a Master pass page's data says when the ledger was last written; no ledger, or one that is a link, says nothing", async (t) => {
  const gitDirectory = await gitDirectoryWith(t, stepsLedger());
  const at = new Date("2026-12-22T18:34:00Z");
  await utimes(path.join(gitDirectory, LEDGER), at, at);
  let w = world({ gitDirectory });
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
  assert.equal(lastData(w).ledgerWrittenAt, "2026-12-22T18:34:00.000Z");
  await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source", run: "review" });
  assert.equal("ledgerWrittenAt" in lastData(w), false, "a single pass's page reads no ledger");
  const linked = await gitDirectoryWith(t);
  await symlink(path.join(gitDirectory, LEDGER), path.join(linked, LEDGER));
  for (const directory of [await gitDirectoryWith(t), linked, null]) {
    w = world({ gitDirectory: directory });
    await w.passRunPages.publish({ sessionId: "s1", sourceRoot: "/source" });
    assert.equal("ledgerWrittenAt" in lastData(w), false, String(directory));
  }
});
