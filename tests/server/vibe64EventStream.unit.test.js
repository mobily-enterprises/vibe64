import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import {
  sendVibe64EventStream
} from "../../packages/vibe64-core/src/server/eventStream.js";

function eventStreamReply() {
  const raw = new EventEmitter();
  raw.chunks = [];
  raw.destroyed = false;
  raw.ended = false;
  raw.end = () => {
    raw.ended = true;
  };
  raw.write = (chunk) => {
    raw.chunks.push(String(chunk));
  };
  raw.writeHead = (statusCode, headers) => {
    raw.headers = headers;
    raw.statusCode = statusCode;
  };
  return {
    hijacked: false,
    hijack() {
      this.hijacked = true;
    },
    raw
  };
}

test("Vibe64 event streams frame events and release registered resources", async () => {
  const reply = eventStreamReply();
  let released = false;

  await sendVibe64EventStream(reply, async ({ emit, isClosed, onClose }) => {
    assert.equal(isClosed(), false);
    onClose(() => {
      released = true;
    });
    emit("source.updated", {
      path: "src/app.js"
    });
  });

  assert.equal(reply.hijacked, true);
  assert.equal(reply.raw.statusCode, 200);
  assert.equal(reply.raw.headers["Content-Type"], "text/event-stream; charset=utf-8");
  assert.equal(reply.raw.chunks.join(""), [
    "retry: 3000\n",
    ": connected\n\n",
    "event: source.updated\n",
    "data: {\"path\":\"src/app.js\"}\n\n"
  ].join(""));
  assert.equal(released, true);
  assert.equal(reply.raw.ended, true);
});

test("Vibe64 event streams return a named error event when setup fails", async () => {
  const reply = eventStreamReply();

  await sendVibe64EventStream(reply, async () => {
    throw new Error("watch failed");
  }, {
    errorEvent: "source.sync.error"
  });

  assert.match(reply.raw.chunks.join(""), /event: source\.sync\.error\ndata: \{"error":"watch failed"\}/u);
  assert.equal(reply.raw.ended, true);
});

test("Vibe64 event streams release every resource when a close handler fails", async () => {
  const reply = eventStreamReply();
  let released = false;

  await sendVibe64EventStream(reply, async ({ onClose }) => {
    onClose(() => {
      throw new Error("already gone");
    });
    onClose(() => {
      released = true;
    });
  });

  assert.equal(released, true);
  assert.equal(reply.raw.ended, true);
});

/** The heartbeat timers a stream starts and clears, held by the test, which fires them itself. */
function heldHeartbeats(t) {
  const { setInterval: realSet, clearInterval: realClear } = globalThis;
  const started = [];
  const cleared = [];
  globalThis.setInterval = (tick, ms) => {
    const timer = { tick, ms, unref() {} };
    started.push(timer);
    return timer;
  };
  globalThis.clearInterval = (timer) => {
    cleared.push(timer);
  };
  t.after(() => {
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  });
  return { started, cleared };
}

test("Vibe64 event streams stop writing and release every resource once, without ending the reply, when the client goes away", async (t) => {
  const heartbeats = heldHeartbeats(t);
  const reply = eventStreamReply();
  const released = [];
  let stream = null;
  let finish = () => {};
  const running = sendVibe64EventStream(reply, (api) => {
    stream = api;
    return new Promise((resolve) => {
      finish = resolve;
    });
  }, { heartbeatMs: 1000, retryMs: 0 });

  assert.deepEqual(heartbeats.started.map((timer) => timer.ms), [1000]);
  const [heartbeat] = heartbeats.started;
  stream.onClose(() => released.push("watcher"));
  stream.onClose(() => released.push("timer"));
  heartbeat.tick();
  assert.equal(reply.raw.chunks.join(""), ": connected\n\n: heartbeat\n\n", "no retry line when retryMs is 0, and a heartbeat while open");

  reply.raw.emit("close");
  assert.deepEqual(released, ["watcher", "timer"]);
  assert.equal(stream.isClosed(), true);
  stream.emit("source.updated", { path: "src/app.js" });
  heartbeat.tick();
  assert.equal(reply.raw.chunks.join(""), ": connected\n\n: heartbeat\n\n", "nothing is written after the client went away");
  stream.onClose(() => released.push("late"));
  assert.deepEqual(released, ["watcher", "timer", "late"], "a handler registered after the close runs at once");
  reply.raw.emit("close");
  assert.deepEqual(released, ["watcher", "timer", "late"], "a second close runs no handler again");

  finish();
  await running;
  assert.deepEqual(released, ["watcher", "timer", "late"]);
  assert.equal(reply.raw.ended, false, "a stream the client closed is not ended again");
  assert.equal(reply.raw.listenerCount("close"), 0);
  assert.deepEqual(heartbeats.cleared, [heartbeat], "the heartbeat is cleared");
});
