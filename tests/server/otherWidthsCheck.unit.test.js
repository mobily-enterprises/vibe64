import assert from "node:assert/strict";
import test from "node:test";

import { expectUsableAtOtherWidths, viewportsNamed } from "../e2e/support/other-widths.ts";

// A page that shows the same thing throughout: a root with no controls, no open overlays and no chat toggles. Its
// in-page reads run here, against this document, as page.evaluate runs them in the browser.
function unchangingPage(t) {
  const root = { outerHTML: "<main>Unchanged</main>", scrollWidth: 390, clientWidth: 390,
    checkVisibility: () => true, querySelectorAll: () => [] };
  Object.assign(globalThis, { window: globalThis, document: { querySelector: () => root, querySelectorAll: () => [] } });
  t.after(() => {
    for (const name of ["window", "document", "lastWidthCheck", "widthCheckScroll"]) delete globalThis[name];
  });
  let viewport = { width: 1280, height: 900 };
  const widthsShown = [];
  const page = {
    viewportSize: () => viewport,
    async setViewportSize(size) {
      viewport = size;
      widthsShown.push(size.width);
    },
    evaluate: async (read, argument) => read(argument),
    getByRole: () => ({ count: async () => 0, evaluateAll: async (press, argument) => press([], argument) })
  };
  return { page, widthsShown };
}

test("an unchanged page is checked again at other widths or in another root, and only then", async (t) => {
  const { page, widthsShown } = unchangingPage(t);

  await expectUsableAtOtherWidths(page, "main", viewportsNamed("compact"));
  assert.deepEqual(widthsShown, [390, 1280]);
  // The same root at the same widths has the same layout: it is not checked again.
  await expectUsableAtOtherWidths(page, "main", viewportsNamed("compact"));
  assert.deepEqual(widthsShown, [390, 1280]);

  await expectUsableAtOtherWidths(page, "main", viewportsNamed("medium"));
  assert.deepEqual(widthsShown, [390, 1280, 768, 1280]);
  await expectUsableAtOtherWidths(page, ".other", viewportsNamed("medium"));
  assert.deepEqual(widthsShown, [390, 1280, 768, 1280, 768, 1280]);
});
