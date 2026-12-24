import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { createServer, request as httpRequest } from "node:http";
import test from "node:test";

import { PREVIEW_PROXY_TOKEN_QUERY_PARAM } from "../../packages/vibe64-terminals/src/shared/launchPreviewProtocol.js";
import { createLaunchPreviewProxyRegistry } from "../../packages/vibe64-terminals/src/server/launchPreviewProxy.js";
import { configureVibe64SessionDebugLog } from "../../packages/vibe64-runtime/src/shared/sessionDebugLog.js";
import { portBelowEphemeralRange } from "../fixtures/portBelowEphemeralRange.js";

// How long the app may take to learn its visitor left once the browser's connection to the Preview closes.
const GONE_BOUND_MS = 1000;
// The Preview's debug events, one of which ends its handling of each request it forwards, however that request ends.
const PREVIEW_REQUEST_ENDS = new Set(["browserGone", "done", "error", "htmlTooLarge", "startingHtml"]
  .map((end) => `server.launchPreviewProxy.request.${end}`));

/**
 * A real app behind a real Preview (the registry's proxy, as the editor runs it). `handle` answers the app's
 * requests; each request's record says whether the app saw its visitor leave (its response closed before it
 * finished, as an app watches). `stop` and `listen` take the app away and bring it back on its port, as a
 * restarting development server does.
 */
async function appBehindPreview(t, sessionId, handle, registryOptions = {}) {
  const records = [];
  const appConnections = [];
  const app = createServer((request, response) => {
    const record = { finished: false, gone: false, path: new URL(request.url, "http://app").pathname };
    record.goneSeen = new Promise((resolve) => (record.markGone = resolve));
    records.push(record);
    response.once("close", () => {
      record.finished = response.writableFinished;
      if (!response.writableFinished) {
        record.gone = true;
        record.markGone();
      }
    });
    handle(request, response);
  });
  app.on("connection", (socket) => appConnections.push(socket));
  // The app listens on this port again after it stops, so it is one below the ephemeral range, where no other process's
  // listen(0) or outgoing connection is given it meanwhile.
  const port = await portBelowEphemeralRange();
  const listen = () => new Promise((resolve) => app.listen(port, "127.0.0.1", resolve));
  const stop = () => {
    app.closeAllConnections();
    return new Promise((resolve) => app.close(resolve));
  };
  await listen();
  const registry = createLaunchPreviewProxyRegistry({ env: {}, ...registryOptions });
  t.after(async () => {
    await registry.closeAll();
    if (app.listening) await stop();
  });
  const preview = new URL((await registry.ensure(sessionId, `http://127.0.0.1:${port}/`)).href);
  const previewUrl = (pathname) => {
    const url = new URL(pathname, preview.origin);
    url.searchParams.set(PREVIEW_PROXY_TOKEN_QUERY_PARAM, preview.searchParams.get(PREVIEW_PROXY_TOKEN_QUERY_PARAM));
    return url;
  };
  return { appConnections, listen, previewUrl, records, stop };
}

/** A browser's request that it may leave at any moment: its errors after leaving are its own. */
function browserAsks(url) {
  const browser = httpRequest(url, { agent: false });
  browser.on("error", () => {});
  browser.end();
  return browser;
}

/** A browser's request it waits out: the answer's status and whole text. */
function browserGets(url, { body, method = "GET" } = {}) {
  return new Promise((resolve, reject) => {
    const browser = httpRequest(url, { agent: false, method }, (answer) => {
      let text = "";
      answer.setEncoding("utf8");
      answer.on("data", (chunk) => (text += chunk));
      answer.once("end", () => resolve({ status: answer.statusCode, text }));
      answer.once("error", reject);
    });
    browser.once("error", reject);
    browser.end(body);
  });
}

/** Resolves "gone" when the app saw its visitor leave within the bound, else "still running". */
async function appLearnsWithinBound(record) {
  let timer;
  return Promise.race([
    record.goneSeen.then(() => "gone"),
    new Promise((resolve) => (timer = setTimeout(resolve, GONE_BOUND_MS, "still running")))
  ]).finally(() => clearTimeout(timer));
}

/** Resolves once `condition` holds; fails, naming `what` it waited for, if it does not within `boundMs`. */
function waitFor(condition, what = "the condition holds", boundMs = 5000) {
  const deadline = Date.now() + boundMs;
  return new Promise((resolve, reject) => {
    const check = () => {
      if (condition()) resolve();
      else if (Date.now() > deadline) reject(new Error(`timed out waiting until ${what}`));
      else setTimeout(check, 5);
    };
    check();
  });
}

/**
 * Turns the Preview's debug log on for this test and collects its entries, and collects the path of each request
 * Node's HTTP client saw refused (an app away), as its `http.client.request.error` diagnostics channel reports it.
 */
