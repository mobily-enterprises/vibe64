import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

// v-pending is JSKIT's directive, imported by each component that uses it: nothing registers it for the whole app, so
// a component that uses it without the import renders a button that never shows it is busy (8 Dec 2026: the Passes
// menu and its suggestion).
test("every public component that uses v-pending imports the directive", async () => {
  const packages = new URL("../../src/", import.meta.url);
  const entries = await readdir(packages, { recursive: true });
  const missing = [];
  for (const entry of entries.filter((name) => name.endsWith(".vue") && !name.includes("node_modules"))) {
    const source = await readFile(new URL(entry, packages), "utf8");
    if (/\sv-pending[=\s>]/u.test(source) && !/import \{ vPending \} from "@jskit-ai\/shell-web\/client\/directives\/vPending";/u.test(source)) {
      missing.push(entry);
    }
  }
  assert.deepEqual(missing, []);
});
