// On 24 Nov 2026 a chat send in a hosted session waited inside its request for the workspace preparation, and the
// edge in front of the workspace ended it after a minute ("Request failed with status 504."). Nothing in the
// editor's log said that request had been waiting: every answer that comes late, and every request whose client
// gave up before its answer, is now logged with its route and how long it took from its arrival.
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import Fastify from "fastify";
import { registerSlowRequestLog } from "../../server/lib/slowRequestLog.js";

function recordingLogger() {
  const lines = [];
  const waiting = [];
  const record = (level) => (fields, message) => {
    const line = { level, message, ...fields };
    lines.push(line);
    for (const wait of waiting.filter((entry) => entry.matches(line))) {
      waiting.splice(waiting.indexOf(wait), 1);
      wait.resolve(line);
    }
  };
  const logger = { debug() {}, error: record("error"), info: record("info"), warn: record("warn"), child: () => logger };
  // The next line that matches, as it is written: a test waits on the log itself, never on a clock.
  const nextLine = (matches) => new Promise((resolve) => { waiting.push({ matches, resolve }); });
  return { lines, logger, nextLine };
}

async function slowServer(t, logger) {
  // The log's clock, which the late route moves on by the time its answer takes instead of taking it.
  const realNow = performance.now.bind(performance);
  let elapsedInRoutes = 0;
  t.mock.method(performance, "now", () => realNow() + elapsedInRoutes);
  const app = Fastify();
  registerSlowRequestLog(app, { logger, slowMs: 100 });
  app.get("/quick/:id", async () => ({ ok: true }));
  app.post("/slow/:sessionId/agent-message", async () => {
    // An answer 150 ms after its arrival, past the 100 ms the log calls slow.
    elapsedInRoutes += 150;
    return { ok: true };
  });
  // A route that never answers; by the time its client gives up it has waited 150 ms. Each arrival is announced, so
  // the client leaves only once the server has the request (its onRequest hook ran and, for a POST, its body was read).
  const arrivals = [];
  const neverAnswers = () => {
    elapsedInRoutes += 150;
    arrivals.shift()?.();
    return new Promise(() => {});
  };
  app.get("/never/:id", neverAnswers);
  app.post("/never/:id", neverAnswers);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const nextArrival = () => new Promise((resolve) => { arrivals.push(resolve); });
  return { app, nextArrival };
}

test("a late answer and a request its client gave up on are logged with their route and time from arrival", async (t) => {
  const { lines, logger, nextLine } = recordingLogger();
  const { app, nextArrival } = await slowServer(t, logger);
  try {
    assert.equal((await app.inject({ method: "GET", url: "/quick/1?token=secret" })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: "/slow/s1/agent-message?token=secret" })).statusCode, 200);
    const late = lines.filter(({ event }) => event === "vibe64.server.slow_answer");
    assert.equal(late.length, 1, "only the late answer is logged");
    assert.equal(late[0].level, "warn");
    assert.equal(late[0].method, "POST");
    assert.equal(late[0].route, "/slow/:sessionId/agent-message");
    assert.equal(late[0].statusCode, 200);
    assert.ok(late[0].elapsedMs >= 150, "measured from its arrival");

    // A client (the edge) that ends the request before its answer, with and without a body the server read.
    const { port } = app.server.address();
    const abandoned = [];
    for (const method of ["GET", "POST"]) {
      const logged = nextLine((line) => line.event === "vibe64.server.request_abandoned");
      const arrived = nextArrival();
      const body = method === "POST" ? JSON.stringify({ message: "secret words" }) : "";
      const request = http.request({ host: "127.0.0.1", port, method, path: "/never/2?token=secret",
        headers: body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {} });
      request.on("error", () => {});
      request.end(body);
      await arrived;
      request.destroy();
      abandoned.push(await logged);
    }
    assert.deepEqual(abandoned.map(({ method }) => method), ["GET", "POST"], "a request its client gave up on is logged");
    for (const line of abandoned) {
      assert.equal(line.level, "warn");
      assert.equal(line.route, "/never/:id");
      assert.ok(line.elapsedMs >= 150, "measured from its arrival");
    }
    assert.equal(JSON.stringify(lines).includes("secret"), false, "a query is never logged");
  } finally {
    await app.close();
  }
});
