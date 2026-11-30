import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import test from "node:test";

import { PREVIEW_PROXY_TOKEN_QUERY_PARAM } from "../../packages/vibe64-terminals/src/shared/launchPreviewProtocol.js";
import { createLaunchPreviewProxyRegistry } from "../../packages/vibe64-terminals/src/server/launchPreviewProxy.js";

// How long the app may take to learn its visitor left once the browser's connection to the Preview closes.
const GONE_BOUND_MS = 1000;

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
  let port = 0;
  const listen = () => new Promise((resolve) => app.listen(port, "127.0.0.1", resolve));
  const stop = () => {
    app.closeAllConnections();
    return new Promise((resolve) => app.close(resolve));
  };
  await listen();
  port = app.address().port;
  const registry = createLaunchPreviewProxyRegistry({ env: process.env, ...registryOptions });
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

function waitFor(condition) {
  return new Promise((resolve) => {
    const check = () => (condition() ? resolve() : setTimeout(check, 5));
    check();
  });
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
  const { listen, previewUrl, records, stop } = await appBehindPreview(t, "session-browser-gone-restart", (request, response) => {
    response.writeHead(200, { "content-type": "text/javascript" });
    response.end("export default 1;");
  }, { targetRestartWaitMs: 5000 });
  // The app has answered once, so a refusal now is a restart, which the Preview waits out before it asks the app.
  assert.equal((await browserGets(previewUrl("/src/app.js"))).status, 200);
  await stop();
  const browser = browserAsks(previewUrl("/src/main.js"));
  // jskit-test: fixed-wait - the restart's downtime the stand-in app simulates, in which the browser leaves
  await new Promise((resolve) => setTimeout(resolve, 150));
  browser.destroy();
  await listen();
  assert.equal((await browserGets(previewUrl("/src/after.js"))).status, 200);
  // jskit-test: fixed-wait - three of the Preview's 50 ms retries with the app back, in which the left request must not reach it
  await new Promise((resolve) => setTimeout(resolve, 150));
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
        // jskit-test: fixed-wait - the pauses of a streamed answer that the stand-in app simulates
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
