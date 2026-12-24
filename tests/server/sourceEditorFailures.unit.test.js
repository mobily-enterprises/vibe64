import assert from "node:assert/strict";
import test from "node:test";

import { sourceEditorError } from "../../packages/vibe64-source-editor/src/server/sourceEditorPaths.js";
import {
  runSourceEditorOperation,
  streamSourceEditorOperation
} from "../../packages/vibe64-source-editor/src/server/sourceFiles.js";

// 23 Dec 2026: every source editor failure without a status of its own (a read the disk refused, a crash) was answered
// as the person's 400 with the error's own words, which name the host's paths. A response and a stream's error event
// cannot leave it to the framework's 500, so the editor answers it 500 in its own words.
const fault = () => Object.assign(new Error("EACCES: permission denied, open '/srv/editor/private/shop/source/src/app.js'"),
  { code: "EACCES" });

test("a source editor refusal keeps its words and its status or 400, a path gone is a 404, and the server's own fault a 500 in the editor's words", async () => {
  const refused = await runSourceEditorOperation(() => {
    throw sourceEditorError("The file changed while opening. Try downloading again.", "vibe64_source_editor_file_changed", {}, 409);
  });
  assert.deepEqual([refused.statusCode, refused.code, refused.error],
    [409, "vibe64_source_editor_file_changed", "The file changed while opening. Try downloading again."]);

  // A refusal with a code of its own but no status (a provider's) keeps its words, as the person's 400.
  const coded = await runSourceEditorOperation(() => {
    throw Object.assign(new Error("The provider could not stop."), { code: "native_stop_failed" });
  });
  assert.deepEqual([coded.statusCode, coded.code, coded.error], [400, "native_stop_failed", "The provider could not stop."]);

  const gone = await runSourceEditorOperation(() => {
    throw Object.assign(new Error("ENOENT: no such file or directory, open '/srv/editor/private/shop/source/src/gone.js'"),
      { code: "ENOENT" });
  });
  assert.deepEqual([gone.statusCode, gone.code], [404, "vibe64_source_editor_path_missing"]);
  assert.doesNotMatch(gone.error, /\/srv\//u);

  const failed = await runSourceEditorOperation(() => { throw fault(); });
  assert.deepEqual([failed.ok, failed.statusCode, failed.code, failed.error],
    [false, 500, "vibe64_source_editor_failed", "Source editor operation failed."]);
  assert.doesNotMatch(JSON.stringify(failed), /\/srv\/|EACCES/u);

  const events = [];
  await streamSourceEditorOperation(() => { throw fault(); }, { emit: event => events.push(event) });
  assert.deepEqual(events.map(event => [event.type, event.statusCode, event.code, event.error]),
    [["source-explanation.error", 500, "vibe64_source_editor_failed", "Source editor operation failed."]]);
});
