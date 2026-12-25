import assert from "node:assert/strict";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { registerStreamRoutes } from "../../packages/vibe64-source-editor/src/server/streamRoutes.js";

/** The open file's change stream, answering with whatever its service stream throws. */
function changeStream(failure) {
  const handlers = new Map();
  registerStreamRoutes({
    serviceRoute: (method, address, _options, handler) => handlers.set(`${method} ${address}`, handler)
  }, { sourceEditor: { streamFileChanges: async () => { throw failure; } } });
  return handlers.get("GET /sessions/:sessionId/source-editor/changes/stream");
}

async function streamed(handler, query) {
  const written = [];
  const raw = { writeHead() {}, write: (text) => written.push(text), end() {}, destroyed: false, writableEnded: false };
  await handler({ params: { sessionId: "one" }, query }, { raw });
  return written.join("");
}

test("the change stream names a missing file and a server fault in the editor's words, never the host's paths", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-change-stream-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const missing = await lstat(path.join(root, "does-not-exist.js")).catch((error) => error);
  assert.equal(missing.code, "ENOENT");
  const gone = await streamed(changeStream(missing), { path: "does-not-exist.js" });
  assert.match(gone, /That file or folder is no longer in the session's source\./u);
  const fault = Object.assign(new Error(`EACCES: permission denied, open '${path.join(root, "x.js")}'`), { code: "EACCES" });
  const failed = await streamed(changeStream(fault), { path: "x.js" });
  assert.match(failed, /Source editor operation failed\./u);
  for (const text of [gone, failed]) {
    assert.equal(text.includes(root), false, text);
    assert.match(text, /"fatal":true/u);
  }
});
