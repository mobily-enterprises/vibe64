import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PUBLIC_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Every .vue file below folder (relative to the public root), never looking inside node_modules. */
async function vueFiles(folder) {
  const found = [];
  for (const entry of await readdir(path.join(PUBLIC_ROOT, folder), { withFileTypes: true })) {
    const relative = path.join(folder, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules") found.push(...await vueFiles(relative));
    else if (entry.isFile() && entry.name.endsWith(".vue")) found.push(relative);
  }
  return found;
}

// v-pending is JSKIT's directive, imported by each component that uses it: nothing registers it for the whole app, so
// a component that uses it without the import renders a button that never shows it is busy (8 Dec 2026: the Passes
// menu and its suggestion). The app's own components and its packages' (the browser loan's switch, banner and
// settings use it) alike.
test("every public component that uses v-pending imports the directive", async () => {
  const files = [...await vueFiles("src"), ...await vueFiles("packages")];
  assert.ok(files.some((file) => file.startsWith(`packages${path.sep}`)), "the packages' components are read");
  const missing = [];
  for (const file of files) {
    const source = await readFile(path.join(PUBLIC_ROOT, file), "utf8");
    if (/\sv-pending[=\s>]/u.test(source) && !/import \{ vPending \} from "@jskit-ai\/shell-web\/client\/directives\/vPending";/u.test(source)) {
      missing.push(file);
    }
  }
  assert.deepEqual(missing, []);
});
