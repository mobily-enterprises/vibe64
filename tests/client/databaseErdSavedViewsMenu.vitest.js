import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../../packages/vibe64-database-tools/src/client/components/DatabaseErd.vue", import.meta.url), "utf8");

// Vuetify's nested menus close their parents late: a click in a menu that closes on content click calls closeParents,
// which closes it after 40 ms and then its parent after 40 ms more, whatever happened meanwhile. Choosing a saved view
// closed Diagram options at once, and when it was opened again within those 80 ms the cascade shut it (7 Dec 2026: the
// Full screen button vanished under the click). The Saved views menu closes itself and Diagram options directly instead.
describe("the ERD's Saved views menu", () => {
  it("closes itself and Diagram options at once, never through Vuetify's delayed parent cascade", () => {
    const menu = /<v-menu ([^>]*)>\s*<template #activator="\{ props: menuProps \}"><v-btn v-bind="menuProps" size="small" variant="text">Saved views<\/v-btn>/u.exec(source);
    expect(menu, "the Saved views menu").toBeTruthy();
    expect(menu[1]).toContain('v-model="savedViewsOpen"');
    expect(menu[1]).toContain(':close-on-content-click="false"');
    expect(source).toMatch(/function closeOptions\(\) \{\s*savedViewsOpen\.value = false;\s*optionsOpen\.value = false;\s*\}/u);
    expect(source).toMatch(/async function loadView\(view\) \{ closeOptions\(\);/u);
    expect(source).toContain('title="Save view…" @click="closeOptions(); viewName = \'\'; viewDialog = true"');
  });
});
