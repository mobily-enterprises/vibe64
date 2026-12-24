import { expect, test } from "@playwright/test";
import { BASE_URL, DEVELOPMENT_PATH, directChatSessionId } from "./support/base-shell-data";
import { mockDirectChatSession } from "./support/base-shell-mocks";
import { fulfillJson, routeApiEndpoint } from "./support/base-shell/http";
import { readySessionReads } from "./support/integration-shell-mocks";

// An open session left alone keeps its Colleague avatar and pulses animating, but only on the compositor: the main
// thread does no style recalculation, layout or other work for them frame after frame, so an idle Studio costs the
// laptop next to nothing.
const IDLE_MS = 5_000;
const MAX_IDLE_RECALC_STYLE_COUNT = 15;
const MAX_IDLE_LAYOUT_COUNT = 5;
const MAX_IDLE_TASK_SECONDS = 0.25;

type Metrics = Record<string, number>;
type Window = typeof window & { __idle?: { recording: boolean, mutations: Record<string, number>, timers: Record<string, number> } };

/**
 * Records what the page does while it should be idle, so a failure names it: each DOM change by its kind and target,
 * and each timer or animation frame callback that ran, by the code it ran.
 */
function recordIdleWork() {
  const page = window as Window;
  const seen = page.__idle = { recording: false, mutations: {}, timers: {} };
  const named = (node: Node | null) => {
    const element = node?.nodeType === 1 ? node as Element : node?.parentElement;
    if (!element) return "?";
    const classes = String(element.getAttribute("class") || "").split(/\s+/u).filter(Boolean).slice(0, 2).join(".");
    return `${element.tagName.toLowerCase()}${classes ? `.${classes}` : ""}`;
  };
  const count = (into: Record<string, number>, key: string) => {
    if (seen.recording) into[key] = (into[key] || 0) + 1;
  };
  new MutationObserver(list => {
    for (const change of list) count(seen.mutations, `${change.type}${change.attributeName ? `:${change.attributeName}` : ""} ${named(change.target)}`);
  }).observe(document, { subtree: true, attributes: true, childList: true, characterData: true });
  for (const api of ["setTimeout", "setInterval", "requestAnimationFrame"] as const) {
    const original = page[api] as (...args: unknown[]) => number;
    (page as unknown as Record<string, unknown>)[api] = function (callback: unknown, ...rest: unknown[]) {
      if (typeof callback !== "function") return original.call(this, callback, ...rest);
      const key = `${api}(${api === "requestAnimationFrame" ? "" : rest[0] ?? 0}) ${String(callback).replace(/\s+/gu, " ").slice(0, 80)}`;
      return original.call(this, function (this: unknown, ...args: unknown[]) {
        count(seen.timers, key);
        return (callback as (...a: unknown[]) => unknown).apply(this, args);
      }, ...rest);
    };
  }
}

const owner = "idle-test-owner";
const session = `/vibe64/sessions/${directChatSessionId}`;
// The reads an open session's page makes beyond mockDirectChatSession's (readySessionReads, shared with the other session
// specs), each answered as a ready session with nothing running. Unanswered, they reached the test server, which served
// another project and answered 404, so the "idle" page retried and showed error snackbars while it was measured
// (7 Dec 2026: 18 such requests in a run that had 18 style recalculations, and in a green one that had 12).
const SESSION_READS = [
  ...readySessionReads(owner),
  [`${session}/work-plan`, { ok: true, sessionId: directChatSessionId, available: false, current: null, history: [] }]
] as const;

