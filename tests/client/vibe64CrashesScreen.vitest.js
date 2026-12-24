import { computed, createSSRApp, h, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { expect, it, vi } from "vitest";

const list = vi.hoisted(() => ({ records: [] }));
vi.mock("@/composables/useVibe64Crashes.js", () => ({
  useVibe64CrashList: () => ({
    acknowledge: vi.fn(),
    acknowledging: ref(false),
    actionError: ref(""),
    copiedId: ref(""),
    copyReport: vi.fn(),
    isInitialLoading: ref(false),
    limit: ref(100),
    loadError: ref(""),
    records: computed(() => list.records),
    removed: ref({ count: 0, unacknowledged: 0, lastRemovedAt: null }),
    unacknowledged: computed(() => list.records.filter((record) => record.kind !== "unreadable" && !record.acknowledged).length)
  })
}));

import CrashesScreen from "../../src/components/studio/Vibe64CrashesScreen.vue";

// The Crashes page shows each record as the server counts it: a crash nobody acknowledged is marked open, an
// acknowledged one says who and when, and an unreadable record, which the server neither counts nor lets anyone
// acknowledge, is shown without claiming it waits for an acknowledgement.

async function render(records) {
  list.records = records;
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
