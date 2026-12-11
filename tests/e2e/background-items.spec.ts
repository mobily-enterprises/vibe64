import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { assistantRoutingStatusLabel } from "../../packages/vibe64-runtime/src/shared/assistantRouting.js";
import { DASHBOARD_PATH } from "./support/base-shell-data";
import { assistantStatusServer, json } from "./support/assistant-status-server";
import { suppressAiOnboarding } from "./support/suppressAiOnboarding";
import { touchTarget } from "./support/touch-target";

// The Main chat's background items (public #64): under the working line ("Still working · waiting on N background
// tasks…"), what the turn waits on, each with how long it has run and its own Stop. The server is the status
// fixture's real conversation owner; the turn's backgroundItems are the scenario's, as the engine would report them.
const SHOTS = process.env.BACKGROUND_ITEMS_SHOTS || path.resolve("test-results/background-items");
const WIDTHS = [360, 600, 1024, 1440] as const;
const THEMES = ["light", "dark"] as const;
const REFUSAL = "The AI did not confirm it stopped that command. Try Stop again.";
const LONG_LABEL = `Run the whole browser suite against the staging copy and keep its log ${"x".repeat(200)}`.slice(0, 200);

type Item = { id: string; kind: string; label: string; startedAt: string; status: "running" | "stopping" };
let server: Awaited<ReturnType<typeof assistantStatusServer>>;
let pageErrors: string[];

test.beforeEach(async ({ page }) => {
  server = await assistantStatusServer();
  await suppressAiOnboarding(page);
  pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
});
test.afterEach(async () => {
  await server.close();
  expect(pageErrors).toEqual([]);
  expect(server.state.unexpectedRequests).toEqual([]);
});

const item = (id: string, label: string, { kind = "local_bash", ranFor = 65 } = {}): Item =>
  ({ id, kind, label, startedAt: new Date(Date.now() - ranFor * 1000).toISOString(), status: "running" });

/** The Main turn waits on these items in the background (or on `count` it can't list); `publish` sends it live. */
function waitOn(items: Item[] | null, { count = items?.length || 0, publish = true } = {}) {
  Object.assign(server.state.session.agentSession.turn, { active: true, id: "turn-status", state: "active", phase: "background",
    backgroundTasks: count, backgroundItems: items, backgroundItemsUnknown: items === null });
  if (publish) server.publishTurn();
}

// The line as shown; its words are said again in the composer's polite status for screen readers.
const workingLine = (page: Page, count: number) =>
  page.getByText(`Still working · waiting on ${count} background ${count === 1 ? "task" : "tasks"}…`, { exact: true })
    .and(page.locator(":not([role=status])"));
const region = (page: Page) => page.getByRole("region", { name: "Background tasks" });
const row = (page: Page, label: string) => region(page).locator("li").filter({ hasText: label });
const stop = (page: Page, label: string) => page.getByRole("button", { name: `Stop ${label}`, exact: true });
const expander = (page: Page) => region(page).locator(".vibe64-background-items__expander");
const announced = (page: Page) => page.locator(".vibe64-background-items [role=status]");
const messageBox = (page: Page) => page.getByRole("textbox", { name: "Message AI assistant" });

async function openChat(page: Page, theme: (typeof THEMES)[number] = "light") {
  await page.addInitScript((value) => window.localStorage.setItem("vibe64.appearance", JSON.stringify(value)), theme);
  await page.goto(`${server.url}${DASHBOARD_PATH}/env`);
  await expect(page.getByLabel("Message AI assistant")).toBeVisible();
  await expect(page.locator(`.v-theme--${theme}`).first()).toBeAttached();
}

