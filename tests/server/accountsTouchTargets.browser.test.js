import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import vue from "@vitejs/plugin-vue";
import { createServer } from "vite";

// The top bar's "Set up AI" pill and the personal-use "What does this mean?" link keep their small look, and on a
// coarse pointer (a finger) each takes a tap anywhere in a band 48px high around it: rendered in a real browser with
// touch, each is hit at the top and bottom edge of that band and a tap there presses it. With a fine pointer the band
// is not there. At a desktop width and a phone width, where the pill is smaller.
const publicRoot = fileURLToPath(new URL("../../", import.meta.url));
const accounts = path.join(publicRoot, "packages/vibe64-accounts/src/client");
const TARGET = 48;

let root;
let server;
let browser;
let address;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "vibe64-accounts-touch-"));
  const browserRoot = path.join(root, "browser");
  await mkdir(browserRoot);
  await symlink(path.join(publicRoot, "node_modules"), path.join(browserRoot, "node_modules"), "dir");
  await writeFile(path.join(browserRoot, "index.html"), '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="app"></div><script type="module" src="/main.js"></script></body></html>');
  await writeFile(path.join(browserRoot, "main.js"), `
    import { createApp, h } from 'vue';
    import { createVuetify } from 'vuetify';
    import * as components from 'vuetify/components';
    import 'vuetify/styles';
    import { aiOnboardingNeeded } from ${JSON.stringify(path.join(accounts, "onboarding/aiOnboardingEvents.js"))};
    import Pill from ${JSON.stringify(path.join(accounts, "onboarding/AiOnboardingSetUpPill.vue"))};
    import PersonalUse from ${JSON.stringify(path.join(accounts, "studio/AiPersonalUse.vue"))};
    aiOnboardingNeeded.value = true;
    window.presses = [];
    document.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (button) window.presses.push(button.className.split(' ')[0]);
    }, true);
    createApp({ render: () => h('main', { style: 'display:flex;flex-direction:column;align-items:flex-start;gap:96px;padding:96px 48px' }, [
      h(Pill), h(PersonalUse, { providerId: 'anthropic', variant: 'link' })
    ]) }).use(createVuetify({ components })).mount('#app');
  `);
  server = await createServer({ root: browserRoot, configFile: false, logLevel: "error",
    cacheDir: path.join(root, "vite-cache"), plugins: [vue()],
    server: { host: "127.0.0.1", port: 0, fs: { allow: [publicRoot, root] } } });
  await server.listen();
  address = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  await server?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

async function open(t, { width, touch }) {
  const context = await browser.newContext({ viewport: { width, height: 700 }, hasTouch: touch });
  t.after(() => context.close());
  const page = await context.newPage();
  page.on("pageerror", (error) => t.diagnostic(`Browser error: ${error.message}`));
  await page.goto(address);
  await page.locator(".aio-setup-pill").waitFor();
  await page.locator(".ai-personal-use__link").waitFor();
  assert.equal(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), touch, "the pointer is the one asked for");
  return page;
}

/**
 * The control's own box, and whether a point just inside the top and bottom of a 48px band centred on it, and one just
 * outside that band, hits the control.
 */
function band(page, selector) {
  return page.evaluate(({ selector, target }) => {
    const control = document.querySelector(selector);
    const box = control.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const middle = box.top + box.height / 2;
    const hits = (y) => document.elementFromPoint(x, y)?.closest("button") === control;
    return {
      height: Math.round(box.height),
      top: hits(middle - target / 2 + 1),
      bottom: hits(middle + target / 2 - 1),
      outside: hits(middle - target / 2 - 2),
      tapAt: { x, y: middle - target / 2 + 1 }
    };
  }, { selector, target: TARGET });
}

for (const [width, pillHeight] of [[800, 36], [375, 32]]) {
  test(`at ${width}px a finger presses the Set up AI pill anywhere in a 48px band, and it keeps its ${pillHeight}px look`, async (t) => {
    const page = await open(t, { width, touch: true });
    const pill = await band(page, ".aio-setup-pill");
    assert.deepEqual({ height: pill.height, top: pill.top, bottom: pill.bottom, outside: pill.outside },
      { height: pillHeight, top: true, bottom: true, outside: false });
    await page.touchscreen.tap(pill.tapAt.x, pill.tapAt.y);
    assert.deepEqual(await page.evaluate(() => window.presses), ["aio-setup-pill"], "a tap at the band's top edge presses the pill");

    const fine = await open(t, { width, touch: false });
    const mouse = await band(fine, ".aio-setup-pill");
    assert.deepEqual({ height: mouse.height, top: mouse.top }, { height: pillHeight, top: false }, "a mouse gets the pill's own box");
  });

  test(`at ${width}px a finger presses "What does this mean?" anywhere in a 48px band, and the link keeps its 24px look`, async (t) => {
    const page = await open(t, { width, touch: true });
    const link = await band(page, ".ai-personal-use__link");
    assert.deepEqual({ height: link.height, top: link.top, bottom: link.bottom, outside: link.outside },
      { height: 24, top: true, bottom: true, outside: false });
    await page.touchscreen.tap(link.tapAt.x, link.tapAt.y);
    assert.deepEqual(await page.evaluate(() => window.presses), ["ai-personal-use__link"], "a tap at the band's top edge presses the link");

    const fine = await open(t, { width, touch: false });
    const mouse = await band(fine, ".ai-personal-use__link");
    assert.deepEqual({ height: mouse.height, top: mouse.top }, { height: 24, top: false }, "a mouse gets the link's own box");
  });
}
