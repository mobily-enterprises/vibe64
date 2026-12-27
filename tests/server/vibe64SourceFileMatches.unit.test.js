import assert from "node:assert/strict";
import test from "node:test";

import { sourceEditorFileMatches } from "../../packages/vibe64-source-editor/src/server/sourceFileMatches.js";

test("file-name matches rank by score, then path, and a smaller limit keeps the same first files", () => {
  const index = {
    paths: [
      "docs/readme-app.md",
      "src/zapp.js",
      "src/app.js",
      "src/apple.js",
      "app",
      "lib/my-app.js",
      "test/unrelated.js"
    ],
    truncated: false
  };
  const all = sourceEditorFileMatches(index, { query: "app" });
  assert.deepEqual(all.files.map((file) => file.path), [
    "app",
    "src/app.js",
    "src/apple.js",
    "docs/readme-app.md",
    "lib/my-app.js",
    "src/zapp.js"
  ]);
  assert.deepEqual(all.files[1], { language: "javascript", name: "app.js", path: "src/app.js" });
  assert.equal(all.truncated, false);
  const first = sourceEditorFileMatches(index, { query: "app", limit: 2 });
  assert.deepEqual(first.files, all.files.slice(0, 2));
  assert.equal(first.truncated, true);
  const unfiltered = sourceEditorFileMatches(index, { query: "", limit: 3 });
  assert.deepEqual(unfiltered.files.map((file) => file.path), ["docs/readme-app.md", "src/app.js", "src/apple.js"]);
  assert.equal(unfiltered.truncated, true);
});

// A session's file index lists every file, its packages included: tens of thousands of paths, and a one-letter query
// matches nearly all of them with the same score. Each keystroke keeps 80; ordering every match to keep them costs
// n log n path comparisons, so the comparisons per path grow with the index.
test("keeping the best file-name matches compares each path a bounded number of times", (t) => {
  let comparisons = 0;
  const localeCompare = String.prototype.localeCompare;
  t.mock.method(String.prototype, "localeCompare", function compare(...args) {
    comparisons += 1;
    return localeCompare.apply(this, args);
  });
  function comparisonsPerPath(count) {
    comparisons = 0;
    // An index in no particular order of these names: sorting already sorted paths compares each only once.
    const paths = Array.from({ length: count }, (_, position) => `src/a-${String((position * 7919) % count).padStart(6, "0")}.js`);
    const result = sourceEditorFileMatches({ paths, truncated: false }, { query: "a" });
    assert.equal(result.files.length, 80);
    assert.equal(result.files[0].path, "src/a-000000.js");
    assert.equal(result.files[79].path, "src/a-000079.js");
    return comparisons / count;
  }
  const few = comparisonsPerPath(200);
  const many = comparisonsPerPath(5000);
  assert.ok(many <= few, `path comparisons per path: ${few} at 200 paths, ${many} at 5,000`);
});