/** The list never scrolls sideways, and at 360 each Stop is at least a 48 x 48 target, its whole height its own. */
async function expectFits(page: Page, width: number) {
  const overflow = await page.locator(".vibe64-background-items").evaluate((root) =>
    [root, ...root.querySelectorAll(".vibe64-background-items__region, .vibe64-background-items__scroll, li")]
      .filter((element) => element.scrollWidth > element.clientWidth)
      .map((element) => `${element.className}: ${element.scrollWidth} > ${element.clientWidth}`));
  expect(overflow).toEqual([]);
  if (width !== 360) return;
  const stops = region(page).locator(".vibe64-background-item__stop");
  for (const control of await stops.all()) {
    if (!await control.isVisible()) continue;
    const target = await touchTarget(control);
    expect(target.width, "Stop target width").toBeGreaterThanOrEqual(48);
    expect(target.height, "Stop target height").toBeGreaterThanOrEqual(48);
    // A press 23px above or below its centre lands on this Stop, not on a neighbour or the list's edge.
    const hits = await control.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      return [y - 23, y + 23].map((at) => document.elementFromPoint(x, at)?.closest(".vibe64-background-item__stop") === element);
    });
    expect(hits, "Stop target's top and bottom edges").toEqual([true, true]);
  }
}

/** Where the list is narrow (360), each time sits with its own label, nearer it than the next row's label. */
async function expectTimesWithLabels(page: Page) {
  const gaps = await region(page).locator(".vibe64-background-items__list > li").evaluateAll((rows) => rows.map((element, index) => {
    const label = element.querySelector(".vibe64-background-item__label")!.getBoundingClientRect();
    const time = element.querySelector(".vibe64-background-item__time")!.getBoundingClientRect();
    const next = rows[index + 1]?.querySelector(".vibe64-background-item__label")?.getBoundingClientRect();
    return { own: time.top - label.bottom, next: next ? next.top - time.bottom : Infinity };
  }));
  for (const gap of gaps) expect(gap.own, "a time nearer its own label than the next one").toBeLessThan(gap.next);
}

/** A mouse-driven state is pictured with the pointer away and nothing focused. */
async function settlePointer(page: Page) {
  await page.mouse.move(0, 0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

/** Icons, the expander's words and the can't-list sentence share one left edge, the icons centred under the line's dot. */
async function edges(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect() || null;
    // The working line's dot: the one shown (a hidden composer's has no box).
    const dot = [...document.querySelectorAll(".assistant-composer-support__assistant-mark")]
      .map((element) => element.getBoundingClientRect()).find((rect) => rect.width > 0) || null;
    // A shown row's icon (a closed list's have no box).
    const icon = [...document.querySelectorAll(".vibe64-background-items__list > li:not([class*=leave]) .vibe64-background-item__icon")]
      .map((element) => element.getBoundingClientRect()).find((rect) => rect.width > 0) || null;
    const expanderText = box(".vibe64-background-items__expander .v-btn__content");
    const sentence = document.querySelector(".vibe64-background-items__unknown");
    let sentenceLeft = null;
    if (sentence) {
      const range = document.createRange();
      range.selectNodeContents(sentence);
      sentenceLeft = range.getClientRects()[0]?.left ?? null;
    }
    return { dotCentre: dot ? dot.left + dot.width / 2 : null, iconCentre: icon ? icon.left + icon.width / 2 : null,
      iconLeft: icon?.left ?? null, expanderLeft: expanderText?.left ?? null, sentenceLeft };
  });
}
async function expectEdges(page: Page, edge: number) {
  const measured = await edges(page);
  if (measured.dotCentre !== null && measured.iconCentre !== null) {
    expect(Math.abs(measured.iconCentre - measured.dotCentre), "icon centred under the dot").toBeLessThanOrEqual(1);
  }
  for (const key of ["iconLeft", "expanderLeft", "sentenceLeft"] as const) {
    if (measured[key] !== null) expect(Math.abs((measured[key] as number) - edge), key).toBeLessThanOrEqual(1);
  }
}

