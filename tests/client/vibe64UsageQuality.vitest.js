// Usage keeps what is on screen when a refresh fails, says what to do when Retry cannot help, can be used from the
// keyboard, and says which files or functions it shows.
import { readFile } from "node:fs/promises";
import { createRenderer, createSSRApp, nextTick, ref, shallowRef, ssrContextKey } from "vue";
import { renderToString } from "@vue/server-renderer";
import { createVuetify } from "vuetify";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMaterialVuetifyOptions } from "@jskit-ai/material-web/client";
import { theme as vibe64Theme } from "../../src/theme/index.js";

const fake = vi.hoisted(() => ({ usage: null }));
vi.mock("../../packages/vibe64-system-graph/src/client/usage/useVibe64UsageWeb.js", () => ({ useVibe64UsageWeb: () => fake.usage }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => ({ request: async () => ({}) }) }));
vi.mock("@jskit-ai/shell-web/client/navigation/usePaths", () => ({ usePaths: () => ({ api: (suffix) => `/api/app/demo${suffix}` }) }));

import { buildCallIndex, buildSnapshotIndex } from "../../packages/vibe64-system-graph/src/server/usageIndex.js";
import { readCallsWeb, readEntries } from "../../packages/vibe64-system-graph/src/server/usageWeb.js";
import Vibe64UsageView from "../../packages/vibe64-system-graph/src/client/usage/Vibe64UsageView.vue";
import Vibe64UsageWebCanvas from "../../packages/vibe64-system-graph/src/client/usage/Vibe64UsageWebCanvas.vue";
import Vibe64UsageEntryRail from "../../packages/vibe64-system-graph/src/client/usage/Vibe64UsageEntryRail.vue";
import Vibe64UsageRecordingResults from "../../packages/vibe64-system-graph/src/client/usage/Vibe64UsageRecordingResults.vue";

const json = async (name) => JSON.parse(await readFile(new URL(`../fixtures/usage-map/${name}`, import.meta.url), "utf8"));
const machine = await json("machine-city.json");
const callWeb = await json("call-web.json");
const recordingList = await json("recording/api/list.json");
const requests = await json("recording/api/requests.json");
const targets = await json("recording/api/targets.json");
const LAYOUT = { groups: [
  { id: "entry", title: "Entry points", kind: "layer", subsystems: [{ root: "bin" }, { root: "server" }] },
  { id: "features", title: "Features", kind: "layer", subsystems: [{ root: "src" }, { root: "packages/sessions" }, { root: "packages/reports" }] },
  { id: "shared", title: "Shared code", kind: "layer", subsystems: [{ root: "packages/core" }] }
] };
const index = buildSnapshotIndex({ city: machine, exists: true, builtAt: "2026-10-30T10:00:00.000Z" }, LAYOUT);
const calls = buildCallIndex(callWeb);
const PAGE = "entry:page:src/pages/SessionsPage.vue";
const page = index.entryById.get(PAGE);
const recordingId = recordingList.recordings[0].id;
const callsWeb = (input = {}) => ({ ok: true, snapshot: index.snapshot, ...readCallsWeb(index, calls, page, input) });

function read(data = null, { loading = false, error = "", errorCode = "" } = {}) {
  return { data: shallowRef(data), loading: ref(loading), error: ref(error), errorCode: ref(errorCode), run: vi.fn(async () => data), reset: vi.fn() };
}
function usageReads({ entries = readEntries(index, {}), web = null, result = null, recordings = null, requests: requestsRead = null } = {}) {
  return {
    entries: { items: shallowRef(entries.entries), kinds: shallowRef(entries.kinds), hasMore: ref(false), loading: ref(false), error: ref(""), errorCode: ref(""), search: vi.fn(async () => entries), more: vi.fn() },
    snapshot: shallowRef(index.snapshot),
    web: web || read(),
    detail: read(),
    recordings: recordings || read({ recordings: [] }),
    targets: read(targets),
    requests: requestsRead || read(null),
    result: result || read()
  };
}

const vuetifyOptions = createMaterialVuetifyOptions(vibe64Theme);
async function render(component, props) {
  const app = createSSRApp(component, props);
  app.use(createVuetify({ ...vuetifyOptions, ssr: true }));
  app.use(VueQueryPlugin, { queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) });
  return (await renderToString(app)).replace(/<!--[\s\S]*?-->/gu, "").replace(/ data-v-[0-9a-f]+/gu, "");
}
const usageState = (state) => ({ view: "usage", entry: "", mode: "calls", subsystem: "", recording: "", request: "", interaction: "", ...state });
const view = (state, reads) => {
  fake.usage = usageReads(reads);
  return render(Vibe64UsageView, { sessionId: "s1", state: usageState(state) });
};

