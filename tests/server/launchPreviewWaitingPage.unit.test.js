import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { previewStartingHtml } from "../../packages/vibe64-terminals/src/server/launchPreviewWaitingPage.js";

/**
 * The starting page's script, run against the page's own words with a clock the test moves: each check of its address
 * is answered 503 (the app is still away), and each wait is fired by `tick`.
 */
function startingPage(html) {
  const script = /<script>(?<source>.*)<\/script>/su.exec(html).groups.source;
  const text = (id) => new RegExp(`<[a-z0-9]+ id="${id}"[^>]*>(?<text>[^<]*)<`, "u").exec(html)?.groups.text ?? null;
  const element = (id) => ({ hidden: /<button id="waiting-retry"[^>]* hidden>/u.test(html), listeners: {}, textContent: text(id),
    addEventListener(type, listener) { this.listeners[type] = listener; } });
  const elements = { "waiting-detail": element("waiting-detail"), "waiting-heading": element("waiting-heading"),
    "waiting-retry": text("waiting-retry") === null ? null : element("waiting-retry") };
  const page = { elements, now: 0, reloads: 0, timers: [] };
  vm.runInNewContext(script, {
    document: { getElementById: (id) => elements[id] ?? null, visibilityState: "visible", addEventListener() {},
      documentElement: { getAttribute: () => null } },
    fetch: async () => ({ headers: { get: () => null }, status: 503 }),
    location: { href: "http://preview.test/home", reload() { page.reloads += 1; } },
    performance: { now: () => page.now },
    setTimeout(callback) { page.timers.push(callback); return page.timers.length; },
    clearTimeout() {}
  });
  page.tick = async (seconds) => {
    page.now = seconds * 1000;
    for (const callback of page.timers.splice(0)) callback();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return page;
}

// c118 F1: an app that went away for good left the starting page saying "Starting preview." for ever, with no end and
// no way on; it now says it is slow, then that the app may have stopped, with Try again.
test("the starting page says when the app is slow, then that it may have stopped, and offers Try again", async () => {
  const page = startingPage(previewStartingHtml());
  const { "waiting-detail": detail, "waiting-heading": heading, "waiting-retry": retry } = page.elements;
  assert.ok(retry, "the starting page has a Try again button");
  assert.equal(heading.textContent, "Starting preview.");
  assert.equal(detail.textContent, "This page carries on by itself once it is ready.");
  assert.equal(retry.hidden, true, "Try again waits until the start is late");

  await page.tick(50);
  assert.equal(heading.textContent, "Starting preview.");
  assert.equal(detail.textContent, "Still starting. Big apps can take a minute.");
  assert.equal(retry.hidden, true);

  await page.tick(301);
  assert.equal(heading.textContent, "This is taking longer than it should.");
  assert.match(detail.textContent, /The app may have stopped\./u);
  assert.equal(retry.hidden, false);
  assert.equal(page.reloads, 0, "a late start still waits for the app");
  assert.ok(page.timers.length > 0, "a late start keeps checking");

  retry.listeners.click();
  assert.equal(page.reloads, 1);
});