/** The chat column, from the working line to the message box. */
async function shoot(page: Page, state: string, width: number, theme: string) {
  const clip = await page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect() || null;
    const column = box(".studio-autopilot__conversation");
    const items = box(".vibe64-background-items");
    const composer = box("[data-vibe64-guide=\"chat\"]");
    const line = [...document.querySelectorAll("span, p, div")]
      .find((element) => element.children.length === 0 && /^(?:Still|Assistant is) working/u.test(element.textContent || ""))
      ?.getBoundingClientRect();
    const tops = [line?.top, items?.top, composer?.top].filter((value): value is number => typeof value === "number");
    const bottoms = [items?.bottom, composer?.bottom].filter((value): value is number => typeof value === "number");
    const x = Math.max(0, column?.left ?? 0);
    const top = Math.max(0, Math.min(...tops) - 16);
    return { x, y: top, width: Math.min(innerWidth - x, column?.width ?? innerWidth),
      height: Math.min(innerHeight, Math.max(...bottoms) + 8) - top };
  });
  await page.screenshot({ path: path.join(SHOTS, `${state}-${width}-${theme}.png`), clip, animations: "disabled" });
}

test("lists a background command with its ticking time and Stop, stops it, and the turn finishes normally", async ({ page }) => {
  const label = "npm run build";
  waitOn([item("bg-1", label)], { publish: false });
  await openChat(page);
  await expect(workingLine(page, 1)).toBeVisible();
  await expect(region(page)).toBeVisible();
  // What it is, after its kind, which only screen readers hear.
  await expect(row(page, label).locator(".vibe64-background-item__label")).toHaveText(`Command: ${label}`);
  await expect(row(page, label).locator(".vibe64-background-item__label")).toBeVisible();
  const clock = row(page, label).locator(".vibe64-background-item__time");
  const first = await clock.textContent();
  expect(first).toMatch(/^\d+:\d\d$/u);
  // The one fixed wait: a second and a bit, to see the clock tick.
  await page.waitForTimeout(1_100);
  expect(await clock.textContent()).not.toBe(first);
  await expect(stop(page, label)).toBeVisible();

  const answer = Promise.withResolvers<void>();
  server.state.stopBackgroundItem = async (response) => {
    await answer.promise;
    json(response, { ok: true, stopped: true });
  };
  await stop(page, label).click();
  await expect(row(page, label)).toHaveAttribute("data-state", "pending");
  await expect(page.getByRole("button", { name: `Stopping ${label}`, exact: true })).toBeVisible();
  answer.resolve();
  await expect.poll(() => server.state.backgroundItemStops).toEqual(["bg-1"]);
  await expect(row(page, label)).toHaveAttribute("data-state", "stopping");
  await expect(row(page, label).locator(".vibe64-background-item__stop-word")).toHaveText("Stopping…");
  // Accepted is said as stopping; stopped is said once it has gone.
  await expect(announced(page)).toHaveText(`Stopping ${label}…`);

  // The server's next snapshot no longer has it: the list goes, and its result was said once.
  waitOn([]);
  await expect(region(page)).toHaveCount(0);
  await expect(announced(page)).toHaveText(`Stopped ${label}.`);

  // The turn then finishes as any turn does: never as one stopped before it finished.
  const finished = assistantRoutingStatusLabel({ status: "complete", mode: "senior" });
  expect(finished).toBe("Reply finished.");
  Object.assign(server.state.session.agentSession.turn, { active: false, state: "idle", phase: "",
    backgroundTasks: 0, backgroundItems: [], backgroundItemsUnknown: false });
  server.publishTurn();
  await expect(page.getByText(/^Still working/u)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeVisible();
  await expect(page.getByText(assistantRoutingStatusLabel({ status: "complete", mode: "senior", error: "x" }), { exact: true }))
    .toHaveCount(0);
  expect(server.state.interrupts).toBe(0);
});

test("a turn that still works, as Codex's always does, lists its background commands under its working line", async ({ page }) => {
  // Codex runs background commands while its turn works and never enters a background phase.
  const label = "npm run watch";
  waitOn([item("bg-working", label, { kind: "command" })], { publish: false });
  server.state.session.agentSession.turn.phase = "";
  server.state.stopBackgroundItem = async (response) => json(response, { ok: true, stopped: true });
  await openChat(page);
  await expect(page.getByText(/^Still working/u)).toHaveCount(0);
  await expect(row(page, label)).toBeVisible();
  await stop(page, label).click();
  await expect.poll(() => server.state.backgroundItemStops).toEqual(["bg-working"]);
  // Compaction speaks in the line's place, and the list gives way to it.
  server.state.session.agentSession.turn.phase = "compacting";
  server.publishTurn();
  await expect(page.getByText("Compacting conversation context…", { exact: true }).first()).toBeVisible();
  await expect(region(page)).toHaveCount(0);
});

test("a refused stop says why under its item, and Stop can be pressed again", async ({ page }) => {
  const label = "npx vitest --watch=false";
  waitOn([item("bg-refused", label)], { publish: false });
  server.state.stopBackgroundItem = async (response) =>
    json(response, { ok: false, code: "vibe64_background_item_stop_unconfirmed", error: REFUSAL });
  await openChat(page);
  // Pressed from the keyboard, Stop keeps focus through its pending state and its refusal.
  await stop(page, label).focus();
  await page.keyboard.press("Enter");
  await expect(row(page, label).getByText(REFUSAL, { exact: true })).toBeVisible();
  await expect(row(page, label)).toHaveAttribute("data-state", "running");
  await expect(stop(page, label)).toBeEnabled();
  await expect(stop(page, label)).toBeFocused();
  await expect(stop(page, label)).toHaveAttribute("aria-describedby", /vibe64-background-item-refusal-/u);
  // Said with the item's name.
  await expect(announced(page)).toHaveText(`${label}: ${REFUSAL}`);
  expect(server.state.backgroundItemStops).toEqual(["bg-refused"]);

  // Pressed again (Space), the refusal stays while the retry is on its way, and Stop keeps focus.
  const answer = Promise.withResolvers<void>();
  server.state.stopBackgroundItem = async (response) => {
    await answer.promise;
    json(response, { ok: false, code: "vibe64_background_item_stop_unconfirmed", error: REFUSAL });
  };
  await page.keyboard.press("Space");
  await expect(row(page, label)).toHaveAttribute("data-state", "pending");
  await expect(page.getByRole("button", { name: `Stopping ${label}`, exact: true })).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("button", { name: `Stopping ${label}`, exact: true })).toBeFocused();
  await expect(row(page, label).getByText(REFUSAL, { exact: true })).toBeVisible();
  // A second press while pending sends nothing.
  await page.keyboard.press("Enter");
  answer.resolve();
  await expect(row(page, label)).toHaveAttribute("data-state", "running");
  await expect(stop(page, label)).toBeFocused();
  expect(server.state.backgroundItemStops).toEqual(["bg-refused", "bg-refused"]);
});