function watchPreview(t) {
  const logged = [];
  const refused = [];
  t.mock.method(console, "info", (line) => {
    const entry = /^\[VIBE64_SESSION_DEBUG\] (\{.*\})$/u.exec(String(line));
    if (entry) logged.push(JSON.parse(entry[1]));
  });
  const previousDebug = process.env.VIBE64_PREVIEW_DEBUG;
  process.env.VIBE64_PREVIEW_DEBUG = "1";
  configureVibe64SessionDebugLog({ VIBE64_SESSION_DEBUG: "1" });
  const onError = ({ error, request }) => {
    if (error?.code === "ECONNREFUSED") refused.push(new URL(request.path, "http://app").pathname);
  };
  subscribe("http.client.request.error", onError);
  t.after(() => {
    unsubscribe("http.client.request.error", onError);
    configureVibe64SessionDebugLog({});
    if (previousDebug === undefined) delete process.env.VIBE64_PREVIEW_DEBUG;
    else process.env.VIBE64_PREVIEW_DEBUG = previousDebug;
  });
  return {
    ended: (pathname) => logged.some((entry) => entry.pathname === pathname && PREVIEW_REQUEST_ENDS.has(entry.event)),
    refused: (pathname) => refused.includes(pathname)
  };
}

test("a request the browser leaves before the app's first byte ends at the app at once", async (t) => {
  let arrived;
  const appHasIt = new Promise((resolve) => (arrived = resolve));
  const { previewUrl, records } = await appBehindPreview(t, "session-browser-gone-first-byte", (request, response) => {
    arrived();
    // A chat still thinking: its answer starts later, then streams until its visitor is gone.
    let tick;
    const start = setTimeout(() => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      tick = setInterval(() => response.write("data: more\n\n"), 20);
    }, 300);
    response.once("close", () => {
      clearTimeout(start);
      clearInterval(tick);
    });
  });
  const browser = browserAsks(previewUrl("/chat/stream"));
  await appHasIt;
  browser.destroy();
  assert.equal(await appLearnsWithinBound(records[0]), "gone");
});

test("a browser that leaves while its app restarts is never sent to the app", async (t) => {
  const preview = watchPreview(t);
  const { listen, previewUrl, records, stop } = await appBehindPreview(t, "session-browser-gone-restart", (request, response) => {
    response.writeHead(200, { "content-type": "text/javascript" });
    response.end("export default 1;");
  }, { targetRestartWaitMs: 5000 });
  // The app has answered once, so a refusal now is a restart, which the Preview waits out before it asks the app.
  assert.equal((await browserGets(previewUrl("/src/app.js"))).status, 200);
  await stop();
  const browser = browserAsks(previewUrl("/src/main.js"));
  // The browser leaves while the Preview waits the restart out: it has tried the app and been refused.
  await waitFor(() => preview.refused("/src/main.js"), "the Preview tried the app while it was away");
  browser.destroy();
  await listen();
  assert.equal((await browserGets(previewUrl("/src/after.js"))).status, 200);
  // Once the Preview is done with the left request, however it ended, nothing sends it to the app any more.
  await waitFor(() => preview.ended("/src/main.js"), "the Preview is done with the request its browser left");
  assert.deepEqual(records.map(({ path }) => path), ["/src/app.js", "/src/after.js"]);
});

test("completed answers arrive whole and the Preview keeps its connection to the app", async (t) => {
  const { appConnections, previewUrl, records } = await appBehindPreview(t, "session-browser-stays", (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += chunk));
    request.on("end", async () => {
      const page = request.url.startsWith("/page");
      response.writeHead(200, { "content-type": page ? "text/html" : "text/plain" });
      // A streamed answer in pieces with pauses between them, the shape a browser leaving would cut.
      for (const piece of ["one ", "two ", "three ", `got ${body.length}`]) {
        response.write(piece);
        // jskit-test: fixed-wait - the pauses of a streamed answer that the stand-in app simulates: the test waits only for each answer's end, and each pause spreads the answer over time so the Preview forwards it in pieces with both connections idle between them; a gate on the browser having each piece cannot pace the page, which the Preview holds whole to add its bridge
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      response.end();
    });
  });
  const first = await browserGets(previewUrl("/first"));
  const second = await browserGets(previewUrl("/second"), { body: "x".repeat(64 * 1024), method: "POST" });
  const page = await browserGets(previewUrl("/page"));
  assert.deepEqual([first, second], [
    { status: 200, text: "one two three got 0" },
    { status: 200, text: `one two three got ${64 * 1024}` }
  ]);
  assert.equal(page.status, 200);
  assert.match(page.text, /one two three got 0$/u);
  assert.match(page.text, /data-vibe64-preview-bridge="1"/u);
  await waitFor(() => records.length === 3 && records.every((record) => record.finished || record.gone));
  assert.deepEqual(records.map(({ finished, gone, path }) => ({ finished, gone, path })), [
    { finished: true, gone: false, path: "/first" },
    { finished: true, gone: false, path: "/second" },
    { finished: true, gone: false, path: "/page" }
  ]);
  assert.equal(appConnections.length, 1, "the Preview's connection to the app is reused");
});
