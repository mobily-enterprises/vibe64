import { computed, createSSRApp, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { expect, it, vi } from "vitest";

const list = vi.hoisted(() => ({ records: [], loadError: "" }));
vi.mock("@/composables/useVibe64Crashes.js", () => ({
  useVibe64CrashList: () => ({
    acknowledge: vi.fn(),
    acknowledging: ref(false),
    actionError: ref(""),
    copiedId: ref(""),
    copyReport: vi.fn(),
    isInitialLoading: ref(false),
    limit: ref(100),
    loadError: computed(() => list.loadError),
    reload: vi.fn(),
    records: computed(() => list.records),
    removed: ref({ count: 0, unacknowledged: 0, lastRemovedAt: null }),
    unacknowledged: computed(() => list.records.filter((record) => record.kind !== "unreadable" && !record.acknowledged).length)
  })
}));

import CrashesScreen from "../../src/components/studio/Vibe64CrashesScreen.vue";

// The Crashes page shows each record as the server counts it: a crash nobody acknowledged is marked open, an
// acknowledged one says who and when, and an unreadable record, which the server neither counts nor lets anyone
// acknowledge, is shown without claiming it waits for an acknowledgement.

async function render(records, loadError = "") {
  list.records = records;
  list.loadError = loadError;
  const app = createSSRApp({ render: () => h(CrashesScreen) });
  app.use(createVuetify({ ssr: true }));
  return renderToString(app);
}
const articles = (html) => html.match(/<article[\s\S]*?<\/article>/gu) || [];

const error = { id: "20261124T041805123Z", at: "2026-11-24T04:18:05.123Z", kind: "error",
  error: { name: "Error", message: "read ECONNRESET", code: "ECONNRESET", stack: null }, acknowledged: null };
const unreadable = { id: "20261123T010000000Z", at: "2026-11-23T01:00:00.000Z", kind: "unreadable",
  error: { name: "Unreadable", message: "This crash record could not be read.", code: null, stack: null }, acknowledged: null };
const acknowledged = { ...error, id: "20261122T010000000Z", acknowledged: { at: "2026-11-22T02:00:00.000Z", by: { displayName: "Ada" } } };

it("marks only a crash that can still be acknowledged as open, and says an unreadable one can't be", async () => {
  const [open, damaged, seen] = articles(await render([error, unreadable, acknowledged]));
  expect(open).toContain("vibe64-crashes__record--open");
  expect(open).toContain("Not acknowledged yet.");

  expect(damaged).not.toContain("vibe64-crashes__record--open");
  expect(damaged).not.toContain("Not acknowledged yet.");
  expect(damaged).toContain("This record can&#39;t be read, so it can&#39;t be acknowledged.");

  expect(seen).not.toContain("vibe64-crashes__record--open");
  expect(seen).toContain("Acknowledged by");
  expect(seen).toContain("Ada");
});

it("offers no Acknowledge when the only crash is unreadable", async () => {
  const html = await render([unreadable]);
  expect(html).not.toContain("Acknowledge this crash");
  expect(html).not.toContain("vibe64-crashes__record--open");
});

// The facts line is what a person copies into a bug report: version, process, uptime in the unit that fits, the error's
// code, where it came from and how the host saw it exit, each only when the record has it.
const factsLine = (html) => /<p class="vibe64-crashes__facts"[^>]*>\s*([\s\S]*?)\s*<\/p>/u.exec(html)?.[1];
const withFacts = (id, fields) => ({ ...error, id, ...fields, error: { ...error.error, code: fields.code ?? null } });

it("lists every fact the record has on one line, in order", async () => {
  const [article] = articles(await render([{
    ...error,
    version: "1.2.3",
    pid: 4242,
    uptimeSeconds: 90,
    origin: "api",
    exit: { result: "signal", code: 9, status: "killed" }
  }]));
  expect(factsLine(article)).toBe("1.2.3 · process 4242 · up 90 s · code ECONNRESET · from api · exit from the host signal, 9, killed");
});

it("leaves out a fact the record does not have", async () => {
  const [article] = articles(await render([{ ...error, pid: 7 }]));
  expect(factsLine(article)).toBe("process 7 · code ECONNRESET");
});

it("says the uptime in seconds below two minutes, minutes below two hours and hours after", async () => {
  const uptimes = [[0, "up 0 s"], [90, "up 90 s"], [119, "up 119 s"], [120, "up 2 min"], [600, "up 10 min"],
    [7199, "up 120 min"], [7200, "up 2 h"], [10000, "up 3 h"]];
  const rendered = articles(await render(uptimes.map(([seconds], index) => withFacts(`2026112${index}T010000000Z`, { uptimeSeconds: seconds }))));
  expect(rendered.map(factsLine)).toEqual(uptimes.map(([, text]) => text));
});

it("keeps a Try again button beside a failed load, and none when the list loaded", async () => {
  const failed = await render([], "The crashes could not be read.");
  expect(failed).toContain("The crashes could not be read.");
  expect(failed).toContain("Try again");
  expect(await render([error])).not.toContain("Try again");
});

// A stack is for the bug report, not for reading on the page: it waits behind a closed Technical details, which a
// crash without one does not offer.
it("keeps each stack behind a closed Technical details, and offers none without a stack", async () => {
  const stack = "Error: read ECONNRESET\n    at TLSWrap.onStreamRead (node:internal/stream_base_commons:216:20)";
  const [withStack, withoutStack] = articles(await render([
    { ...error, id: "20261124T041805124Z", error: { ...error.error, stack } },
    error
  ]));
  const details = /<details(?<attributes>[^>]*)>\s*<summary[^>]*>(?<summary>[^<]*)<\/summary>\s*<pre[^>]*>(?<stack>[\s\S]*?)<\/pre>\s*<\/details>/u
    .exec(withStack)?.groups;
  expect(details?.summary.trim()).toBe("Technical details");
  expect(details?.attributes).not.toMatch(/\bopen\b/u);
  expect(details?.stack).toContain("TLSWrap.onStreamRead");
  expect(withStack.replace(/<details[\s\S]*?<\/details>/u, "")).not.toContain("TLSWrap.onStreamRead");
  expect(withoutStack).not.toContain("Technical details");
});