test("focus moves to the next Stop as a row leaves, and to the message box as the list goes", async ({ page }) => {
  const items = [item("a", "npm run build"), item("b", "npx vitest run"), item("c", "npm run lint")];
  waitOn(items, { publish: false });
  await openChat(page);
  await stop(page, "npx vitest run").focus();
  await page.keyboard.press("Enter");
  await expect(row(page, "npx vitest run")).toHaveAttribute("data-state", "stopping");
  waitOn([items[0], items[2]]);
  await expect(row(page, "npx vitest run")).toHaveCount(0);
  await expect(stop(page, "npm run lint")).toBeFocused();
  await expect(announced(page)).toHaveText("Stopped npx vitest run.");
  // The last row leaving: the previous row's Stop.
  await page.keyboard.press("Enter");
  await expect(row(page, "npm run lint")).toHaveAttribute("data-state", "stopping");
  waitOn([items[0]]);
  await expect(stop(page, "npm run build")).toBeFocused();
  // The whole list going: the message box.
  await page.keyboard.press("Enter");
  await expect(row(page, "npm run build")).toHaveAttribute("data-state", "stopping");
  waitOn([]);
  await expect(region(page)).toHaveCount(0);
  await expect(messageBox(page)).toBeFocused();
});

test("the expander opens and closes from the keyboard, keeps its place in the tab order, and hands focus on as it goes", async ({ page }) => {
  const four = [item("a", "npm run build"), item("b", "npx vitest run"), item("c", "npm run lint"), item("d", "tail -f server.log")];
  waitOn(four, { publish: false });
  await openChat(page);
  await expect(expander(page)).toHaveText("Show tasks");
  await expect(expander(page)).toHaveAttribute("aria-expanded", "false");
  await expander(page).focus();
  await page.keyboard.press("Space");
  await expect(expander(page)).toHaveAttribute("aria-expanded", "true");
  await expect(expander(page)).toHaveText("Hide tasks");
  await page.keyboard.press("Enter");
  await expect(expander(page)).toHaveAttribute("aria-expanded", "false");
  await expect(stop(page, "npm run build")).toBeHidden();
  await page.keyboard.press("Enter");
  await expect(expander(page)).toBeFocused();
  // Tab goes down the list's Stops in order.
  for (const entry of four) {
    await page.keyboard.press("Tab");
    await expect(stop(page, entry.label)).toBeFocused();
  }
  // The expander going (four to three) while it has focus hands it to the first Stop.
  await expander(page).focus();
  waitOn(four.slice(1));
  await expect(expander(page)).toHaveCount(0);
  await expect(stop(page, "npx vitest run")).toBeFocused();
  // A fourth arriving while three show keeps them all shown.
  waitOn(four);
  await expect(expander(page)).toHaveAttribute("aria-expanded", "true");
  for (const entry of four) await expect(stop(page, entry.label)).toBeVisible();
});