// The view's own state, read without a DOM (the same way the view's other tests reach it).
function mountView(state, reads, props = {}) {
  fake.usage = usageReads(reads);
  const node = () => ({});
  const renderer = createRenderer({ createComment: node, createElement: node, createText: node, setText() {}, setElementText() {},
    patchProp() {}, insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const app = renderer.createApp({ ...Vibe64UsageView, render: () => null }, { sessionId: "s1", state: usageState(state), ...props });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app;
}

afterEach(() => vi.unstubAllGlobals());

describe("errors that Retry cannot fix offer what can", () => {
  it("offers all subsystems when the zoomed subsystem is no longer in the scan", async () => {
    const html = await view({ entry: PAGE, subsystem: "directory:gone" }, { web: read(null, { error: "This subsystem is not in the current scan.", errorCode: "vibe64_usage_subsystem_not_found" }) });
    expect(html).toContain("This subsystem is not in the current scan.");
    expect(html).toContain("All subsystems");
    expect(html).not.toContain("Retry");
  });

  it("offers Refresh when the call web changed or the scan is invalid, and Retry only for other failures", async () => {
    for (const errorCode of ["vibe64_genesis_call_web_changed", "vibe64_genesis_call_web_missing", "vibe64_invalid_genesis_city"]) {
      const html = await view({ entry: PAGE }, { web: read(null, { error: "The call web changed since this scan. Reload Architecture.", errorCode }) });
      expect(html, errorCode).toContain("The call web changed since this scan.");
      expect(html, errorCode).toContain("Refresh");
      expect(html, errorCode).not.toContain("Retry");
    }
    expect(await view({ entry: PAGE }, { web: read(null, { error: "The usage map could not be read." }) })).toContain("Retry");
  });

  it("offers Refresh, not Retry, when what a recorded request ran cannot be joined to the scan", async () => {
    const recordings = read(recordingList);
    const html = await view({ mode: "recording", recording: recordingId, request: "r_000004" }, {
      recordings, requests: read(requests), result: read(null, { error: "The call web changed since this scan. Reload Architecture.", errorCode: "vibe64_genesis_call_web_changed" })
    });
    expect(html).toContain("The call web changed since this scan.");
    expect(html).toContain("Refresh");
    expect(html).not.toContain("Retry");
  });
});

describe("a failed refresh keeps what was loaded", () => {
  it("keeps the recordings, the search and the requests under the error", async () => {
    const recordings = read(recordingList, { error: "The recordings could not be read." });
    const html = await view({ mode: "recording", recording: recordingId }, { recordings, requests: read(requests) });
    expect(html).toContain("The recordings could not be read.");
    expect(html).toContain("Retry");
    expect(html).toContain("Search requests");
    expect(html).toContain("/<wbr>api/<wbr>sessions");
    expect(html).toContain("Pick a request");
    expect(html).not.toContain("No recordings yet");
  });

  it("shows only the error when nothing was loaded yet", async () => {
    const html = await view({ mode: "recording" }, { recordings: read(null, { error: "The recordings could not be read." }) });
    expect(html).toContain("The recordings could not be read.");
    expect(html).not.toContain("No recordings yet");
    expect(html).not.toContain("Search requests");
  });

  it("keeps the rows of the entry list under a failed page, and the empty state away from a failed first read", async () => {
    const entries = readEntries(index, {});
    const kept = await render(Vibe64UsageEntryRail, { entries: entries.entries, kinds: entries.kinds, error: "The next page could not be read." });
    expect(kept).toContain("The next page could not be read.");
    expect(kept).toContain("Retry");
    expect(kept).toContain("Sessions");
    const first = await render(Vibe64UsageEntryRail, { error: "The entries could not be read." });
    expect(first).toContain("The entries could not be read.");
    expect(first).not.toContain("No entry points found yet");
  });
});

describe("the entry list explains an empty filter", () => {
  it("offers to clear the filters, and keeps the chosen kind listed", async () => {
    const html = await render(Vibe64UsageEntryRail, { search: "zzz", kind: "page", kinds: [{ kind: "route", count: 2 }] });
    expect(html).toContain("No entry points match.");
    expect(html).toContain("Clear filters");
    expect(html).toContain("Pages · 0");
    expect(html).toContain("Routes · 2");
    expect(await render(Vibe64UsageEntryRail, {})).not.toContain("Clear filters");
  });
});

describe("the recording list", () => {
  const [recording] = recordingList.recordings;

  it("lists the runtimes that cannot record as words, not with stray backticks", async () => {
    const html = await render(Vibe64UsageRecordingResults, { unavailable: ["node", "python"] });
    expect(html).toContain("(<code>node, python</code>)");
    expect(html).not.toContain("`");
  });

  it("gives a recording from another day its date, and leaves today's with its time only", async () => {
    const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
    const earlier = new Date(Date.now() - 9 * 24 * 60 * 60 * 1000);
    const old = await render(Vibe64UsageRecordingResults, { recordings: [{ ...recording, startedAt: earlier.toISOString() }], recordingId: recording.id });
    expect(old).toContain(day.format(earlier));
    const now = new Date();
    const today = await render(Vibe64UsageRecordingResults, { recordings: [{ ...recording, startedAt: now.toISOString() }], recordingId: recording.id });
    expect(today).not.toContain(day.format(now));
  });
});

describe("subsystem cards work from the keyboard", () => {
  const subsystems = [
    { id: "directory:src", title: "Client", group: "", functionCount: 3, exact: 2, probable: 1 },
    { id: "directory:bin", title: "Tools", group: "", functionCount: 0, exact: 0, probable: 0 }
  ];

  it("makes a reached card a focusable button and an untouched one disabled", async () => {
    const html = await render(Vibe64UsageWebCanvas, { mode: "calls", subsystems, showUntouched: true });
    const cards = html.split(`<div class="v-card `).slice(1);
    // The card's own opening tag, where its role and focus belong.
    const tagOf = (text) => { const card = cards.find((item) => item.includes(text)); return card.slice(0, card.indexOf(">")); };
    expect(tagOf("Client")).toContain('role="button"');
    expect(tagOf("Client")).toContain('tabindex="0"');
    expect(tagOf("Tools")).toContain('aria-disabled="true"');
    expect(tagOf("Tools")).not.toContain('tabindex="0"');
  });
});

describe("the truncation banner names what it shows", () => {
  const zoomed = { ...callsWeb({ subsystemId: "directory:src" }), truncated: true };

  it("counts the functions of the subsystem and gives no advice to zoom when already zoomed", async () => {
    const html = await view({ entry: PAGE, subsystem: "directory:src" }, { web: read(zoomed) });
    expect(html).toContain(`Showing the first ${zoomed.functions.length} functions of this subsystem`);
    expect(html).toContain("Show more");
    expect(html).not.toContain("Zoom into a subsystem");
  });
});

describe("a read for the same answer keeps the canvas", () => {
  it("dims the canvas on screen while Exact only or Show more is read, and shows skeletons only when nothing is shown", async () => {
    // An answer read with another node limit than now asked for, while a read is running.
    const earlier = callsWeb({ maxNodes: 1 });
    expect(earlier.limits.maxNodes).toBe(1);
    const html = await view({ entry: PAGE }, { web: read(earlier, { loading: true }) });
    expect(html).toContain("Client");
    expect(html).toContain("usage-view__stale");
    expect(html).not.toContain("aria-label=\"Loading usage\"");
    // Another subsystem's answer is never shown as this one's.
    const waiting = await view({ entry: PAGE, subsystem: "directory:src" }, { web: read(earlier, { loading: true }) });
    expect(waiting).toContain("aria-label=\"Loading usage\"");
  });
});

describe("the function panel is reachable from the keyboard", () => {
  const node = { id: "fn:a", functionId: "fn:a", title: "a", file: "src/a.js", start: { line: 3, column: 1 } };

  it("takes the focus when it opens, closes on Escape and gives the focus back", async () => {
    const opener = { isConnected: true, focus: vi.fn() };
    vi.stubGlobal("document", { activeElement: opener });
    const app = mountView({ entry: PAGE, subsystem: "directory:src" });
    try {
      const state = app._instance.setupState;
      const panel = { focus: vi.fn() };
      state.panel = panel;
      state.selectNode(node);
      await nextTick();
      expect(panel.focus).toHaveBeenCalledTimes(1);
      state.selectNode({ ...node, id: "fn:b", functionId: "fn:b" });
      await nextTick();
      expect(panel.focus, "choosing another function does not move the focus again").toHaveBeenCalledTimes(1);
      state.onPanelKeydown({ key: "Tab" });
      expect(state.selected).not.toBe(null);
      state.onPanelKeydown({ key: "Escape", stopPropagation() {} });
      await nextTick();
      expect(state.selected).toBe(null);
      expect(opener.focus).toHaveBeenCalledTimes(1);
    } finally { app.unmount(); }
  });
});

describe("Retry on the entry list reads again what failed", () => {
  it("reads the failed page again instead of the first page, and the first page after a failed search", async () => {
    const app = mountView({});
    try {
      const { entries } = fake.usage;
      entries.more = vi.fn(async () => { entries.error.value = "The next page could not be read."; });
      const state = app._instance.setupState;
      const searches = entries.search.mock.calls.length;
      await state.railHandlers.more();
      await state.railHandlers.retry();
      expect(entries.more).toHaveBeenCalledTimes(2);
      expect(entries.search).toHaveBeenCalledTimes(searches);
      entries.error.value = "";
      entries.more.mockImplementation(async () => {});
      await state.railHandlers.more();
      await state.railHandlers.retry();
      expect(entries.search, "after a page that read, Retry reads the list").toHaveBeenCalledTimes(searches + 1);
    } finally { app.unmount(); }
  });
});