/** The page's recorded idle work and its running animations, each with its target and the properties it animates. */
function idleWork() {
  const seen = (window as Window).__idle!;
  seen.recording = false;
  const top = (counts: Record<string, number>) => Object.entries(counts).sort((one, other) => other[1] - one[1]).slice(0, 15);
  return {
    mutations: top(seen.mutations),
    timers: top(seen.timers),
    animations: document.getAnimations().filter(animation => animation.playState === "running").map(animation => {
      const effect = animation.effect as KeyframeEffect | null;
      const target = effect?.target as Element | null;
      const properties = [...new Set((effect?.getKeyframes() || []).flatMap(frame => Object.keys(frame))
        .filter(key => !["offset", "computedOffset", "easing", "composite"].includes(key)))];
      const name = (animation as CSSAnimation).animationName || (animation as CSSTransition).transitionProperty || animation.constructor.name;
      return `${name} on ${target?.tagName.toLowerCase()}.${String(target?.getAttribute("class") || "").split(/\s+/u).slice(0, 2).join(".")} [${properties}]`;
    })
  };
}

test.describe("an idle session keeps the main thread quiet", () => {
  test.use({ viewport: { width: 1280, height: 900 }, contextOptions: { reducedMotion: "no-preference" } });

  test("the avatar animates without restyling, relaying out or busying the main thread", async ({ page }) => {
    await page.addInitScript(recordIdleWork);
    await mockDirectChatSession(page);
    for (const [endpoint, payload] of SESSION_READS) await routeApiEndpoint(page, endpoint, (route) => fulfillJson(route, payload));
    // An idle page is a healthy one: a request that failed means retries and error notices, never idleness.
    const failed: string[] = [];
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith("/api/") && response.status() >= 400) failed.push(`${response.request().method()} ${url.pathname} ${response.status()}`);
    });
    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${directChatSessionId}`);
    await expect(page.locator(".merc-avatar:visible").first()).toBeVisible();
    await expect(page.locator(".studio-autopilot__composer-actions:visible").first()).toBeVisible();
    // jskit-test: fixed-wait - the page has no event for "done settling": its late requests, fonts and first entrance transitions end on their own, and the idle measurement must start after them
    await page.waitForTimeout(3_000);

    expect(failed, "the session page's requests all succeed before it is measured as idle").toEqual([]);

    const running = await page.evaluate(() => document.getAnimations()
      .filter(animation => animation.playState === "running").length);
    expect(running, "the avatar and pulses keep animating").toBeGreaterThan(0);

    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Performance.enable");
      const read = async (): Promise<Metrics> => Object.fromEntries(
        (await cdp.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value]));
      await page.evaluate(() => { (window as Window).__idle!.recording = true; });
      const before = await read();
      // jskit-test: fixed-wait - the measurement is what the page does while nothing happens, so only time passing shows it
      await page.waitForTimeout(IDLE_MS);
      const after = await read();
      const work = await page.evaluate(idleWork);
      const delta = (name: string) => (after[name] ?? 0) - (before[name] ?? 0);
      const idle = {
        idleMs: IDLE_MS,
        runningAnimations: running,
        recalcStyleCount: delta("RecalcStyleCount"),
        recalcStyleSeconds: delta("RecalcStyleDuration"),
        layoutCount: delta("LayoutCount"),
        layoutSeconds: delta("LayoutDuration"),
        taskSeconds: delta("TaskDuration"),
        scriptSeconds: delta("ScriptDuration")
      };
      console.log(`IDLE_METRICS ${JSON.stringify(idle)}`);
      // What the page did meanwhile, named in each failure: its DOM changes, timers and animations.
      const what = `\n${JSON.stringify(work, null, 2)}`;
      console.log(`IDLE_WORK ${JSON.stringify(work)}`);

      expect.soft(failed, `requests failed while idle${what}`).toEqual([]);
      expect.soft(idle.recalcStyleCount, `style recalculations while idle${what}`).toBeLessThanOrEqual(MAX_IDLE_RECALC_STYLE_COUNT);
      expect.soft(idle.layoutCount, `layouts while idle${what}`).toBeLessThanOrEqual(MAX_IDLE_LAYOUT_COUNT);
      expect.soft(idle.taskSeconds, `main-thread task seconds while idle${what}`).toBeLessThanOrEqual(MAX_IDLE_TASK_SECONDS);
    } finally {
      await cdp.detach();
    }
  });
});
