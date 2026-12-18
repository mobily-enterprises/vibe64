import assert from "node:assert/strict";
import test from "node:test";
import {
  createPassesCommandGroup,
  createPassRunPages,
  PAGES_METADATA,
  passRunPageData,
  REFRESH_MIN_INTERVAL_MS
} from "../../packages/vibe64-terminals/src/server/passRunPage.js";

// `vibe64-helper passes page`: the session's pass or Master pass as a page everyone on the project can open, from
// Genesis's run status (genesis.pass-run.v1). The command publishes it once, then replaces its data; a deep run's plan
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

function world({ status = STATUS, failInspect = false } = {}) {
  let clock = Date.parse("2026-12-18T10:00:00Z");
  const metadata = new Map();
  const calls = [];
  const warnings = [];
  const scheduled = [];
  let published = 0;
  const pages = {
    publishPage: async (input) => {
      calls.push(["publish", input]);
      const id = `page-${++published}`;
      return { ok: true, page: { id, title: input.title, link: `/app/project/shop/pages/${id}` } };
    },
    updatePageData: async (input) => {
      calls.push(["data", input]);
      return { ok: true, page: { id: input.pageId, title: "Passes: Master pass", link: "/app/project/shop/pages/page-1" } };
    }
  };
  const store = {
    readMetadataValue: async (_sessionId, key) => metadata.get(key) || "",
    writeMetadataValue: async (_sessionId, key, value) => metadata.set(key, value)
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
    now: () => clock,
    schedule: (run, ms) => scheduled.push({ run, ms })
  });
  return { passRunPages, calls, metadata, warnings, scheduled, advance: (ms) => { clock += ms; } };
}

const decoded = (base64) => JSON.parse(Buffer.from(base64, "base64").toString("utf8"));
const pageIds = (w) => JSON.parse(w.metadata.get(PAGES_METADATA) || "{}");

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
  assert.deepEqual(published.files.map((file) => file.path), ["index.html", "data.json"]);
  assert.match(Buffer.from(published.files[0].base64, "base64").toString("utf8"), /fetch\("data\.json"\)/u);
  assert.equal(decoded(published.files[1].base64).state, "running");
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
