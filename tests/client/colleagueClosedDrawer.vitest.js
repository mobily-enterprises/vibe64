import path from "node:path";
import { readFileSync } from "node:fs";
import { parse } from "@vue/compiler-sfc";
import { describe, expect, it } from "vitest";

// The Colleague's side drawer stays in the page while it is closed (Vuetify slides it past the right edge), and on a
// phone, where a dialog shows the Colleague instead, it is always closed. Its header still held a second "Close
// Colleague" button off-screen, which keyboard and screen-reader users could reach and tools found first (8 Dec 2026:
// a browser check clicked it and found it "outside of the viewport"). A closed drawer is inert: nothing in it can be
// focused, clicked or read until it opens.
describe("the Colleague's closed side drawer", () => {
  it("is inert exactly while it is not the open Colleague", () => {
    const source = readFileSync(path.resolve("packages/vibe64-colleague/src/client/Vibe64Colleague.vue"), "utf8");
    const template = parse(source).descriptor.template.content;
    const drawer = /<VNavigationDrawer\b[^>]*>/su.exec(template)?.[0] || "";
    expect(drawer).toContain(':model-value="drawerOpen"');
    expect(drawer).toContain(':inert="!drawerOpen"');
    expect(source).toContain("const drawerOpen = computed(() => frameOpen.value && !xs.value);");
  });
});