test("items the AI gave no label, or one name, are told apart by their place in what is said", async ({ page }) => {
  waitOn([item("a", ""), item("b", "", { kind: "local_agent" }), item("c", "")], { publish: false });
  await openChat(page);
  await expect(stop(page, "background command 1 of 2")).toBeVisible();
  await expect(stop(page, "background command 2 of 2")).toBeVisible();
  await expect(stop(page, "background helper")).toBeVisible();
  await expect(region(page).locator(".vibe64-background-item__label").first()).toHaveText("Command: background command");
});

test("a cut label's tooltip opens from the keyboard and the label is not described by it twice", async ({ page }) => {
  waitOn([item("long", LONG_LABEL)], { publish: false });
  await openChat(page);
  await stop(page, LONG_LABEL).focus();
  await page.keyboard.press("Shift+Tab");
  const label = region(page).locator(".vibe64-background-item__label");
  await expect(label).toBeFocused();
  await expect(page.getByRole("tooltip").filter({ hasText: LONG_LABEL })).toBeVisible();
  await expect(label).not.toHaveAttribute("aria-describedby", /.+/u);
  expect(await label.evaluate((element) => getComputedStyle(element).outlineStyle)).toBe("solid");
  await page.keyboard.press("Tab");
  await expect(stop(page, LONG_LABEL)).toBeFocused();
});

test("an item that ends fades where it stands, and the list closes up once it has gone, never sliding", async ({ page }) => {
  // The suite runs with reduced motion (playwright.config.mjs); this one sees the motion people see.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  waitOn([item("a", "npm run build"), item("b", "npm run lint")], { publish: false });
  await openChat(page);
  // Every frame, where the row below is in the list (which sits on the message box, so the list's own top moves, not
  // the last row), until the leaving one has gone.
  await page.evaluate(() => {
    const leaving = document.querySelector(".vibe64-background-items__list > li[data-item-id='a']")!;
    const below = document.querySelector(".vibe64-background-items__list > li[data-item-id='b']")!;
    const tops: number[] = [];
    let faded = false;
    // It fades: it takes the leave transition, an opacity one that takes time, while still in the list.
    new MutationObserver(() => {
      const style = getComputedStyle(leaving);
      faded ||= leaving.classList.contains("vibe64-background-item-fade-leave-active") &&
        style.transitionProperty.includes("opacity") && parseFloat(style.transitionDuration) > 0;
    }).observe(leaving, { attributes: true, attributeFilter: ["class"] });
    (window as unknown as { motion: Promise<{ tops: number[]; faded: boolean }> }).motion = new Promise((resolve) => {
      const frame = () => {
        tops.push(Math.round(below.getBoundingClientRect().top - below.parentElement!.getBoundingClientRect().top));
        if (leaving.isConnected || tops.length < 3) requestAnimationFrame(frame);
        else resolve({ tops, faded });
      };
      requestAnimationFrame(frame);
    });
  });
  waitOn([item("b", "npm run lint")]);
  const watching = page.evaluate(() => (window as unknown as { motion: Promise<{ tops: number[]; faded: boolean }> }).motion);
  const { tops, faded } = await watching;
  expect(faded, "the leaving row fades").toBe(true);
  // Two places only: where it was while the other faded, and where it closed up to.
  expect([...new Set(tops)]).toHaveLength(2);
  expect(tops[tops.length - 1]).toBeLessThan(tops[0]);
  expect(await row(page, "npm run lint").evaluate((element) => getComputedStyle(element).transitionProperty)).not.toContain("transform");
});

