// The build results menu: its button shows only when there are results, a failed build's error, or a target that offers
// downloads; its label counts the results or says why there are none; each result shows its size in B, KB or MB and the
// first 12 characters of its SHA-256.
import { ref } from "vue";
import { describe, expect, it, vi } from "vitest";
// Vuetify's components are imported by name from their own modules: each is replaced with a plain stand-in.
vi.mock("vuetify/components/VAlert", async () => ({ VAlert: (await import("./helpers/plainVuetifyStubs.js")).stubs.VAlert }));
vi.mock("vuetify/components/VBtn", async () => ({ VBtn: (await import("./helpers/plainVuetifyStubs.js")).stubs.VBtn }));
vi.mock("vuetify/components/VCard", async () => {
  const { stubs } = await import("./helpers/plainVuetifyStubs.js");
  return { VCard: stubs.VCard, VCardItem: stubs.VCardItem };
});
vi.mock("vuetify/components/VList", async () => {
  const { stubs } = await import("./helpers/plainVuetifyStubs.js");
  return { VList: stubs.VList, VListItem: stubs.VListItem };
});
vi.mock("vuetify/components/VMenu", async () => ({ VMenu: (await import("./helpers/plainVuetifyStubs.js")).stubs.VMenu }));

import ResultsMenu from "../../src/components/studio/Vibe64OutputResultsMenu.vue";
import { renderToHtml } from "./helpers/plainVuetifyStubs.js";

const SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function render({ results = [], error = null, targets = [] } = {}) {
  const surface = {
    outputExecution: ref({ error }),
    outputResults: ref(results),
    outputTargets: ref(targets)
  };
  return renderToHtml(ResultsMenu, { surface });
}

const result = (size, overrides = {}) => ({ id: `r-${size}`, name: `app-${size}.zip`, href: `/dl/${size}`, size, sha256: SHA, ...overrides });

describe("the build results button", () => {
  it("is not shown with no results, no error and no target that offers downloads", async () => {
    const html = await render({ targets: [{ id: "app" }, { id: "docs", downloads: [] }, null] });
    expect(html).not.toContain("Build results");
    expect(html).not.toContain("<button");
  });

  it("is shown, disabled and saying there are none yet, for a target that offers downloads", async () => {
    const html = await render({ targets: [{ id: "app", downloads: [{ name: "app.zip" }] }] });
    expect(html).toContain("Build results");
    expect(html).toContain("No build results yet");
    expect(html).toMatch(/<button[^>]*disabled/u);
  });

  it("counts the results it has", async () => {
    expect(await render({ results: [result(10)] })).toContain("1 downloadable result");
    const two = await render({ results: [result(10), result(20)] });
    expect(two).toContain("2 downloadable results");
    expect(two).not.toMatch(/<button[^>]*disabled/u);
  });

  it("is shown, enabled, with the build's error and a label that says it needs attention", async () => {
    const html = await render({ error: { message: "Build exited with code 2" } });
    expect(html).toContain("Build results need attention");
    expect(html).toContain("Build exited with code 2");
    expect(html).not.toMatch(/<button[^>]*disabled/u);
    expect(html).not.toContain("<li>");
  });
});

describe("a result's subtitle", () => {
  it.each([
    [0, "0 B"],
    [512, "512 B"],
    [1023, "1023 B"],
    [1024, "1.0 KB"],
    [2048, "2.0 KB"],
    [1024 * 1024 - 1, "1024.0 KB"],
    [1024 * 1024, "1.0 MB"],
    [3 * 1024 * 1024, "3.0 MB"]
  ])("for %s bytes reads %s and the first 12 characters of the digest", async (size, text) => {
    const html = await render({ results: [result(size)] });
    expect(html).toContain(`<i>${text} · SHA-256 0123456789ab…</i>`);
    expect(html).not.toContain("0123456789abc");
  });

  it("lists each result with its name", async () => {
    const html = await render({ results: [result(1), result(2)] });
    expect(html).toContain("<b>app-1.zip</b>");
    expect(html).toContain("<b>app-2.zip</b>");
  });
});
