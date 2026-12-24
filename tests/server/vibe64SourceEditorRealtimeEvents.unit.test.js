import assert from "node:assert/strict";
import test from "node:test";

import {
  VIBE64_SOURCE_EDITOR_FILE_CHANGED_EVENT,
  sourceEditorFileRealtimePayload
} from "@local/vibe64-core/server/sourceEditorRealtimeEvents";

test("Vibe64 source editor payload describes a saved file change", () => {
  const result = {
    fileChange: {
      hash: "hash-2",
      mtimeMs: 123.4,
      originId: "tab-1",
      path: "src/app.js",
      projectSlug: "shop",
      sessionId: "session-1",
      size: 42,
      updatedAt: "2026-07-02T08:00:00.000Z"
    },
    ok: true
  };

  assert.equal(VIBE64_SOURCE_EDITOR_FILE_CHANGED_EVENT, "vibe64.source-editor.file.changed");
  assert.deepEqual(sourceEditorFileRealtimePayload({ result }), {
    hash: "hash-2",
    mtimeMs: 123.4,
    originId: "tab-1",
    path: "src/app.js",
    projectSlug: "shop",
    sessionId: "session-1",
    size: 42,
    updatedAt: "2026-07-02T08:00:00.000Z"
  });
});

function completeFileChange() {
  return {
    hash: "hash-2",
    mtimeMs: 123.4,
    originId: "tab-1",
    path: "src/app.js",
    projectSlug: "shop",
    sessionId: "session-1",
    size: 42,
    updatedAt: "2026-07-02T08:00:00.000Z"
  };
}

test("Vibe64 source editor payload drops a file change missing any one required field", () => {
  for (const field of ["hash", "originId", "path", "projectSlug", "sessionId"]) {
    const fileChange = completeFileChange();
    delete fileChange[field];
    assert.deepEqual(sourceEditorFileRealtimePayload({
      result: {
        fileChange,
        ok: true
      }
    }), {}, `missing ${field}`);
  }
});

test("Vibe64 source editor payload leaves out negative, infinite and non-numeric sizes and times", () => {
  for (const [mtimeMs, size] of [[-1, "x"], [Number.NaN, Number.POSITIVE_INFINITY], ["later", -42]]) {
    const payload = sourceEditorFileRealtimePayload({
      result: {
        fileChange: {
          ...completeFileChange(),
          mtimeMs,
          size
        },
        ok: true
      }
    });
    assert.equal("mtimeMs" in payload, false, `mtimeMs ${String(mtimeMs)}`);
    assert.equal("size" in payload, false, `size ${String(size)}`);
    assert.equal(payload.hash, "hash-2");
  }
  const zeroPayload = sourceEditorFileRealtimePayload({
    result: {
      fileChange: {
        ...completeFileChange(),
        mtimeMs: 0,
        size: "0"
      },
      ok: true
    }
  });
  assert.equal(zeroPayload.mtimeMs, 0);
  assert.equal(zeroPayload.size, 0);
});

test("Vibe64 source editor payload ignores incomplete file changes", () => {
  assert.deepEqual(sourceEditorFileRealtimePayload({
    result: {
      fileChange: {
        hash: "hash-2",
        path: "src/app.js",
        sessionId: "session-1"
      },
      ok: true
    }
  }), {});
  assert.deepEqual(sourceEditorFileRealtimePayload({
    result: {
      error: "Save failed.",
      ok: false
    }
  }), {});
});