test("under reduced motion rows come and go at once", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  waitOn([item("a", "npm run build"), item("b", "npm run lint")], { publish: false });
  await openChat(page);
  const durations = await region(page).locator("li").first().evaluate((element) => {
    element.classList.add("vibe64-background-item-fade-leave-active");
    const { transitionDuration } = getComputedStyle(element);
    element.classList.remove("vibe64-background-item-fade-leave-active");
    return transitionDuration;
  });
  expect(durations.split(",").every((value) => parseFloat(value) === 0)).toBe(true);
  waitOn([item("b", "npm run lint")]);
  // Gone in the same frame it is dropped: no row is ever caught leaving.
  await expect(row(page, "npm run build")).toHaveCount(0);
  await expect(region(page).locator("[class*=leave-active]")).toHaveCount(0);
});

for (const theme of THEMES) {
  for (const width of WIDTHS) {
    test.describe(`at ${width}px in ${theme}`, () => {
      test.use({ viewport: { width, height: 900 } });

      test(`every state of the background list fits and is pictured, ${width}px ${theme}`, async ({ page }) => {
        mkdirSync(SHOTS, { recursive: true });
        waitOn([item("one", "npm run build")], { publish: false });
        await openChat(page, theme);
        await expect(region(page)).toBeVisible();
        await expectFits(page, width);

        const edge = (await edges(page)).iconLeft as number;
        await expectEdges(page, edge);
        await shoot(page, "one-item", width, theme);

        // Keyboard focus on Stop: its 2px focus ring.
        await stop(page, "npm run build").focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await expect(stop(page, "npm run build")).toBeFocused();
        expect(await stop(page, "npm run build").evaluate((element) => {
          const style = getComputedStyle(element);
          return [element.matches(":focus-visible"), style.outlineStyle, style.outlineWidth];
        })).toEqual([true, "solid", "2px"]);
        await shoot(page, "stop-focus", width, theme);
        await settlePointer(page);

        waitOn([item("long", LONG_LABEL, { kind: "local_agent", ranFor: 3725 })]);
        await expect(stop(page, LONG_LABEL)).toBeVisible();
        await expectFits(page, width);
        await shoot(page, "long-label", width, theme);

        // Times and Stops line up down the list, whatever each time's width.
        waitOn([item("m1", "npm run build", { ranFor: 3724 }), item("m2", "npx vitest run", { ranFor: 7 }),
          item("m3", "Review the data access", { kind: "local_agent", ranFor: 41 })]);
        await expect(region(page).locator("li")).toHaveCount(3);
        await expect(region(page).locator(".vibe64-background-item__time").first()).toHaveText(/^1:02:0\d$/u);
        const columns = await region(page).locator("li").evaluateAll((rows) => rows.map((element) => ({
          time: element.querySelector(".vibe64-background-item__time")!.getBoundingClientRect(),
          stop: element.querySelector(".vibe64-background-item__stop")!.getBoundingClientRect()
        })).map(({ time, stop }) => ({ timeLeft: Math.round(time.left), timeRight: Math.round(time.right), stopLeft: Math.round(stop.left) })));
        expect(new Set(columns.map((column) => column.stopLeft)).size, "Stops in one column").toBe(1);
        // Ends aligned beside the labels; starts aligned under them where the list is narrow.
        expect(new Set(columns.map((column) => column.timeRight)).size === 1 ||
          new Set(columns.map((column) => column.timeLeft)).size === 1, "times in one column").toBe(true);
        if (width === 360) await expectTimesWithLabels(page);
        await expectFits(page, width);
        await expectEdges(page, edge);
        await shoot(page, "mixed-times", width, theme);

        // More than three collapse when the list first appears.
        waitOn([]);
        await expect(region(page)).toHaveCount(0);
        const four = [item("a", "npm run build"), item("b", "npx vitest run", { ranFor: 12 }),
          item("c", "Review the data access", { kind: "local_agent", ranFor: 400 }), item("d", "tail -f server.log", { ranFor: 3 })];
        waitOn(four);
        await expect(expander(page)).toHaveText("Show tasks");
        await expect(expander(page)).toHaveAttribute("aria-expanded", "false");
        await expect(stop(page, "npm run build")).toBeHidden();
        await expectFits(page, width);
        await expectEdges(page, edge);
        await shoot(page, "four-collapsed", width, theme);
        await expander(page).click();
        await expect(expander(page)).toHaveAttribute("aria-expanded", "true");
        for (const entry of four) await expect(stop(page, entry.label)).toBeVisible();
        await settlePointer(page);
        if (width === 360) await expectTimesWithLabels(page);
        await expectFits(page, width);
        await expectEdges(page, edge);
        await shoot(page, "four-expanded", width, theme);

        const answer = Promise.withResolvers<void>();
        server.state.stopBackgroundItem = async (response) => {
          await answer.promise;
          json(response, { ok: true, stopped: true });
        };
        waitOn([item("pending", "npm run test:full")]);
        await stop(page, "npm run test:full").click();
        await expect(row(page, "npm run test:full")).toHaveAttribute("data-state", "pending");
        // Pending reads as unavailable: no state layer at all, even hovered and focused.
        const pendingStop = region(page).locator(".vibe64-background-item__stop");
        await pendingStop.hover();
        expect(await pendingStop.evaluate((element) => [".v-btn__overlay", ".v-btn__underlay"]
          .map((selector) => element.querySelector(selector)).filter(Boolean)
          .map((layer) => getComputedStyle(layer!).display))).toEqual(["none", "none"]);
        await settlePointer(page);
        await expectFits(page, width);
        await shoot(page, "stop-pending", width, theme);
        answer.resolve();
        await expect(row(page, "npm run test:full")).toHaveAttribute("data-state", "stopping");
        await expectFits(page, width);
        await shoot(page, "stopping", width, theme);

        server.state.stopBackgroundItem = async (response) =>
          json(response, { ok: false, code: "vibe64_background_item_stop_unconfirmed", error: REFUSAL });
        waitOn([item("refused", "npm run dev")]);
        await stop(page, "npm run dev").click();
        await expect(row(page, "npm run dev").getByText(REFUSAL, { exact: true })).toBeVisible();
        // Focused by the mouse press, not the keyboard: no state layer once the pointer has gone.
        await page.mouse.move(0, 0);
        await expect(stop(page, "npm run dev")).toBeFocused();
        await expect.poll(() => stop(page, "npm run dev").evaluate((element) =>
          getComputedStyle(element.querySelector(".v-btn__overlay")!).opacity)).toBe("0");
        await settlePointer(page);
        await expectFits(page, width);
        await shoot(page, "stop-refused", width, theme);

        waitOn(null, { count: 2 });
        await expect(region(page).getByText("This AI doesn't say what it's running.", { exact: true })).toBeVisible();
        await expect(region(page).getByRole("button")).toHaveCount(0);
        await expectFits(page, width);
        await expectEdges(page, edge);
        await shoot(page, "cant-list", width, theme);

        // A turn that still works (Codex's always does) lists its items under its own working words.
        waitOn([item("working", "npm run watch", { kind: "command" })], { publish: false });
        server.state.session.agentSession.turn.phase = "";
        server.publishTurn();
        await expect(stop(page, "npm run watch")).toBeVisible();
        await expect(page.getByText(/^Still working/u)).toHaveCount(0);
        await expectFits(page, width);
        await expectEdges(page, edge);
        await shoot(page, "while-working", width, theme);
      });
    });
  }
}
