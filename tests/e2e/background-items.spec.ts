import { expect, test as base, type Locator, type Page, type TestInfo } from "@playwright/test";
import { icons } from "../../src/theme/icons.js";
import { DASHBOARD_PATH } from "./support/base-shell-data";
import { assistantStatusServer, json } from "./support/assistant-status-server";
import { suppressAiOnboarding } from "./support/suppressAiOnboarding";
import { touchTarget } from "./support/touch-target";

// The Main chat's background tasks (public #64): the working line keeps its one line ("Still working · waiting on N
// background tasks…"), and a running-figure icon with their count, right of the host's tests icon (on the plan line, or
// among the message box's icons), opens a sheet over the chat just above the message box that lists them, each with
// how long it has run and its own Stop; the icon's place is kept, unseen, while the turn works. The server is the status fixture's real conversation owner; the turn's
// backgroundItems are the scenario's, as the engine would report them.
const WIDTHS = [360, 600, 1024, 1440] as const;
const THEMES = ["light", "dark"] as const;
const REFUSAL = "The AI did not confirm it stopped that command. Try Stop again.";
const LONG_LABEL = `Run the whole browser suite against the staging copy and keep its log ${"x".repeat(200)}`.slice(0, 200);

type Item = { id: string; kind: string; label: string; startedAt: string; status: "running" | "stopping" };
type StatusServer = Awaited<ReturnType<typeof assistantStatusServer>>;
// The current test's conversation owner: the worker's shared one, or a fresh test's own.
let server: StatusServer;

/**
 * Loading the app is most of a test's cost, so behaviour tests share one loaded chat per worker (`chat`), each starting
 * from a reset turn and scenario rather than a reload; a test whose scenario must be in place before the page loads (its
 * appearance, its history) gets its own page and server (`fresh`). Either way no page error and no unexpected request.
 */
const test = base.extend<{ chat: Page; fresh: Page }, { shared: { page: Page; server: StatusServer; errors: string[] } }>({
  shared: [async ({ browser }, use) => {
    const own = await assistantStatusServer();
    const context = await browser.newContext({ reducedMotion: "reduce" });
    const page = await context.newPage();
    await suppressAiOnboarding(page);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await use({ page, server: own, errors });
    await context.close();
    await own.close();
  }, { scope: "worker" }],
  chat: async ({ shared }, use) => {
    server = shared.server;
    shared.errors.length = 0;
    await resetChat(shared.page);
    await use(shared.page);
    expect(shared.errors).toEqual([]);
    expect(server.state.unexpectedRequests).toEqual([]);
  },
  fresh: async ({ page }, use) => {
    server = await assistantStatusServer();
    await suppressAiOnboarding(page);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await use(page);
    await server.close();
    expect(errors).toEqual([]);
    expect(server.state.unexpectedRequests).toEqual([]);
  }
});

const item = (id: string, label: string, { kind = "local_bash", ranFor = 65 } = {}): Item =>
  ({ id, kind, label, startedAt: new Date(Date.now() - ranFor * 1000).toISOString(), status: "running" });
const many = (count: number) => Array.from({ length: count }, (_, index) =>
  item(`n${index + 1}`, `npm run task-${index + 1}`, { ranFor: 5 + index * 37 }));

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
// The icon as shown; while the turn works with no background task its place is kept by an unseen, inert one.
const icon = (page: Page) => page.locator("[data-testid=vibe64-background-tasks-icon]:not(.vibe64-background-tasks-button--reserved)");
const keptPlace = (page: Page) => page.locator(".vibe64-background-tasks-button--reserved");
const badge = (page: Page) => icon(page).locator(".v-badge__badge");
const panel = (page: Page) => page.getByTestId("vibe64-background-tasks-panel");
const heading = (page: Page) => panel(page).getByRole("heading", { level: 2 });
const closeButton = (page: Page) => page.getByRole("button", { name: "Close background tasks", exact: true });
const row = (page: Page, label: string) => panel(page).locator("li").filter({ hasText: label });
const rows = (page: Page) => panel(page).locator(".vibe64-background-tasks-panel__list > li");
const stop = (page: Page, label: string) => page.getByRole("button", { name: `Stop ${label}`, exact: true });
/** The message box's Stop, shown while the assistant's turn runs. */
const composerStop = (page: Page) => page.getByRole("button", { name: "Stop", exact: true });
const announced = (page: Page) => page.locator(".vibe64-background-tasks [role=status]");
const messageBox = (page: Page) => page.getByRole("textbox", { name: "Message AI assistant" });
const addToMessage = (page: Page) => page.getByRole("button", { name: "Add to message", exact: true });
const line = (page: Page, text: string) => page.getByText(text, { exact: true }).and(page.locator(":not([role=status])"));
/** What has focus, by its accessible name (or tag), so a failure says where focus went instead. */
const focusedName = (page: Page) => page.evaluate(() => {
  const element = document.activeElement;
  return element?.getAttribute("aria-label") || element?.textContent?.trim().slice(0, 60) || element?.tagName || "";
});

/** True once this page shows the current server's chat (the worker's shared page after its first test). */
const loaded = (page: Page) => page.url().startsWith(server.url);

/**
 * The shared chat back to where a test starts: no turn running (so no icon, kept place or panel), no plan, the
 * scenario's stop answers and records cleared, reduced motion, the default window, the pointer away and nothing focused.
 */
async function resetChat(page: Page) {
  Object.assign(server.state, { stopBackgroundItem: null, backgroundItemStops: [], interrupts: 0, unexpectedRequests: [] });
  Object.assign(server.state.session.agentSession.turn, { active: false, state: "idle", phase: "",
    backgroundTasks: 0, backgroundItems: [], backgroundItemsUnknown: false });
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 720 });
  if (!loaded(page)) return;
  server.publishTurn();
  server.sessionChanged("work-plan-changed");
  await page.mouse.move(0, 0);
  await expect(page.locator(".vibe64-background-tasks-button")).toHaveCount(0);
  await expect(page.getByTestId("vibe64-next-step")).toHaveCount(0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

/** The chat with the scenario's turn (and plan, where one is routed): loaded once, then sent the scenario live. */
async function openChat(page: Page, theme: (typeof THEMES)[number] = "light") {
  if (loaded(page)) {
    server.publishTurn();
    server.sessionChanged("work-plan-changed");
    await expect(page.getByLabel("Message AI assistant")).toBeVisible();
    return;
  }
  await page.addInitScript((value) => window.localStorage.setItem("vibe64.appearance", JSON.stringify(value)), theme);
  await page.goto(`${server.url}${DASHBOARD_PATH}/env`);
  // A phone or tablet (980px or narrower) opens a Dashboard page's address on the project side, the chat behind Show
  // chat (2054ea2c5: Dashboard deep links open their page at every width).
  if ((page.viewportSize()?.width ?? 0) <= 980) await page.getByRole("button", { name: "Show chat", exact: true }).click();
  await expect(page.getByLabel("Message AI assistant")).toBeVisible();
  await expect(page.locator(`.v-theme--${theme}`).first()).toBeAttached();
}

/** The icon, pressed: its panel opens, headed with the count, and focus goes to its heading. */
async function openPanel(page: Page) {
  await icon(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(icon(page)).toHaveAttribute("aria-expanded", "true");
  await expect(heading(page)).toBeFocused();
}

/** A focused control's keyboard focus ring: a solid outline at least 2px wide in the primary colour. */
const focusRing = (control: Locator) => control.evaluate((element) => {
  const style = getComputedStyle(element);
  const probe = document.createElement("div");
  probe.style.color = "rgb(var(--v-theme-primary))";
  document.body.append(probe);
  const primary = getComputedStyle(probe).color;
  probe.remove();
  return { style: style.outlineStyle, wide: parseFloat(style.outlineWidth) >= 2, primary: style.outlineColor === primary };
});

/** A mouse-driven state is pictured with the pointer away and nothing focused. */
async function settlePointer(page: Page) {
  await page.mouse.move(0, 0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

async function expectTarget(control: Locator, name: string) {
  const target = await touchTarget(control);
  expect(target.width, `${name} target width`).toBeGreaterThanOrEqual(48);
  expect(target.height, `${name} target height`).toBeGreaterThanOrEqual(48);
}

/**
 * Nothing scrolls sideways (the page, the panel, its list or a row); the icon, and the panel's Close, are 48 x 48
 * targets at every width, the panel lies wholly in the window and nothing covers its heading or Close; at 360 each Stop is a
 * 48 x 48 target whose whole height is its own.
 */
async function expectFits(page: Page, width: number) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "page scrolls sideways").toBe(true);
  // The working line's words are all shown: every line of them inside its row, which clips what overflows.
  const line = await page.evaluate(() => {
    const status = [...document.querySelectorAll(".assistant-composer-support__assistant-status")]
      .find((element) => element.getClientRects().length > 0);
    if (!status) return null;
    const row = status.closest(".assistant-composer-support")!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(status);
    const rects = [...range.getClientRects()].filter((rect) => rect.width > 0);
    return { text: status.textContent?.trim(),
      clipped: rects.filter((rect) => rect.top < row.top - 0.5 || rect.bottom > row.bottom + 0.5 || rect.right > row.right + 0.5).length };
  });
  if (line) expect(line, "the working line shown whole").toEqual({ text: line.text, clipped: 0 });
  if (await icon(page).count()) {
    await expectTarget(icon(page), "icon");
    // Material 3's large badge, 16dp, at the icon's top-end corner: most of the running figure shows beside it.
    const marked = await icon(page).evaluate((element) => {
      const badge = element.querySelector(".v-badge__badge");
      if (!badge || badge.getClientRects().length === 0) return null;
      const mark = badge.getBoundingClientRect();
      const glyph = element.querySelector(".v-icon")!.getBoundingClientRect();
      const across = Math.max(0, Math.min(mark.right, glyph.right) - Math.max(mark.left, glyph.left));
      const down = Math.max(0, Math.min(mark.bottom, glyph.bottom) - Math.max(mark.top, glyph.top));
      return { height: Math.round(mark.height), covered: (across * down) / (glyph.width * glyph.height) };
    });
    if (marked) {
      expect(marked.height, "a 16dp badge").toBe(16);
      expect(marked.covered, "the badge covers little of the figure").toBeLessThanOrEqual(0.3);
    }
  }
  if (!await panel(page).count()) return;
  const overflow = await panel(page).evaluate((root) =>
    [root, ...root.querySelectorAll(".vibe64-background-tasks-panel__scroll, .vibe64-background-tasks-panel__list, li")]
      .filter((element) => element.scrollWidth > element.clientWidth)
      .map((element) => `${element.className}: ${element.scrollWidth} > ${element.clientWidth}`));
  expect(overflow).toEqual([]);
  const placed = await panel(page).evaluate((root) => {
    const box = root.getBoundingClientRect();
    const title = root.querySelector("h2")!.getBoundingClientRect();
    const hit = document.elementFromPoint(title.left + 4, title.top + title.height / 2);
    const close = root.querySelector("[aria-label='Close background tasks']")!;
    const closeBox = close.getBoundingClientRect();
    const closeHit = document.elementFromPoint(closeBox.left + closeBox.width / 2, closeBox.top + closeBox.height / 2);
    return { inside: box.top >= 0 && box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
      headingOnTop: root.contains(hit), closeOnTop: close.contains(closeHit) };
  });
  expect(placed, "panel in the window, its heading and Close uncovered")
    .toEqual({ inside: true, headingOnTop: true, closeOnTop: true });
  await expectTarget(closeButton(page), "Close");
  // A divider shows only at an edge the list has scrolled past, never one with nothing beyond it (settled within a
  // frame of a row coming or going).
  await expect.poll(() => panel(page).evaluate((root) => {
    const scroller = root.querySelector(".vibe64-background-tasks-panel__scroll");
    if (!scroller) return { above: true, below: true };
    return {
      above: scroller.classList.contains("vibe64-background-tasks-panel__scroll--above") === scroller.scrollTop > 0,
      below: scroller.classList.contains("vibe64-background-tasks-panel__scroll--below") ===
        scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1
    };
  }), { message: "dividers only where the list runs on" }).toEqual({ above: true, below: true });
  const look = await panel(page).evaluate((root) => {
    // A token's value as the page resolves it, from a probe styled with it.
    const resolve = (property: string, value: string) => {
      const probe = document.createElement("div");
      probe.style.setProperty(property, value);
      root.append(probe);
      const resolved = getComputedStyle(probe).getPropertyValue(property);
      probe.remove();
      return resolved;
    };
    const style = getComputedStyle(root);
    const box = root.getBoundingClientRect();
    const composer = document.querySelector("[data-vibe64-guide=\"chat\"]")!;
    const outer = composer.getBoundingClientRect();
    const pad = getComputedStyle(composer);
    const close = root.querySelector("[aria-label='Close background tasks']")!.getBoundingClientRect();
    const stops = [...root.querySelectorAll(".vibe64-background-item__stop")].map((element) => {
      const button = element.getBoundingClientRect();
      const word = element.querySelector(".vibe64-background-item__stop-word")!.getBoundingClientRect();
      const ring = parseFloat(getComputedStyle(element).outlineOffset) || 2;
      return { right: button.right, clearStart: word.left - button.left + ring, clearEnd: button.right - word.right + ring,
        offCentre: Math.abs((word.left + word.right) / 2 - (button.left + button.right) / 2) };
    });
    const leading = [...root.querySelectorAll(".vibe64-background-item__icon")].map((element) => element.getBoundingClientRect().width);
    const scroller = root.querySelector(".vibe64-background-tasks-panel__scroll");
    // Each row without a refusal: 16dp from its icon to its label, its icon centred on the row (one line or two), and
    // its time's type size (label-small trailing, body-medium as supporting text under the label).
    const parts = [...root.querySelectorAll(".vibe64-background-tasks-panel__list > li")]
      .filter((li) => !li.querySelector(".vibe64-background-item__refusal")).map((li) => {
        const row = li.getBoundingClientRect();
        const glyph = li.querySelector(".vibe64-background-item__icon")!.getBoundingClientRect();
        const label = li.querySelector(".vibe64-background-item__label")!.getBoundingClientRect();
        const time = li.querySelector(".vibe64-background-item__time")!;
        return { gap: Math.round(label.left - glyph.right), height: Math.round(row.height),
          offCentre: Math.abs((glyph.top + glyph.bottom) / 2 - (row.top + row.bottom) / 2),
          under: time.getBoundingClientRect().top >= label.bottom - 0.5, timeSize: getComputedStyle(time).fontSize };
      });
    return {
      surface: style.backgroundColor === resolve("background-color", "rgb(var(--v-theme-surface-container))"),
      elevation: style.boxShadow === resolve("box-shadow", "var(--v64-elevation-2)"),
      inset: [Math.abs(box.left - (outer.left + parseFloat(pad.paddingLeft))), Math.abs(box.right - (outer.right - parseFloat(pad.paddingRight)))],
      ends: stops.map((stop) => Math.abs(stop.right - close.right)),
      clear: stops.flatMap((stop) => [stop.clearStart, stop.clearEnd]),
      stops: stops.map((stop) => stop.offCentre),
      leading,
      // The list's lower divider stays off the sheet's rounded foot, and the sheet clips what is in it.
      foot: scroller ? Math.round(box.bottom - scroller.getBoundingClientRect().bottom) : null,
      parts,
      // A refused row's own item above its refusal: a whole row (48dp, or 72dp two-line), never shrunk by it.
      refused: [...root.querySelectorAll(".vibe64-background-tasks-panel__list > li")]
        .filter((li) => li.querySelector(".vibe64-background-item__refusal")).map((li) => ({
          above: Math.round(li.querySelector(".vibe64-background-item__refusal")!.getBoundingClientRect().top - li.getBoundingClientRect().top),
          row: Math.round(parseFloat(getComputedStyle(li).minBlockSize))
        })),
      // Close an unselected icon button (on-surface-variant); labels body-large; the refusal's icon 16dp, with
      // body-small's line, and the can't-list info icon 20dp, with body-medium's.
      closeGlyph: getComputedStyle(root.querySelector("[aria-label='Close background tasks']")!).color ===
        resolve("color", "rgb(var(--v-theme-on-surface-variant))"),
      labels: [...root.querySelectorAll(".vibe64-background-item__label")].map((element) => getComputedStyle(element).fontSize),
      inline: [...root.querySelectorAll(".vibe64-background-item__refusal .v-icon, .vibe64-background-tasks-panel__unknown .v-icon")]
        .map((element) => Math.round(element.getBoundingClientRect().width)),
      inlineWanted: [...root.querySelectorAll(".vibe64-background-item__refusal .v-icon, .vibe64-background-tasks-panel__unknown .v-icon")]
        .map((element) => element.closest(".vibe64-background-item__refusal") ? 16 : 20),
      clips: style.overflow === "hidden"
    };
  });
  // The M3 sheet: surface container at elevation 2, its edges where the message box's are.
  expect([look.surface, look.elevation], "surface container, elevation 2").toEqual([true, true]);
  for (const gap of look.inset) expect(gap, "inset as the composer's").toBeLessThanOrEqual(1);
  // Each Stop ends where Close does, its words at least 8dp clear of its focus ring; rows 48dp, icons 24dp.
  for (const end of look.ends) expect(end, "Stop's end at Close's").toBeLessThanOrEqual(1);
  for (const clear of look.clear) expect(clear, "Stop's words clear of its focus ring").toBeGreaterThanOrEqual(8);
  for (const stop of look.stops) expect(stop, "Stop's word centred in it").toBeLessThanOrEqual(1);
  expect(look.clips, "the sheet clips to its shape").toBe(true);
  expect(look.closeGlyph, "Close in on-surface-variant").toBe(true);
  for (const refused of look.refused) expect(refused.above, "a refused row's item a whole row high").toBeGreaterThanOrEqual(refused.row);
  for (const size of look.labels) expect(size, "a body-large label").toBe("16px");
  expect(look.inline, "inline icons on their text's line").toEqual(look.inlineWanted);
  for (const part of look.parts) {
    expect(part.gap, "16dp from a row's icon to its label").toBeGreaterThanOrEqual(16);
    expect(part.offCentre, "a row's icon centred on it").toBeLessThanOrEqual(1);
    expect(part.timeSize, part.under ? "the time under its label in body-medium" : "a trailing time in label-small")
      .toBe(part.under ? "14px" : "11px");
  }
  if (look.foot !== null) expect(look.foot, "the list's foot 8dp above the sheet's").toBeGreaterThanOrEqual(8);
  // A one-line row 48dp; a two-line one (the time under its label) 72dp, as M3's two-line list item.
  for (const part of look.parts) expect(part.height, part.under ? "a 72dp two-line row" : "a 48dp row").toBe(part.under ? 72 : 48);
  for (const size of look.leading) expect(Math.round(size), "a 24dp leading icon").toBe(24);
  if (width !== 360) return;
  for (const control of await panel(page).locator(".vibe64-background-item__stop").all()) {
    if (!await control.isVisible()) continue;
    // A row scrolled out of the panel's view is not pressed where it stands.
    const inView = await control.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const view = element.closest(".vibe64-background-tasks-panel__scroll")!.getBoundingClientRect();
      const centre = box.top + box.height / 2;
      return centre - 24 >= view.top && centre + 24 <= view.bottom;
    });
    if (!inView) continue;
    await expectTarget(control, "Stop");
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
  const gaps = await rows(page).evaluateAll((list) => list.map((element, index) => {
    const label = element.querySelector(".vibe64-background-item__label")!.getBoundingClientRect();
    const time = element.querySelector(".vibe64-background-item__time")!.getBoundingClientRect();
    const next = list[index + 1]?.querySelector(".vibe64-background-item__label")?.getBoundingClientRect();
    return { own: time.top - label.bottom, next: next ? next.top - time.bottom : Infinity };
  }));
  for (const gap of gaps) expect(gap.own, "a time nearer its own label than the next one").toBeLessThan(gap.next);
}

/** Where the transcript and the message box are: the icon and the panel must never move them. */
async function layout(page: Page) {
  return page.evaluate(() => {
    const box = (element: Element | null | undefined) => {
      const rect = element?.getBoundingClientRect();
      return rect ? [rect.left, rect.top, rect.width, rect.height].map((value) => Math.round(value * 2) / 2) : null;
    };
    const commentary = [...document.querySelectorAll(".vibe64-conversation-log *")]
      .find((element) => element.children.length === 0 && element.textContent === "I am working on the project.");
    return {
      transcript: box(document.querySelector(".vibe64-conversation-log")),
      lastMessage: box(commentary),
      composer: box(document.querySelector("[data-vibe64-guide=\"chat\"]")),
      messageBox: box(document.querySelector("textarea[aria-label=\"Message AI assistant\"]")),
      // The icons after the background tasks icon's place.
      addToMessage: box(document.querySelector("button[aria-label=\"Add to message\"]"))
    };
  });
}

/** The chat column, from the panel (or the working line) to the message box. */
async function shoot(page: Page, info: TestInfo, state: string, width: number, theme: string) {
  const clip = await page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect() || null;
    const column = box(".studio-autopilot__conversation");
    const tasks = box("[data-testid=\"vibe64-background-tasks-panel\"]");
    const composer = box("[data-vibe64-guide=\"chat\"]");
    const line = [...document.querySelectorAll("span, p, div")]
      .find((element) => element.children.length === 0 && /^(?:Still|Assistant is) working/u.test(element.textContent || ""))
      ?.getBoundingClientRect();
    const tops = [line?.top, tasks?.top, composer?.top].filter((value): value is number => typeof value === "number");
    const bottoms = [tasks?.bottom, composer?.bottom].filter((value): value is number => typeof value === "number");
    const x = Math.max(0, column?.left ?? 0);
    const top = Math.max(0, Math.min(...tops) - 16);
    return { x, y: top, width: Math.min(innerWidth - x, column?.width ?? innerWidth),
      height: Math.min(innerHeight, Math.max(...bottoms) + 8) - top };
  });
  await page.screenshot({ path: info.outputPath(`${state}-${width}-${theme}.png`), clip, animations: "disabled" });
}

/** A plan whose work-plan read the page makes: building while the turn runs once `shown()`, else none. */
async function routePlan(page: Page, shown: () => boolean) {
  await page.route(/\/work-plan(?:\?.*)?$/u, (route) => {
    if (!shown()) return route.fulfill({ json: { ok: true, sessionId: server.state.session.sessionId, available: false, current: null, history: [] } });
    const text = "Status: active\n# Threads report\n\n- [~] Item 1\n- [ ] Item 2\n";
    const step = { step: "implementation", items: 2, built: 1, tested: 0, working: [], ready: [], blocked: [], waiting: [],
      planState: { schemaVersion: 2, on: true, phase: "building", at: new Date().toISOString() } };
    const current = { title: "Threads report", status: "active", revision: "a".repeat(64), progressRevision: "b".repeat(64), step,
      updatedAt: new Date().toISOString(), updatedHow: "updated", changedSince: { files: 0, more: false } };
    return route.fulfill({ json: { ok: true, sessionId: server.state.session.sessionId, available: true, status: "active",
      title: current.title, revision: current.revision, built: 1, checked: 0, total: 2, archiveId: "", current, history: [], text,
      progressRevision: current.progressRevision, progressAvailable: false, progressText: "", offset: 0,
      nextOffset: Array.from(text).length, totalCharacters: Array.from(text).length, hasMore: false } });
  });
}

/**
 * Public Vibe64 provides no session checks; an embedding host puts its tests icon right before the background
 * tasks icon. For the pictures, a stand-in drawn as that icon is while idle (the row's icon button, in on-surface-variant,
 * with the host's glyph) goes there.
 */
async function addTestsIconStandIn(page: Page) {
  await page.evaluate((glyph) => {
    const ours = document.querySelector("[data-testid=vibe64-background-tasks-icon]:not(.vibe64-background-tasks-button--reserved)")!;
    const stand = document.querySelector("button[aria-label='Add to message']")!.cloneNode(true) as HTMLElement;
    for (const name of ["aria-haspopup", "aria-expanded", "aria-controls", "id", "title"]) stand.removeAttribute(name);
    stand.setAttribute("aria-label", "Tests (host stand-in)");
    stand.dataset.testid = "host-tests-stand-in";
    stand.querySelector("svg path")?.setAttribute("d", glyph);
    // Idle, the host's tests icon is a text icon button with an on-surface-variant glyph.
    stand.classList.remove("text-primary");
    stand.classList.add("text-on-surface-variant");
    ours.before(stand);
  }, icons.desktopWindows);
}
const removeTestsIconStandIn = (page: Page) =>
  page.evaluate(() => document.querySelectorAll("[data-testid=host-tests-stand-in]").forEach((element) => element.remove()));

/** Earlier turns, so the transcript scrolls and its newest message sits at its foot. */
function longConversation(count: number) {
  const at = new Date().toISOString();
  server.state.conversationLog = Array.from({ length: count }, (_, index) => ({
    turnId: index === count - 1 ? "turn-status" : `turn-${index}`,
    user: { role: "user", text: `Question ${index + 1}`, at },
    commentary: [{ role: "commentary", text: `Answer ${index + 1}`, at }]
  }));
}

test("lists a background command with its ticking time and Stop, stops it, and the turn finishes normally", async ({ fresh: page }) => {
  const label = "npm run build";
  waitOn([item("bg-1", label)], { publish: false });
  await openChat(page);
  // Its own page, so the page clock can be moved without leaving the shared chat's clock ahead: from here the page's
  // new timers (the announcer's clearing among them) run on the page clock, which still ticks in real time.
  await page.clock.install();
  await expect(workingLine(page, 1)).toBeVisible();
  // The icon says how many run; the panel stays closed until it is pressed.
  await expect(icon(page)).toHaveAccessibleName("Background tasks, 1 running");
  await expect(icon(page)).toHaveAttribute("aria-expanded", "false");
  await expect(panel(page)).toHaveCount(0);
  await openPanel(page);
  await expect(heading(page)).toHaveText("Background tasks · 1");
  await expect(panel(page)).toHaveAccessibleName("Background tasks · 1");
  // What it is, after its kind, which only screen readers hear.
  await expect(row(page, label).locator(".vibe64-background-item__label")).toHaveText(`Command: ${label}`);
  await expect(row(page, label).locator(".vibe64-background-item__label")).toBeVisible();
  const clock = row(page, label).locator(".vibe64-background-item__time");
  const first = await clock.textContent();
  expect(first).toMatch(/^\d+:\d\d$/u);
  // The clock ticks: its text moves on from the first reading within its next second.
  await expect(clock).not.toHaveText(first ?? "");
  await expect(stop(page, label)).toBeVisible();

  const answer = Promise.withResolvers<void>();
  server.state.stopBackgroundItem = async (response) => {
    await answer.promise;
    json(response, { ok: true, stopped: true });
  };
  await stop(page, label).click();
  await expect(row(page, label)).toHaveAttribute("data-state", "pending");
  // JSKIT's v-pending: unavailable, still focusable.
  await expect(page.getByRole("button", { name: `Stopping ${label}`, exact: true })).toHaveAttribute("aria-disabled", "true");
  answer.resolve();
  await expect.poll(() => server.state.backgroundItemStops).toEqual(["bg-1"]);
  await expect(row(page, label)).toHaveAttribute("data-state", "stopping");
  await expect(row(page, label).locator(".vibe64-background-item__stop-word")).toHaveText("Stopping…");
  // Accepted is said (not every screen reader speaks the focused Stop's new name), and Stopped once it has gone.
  await expect(announced(page)).toHaveText(`Stopping ${label}.`);

  // The server's next snapshot no longer has it (its count lagging at 1): the panel and the icon go, the working line
  // stops counting in the same update, and the panel closing itself is said.
  waitOn([], { count: 1 });
  await expect(panel(page)).toHaveCount(0);
  await expect(icon(page)).toHaveCount(0);
  await expect(line(page, "Still working · waiting on background tasks…")).toBeVisible();
  await expect(announced(page)).toHaveText(`Stopped ${label}. All background tasks finished.`);
  // Emptied a few seconds later, so no old result waits there: the page clock moves past that delay (5 s).
  await page.clock.runFor(5_000);
  await expect(announced(page)).toHaveText("");

  // The turn then finishes as any turn does, never as one stopped: the message box's Stop gives way to Send, and no
  // line says the turn stopped.
  await expect(composerStop(page)).toBeVisible();
  Object.assign(server.state.session.agentSession.turn, { active: false, state: "idle", phase: "",
    backgroundTasks: 0, backgroundItems: [], backgroundItemsUnknown: false });
  server.publishTurn();
  await expect(page.getByText(/^Still working/u)).toHaveCount(0);
  await expect(composerStop(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeVisible();
  for (const stopped of ["Stopped.", "Stopped before it finished."]) await expect(page.getByText(stopped, { exact: true })).toHaveCount(0);
  // The turn over, the icon's kept place goes too.
  await expect(keptPlace(page)).toHaveCount(0);
  expect(server.state.interrupts).toBe(0);
});

test("tasks that finish on their own are said, several in one sentence", async ({ chat: page }) => {
  const four = [item("a", "npm run build"), item("b", "npm run lint"), item("c", "npm test"), item("d", "npm run dev")];
  waitOn(four, { publish: false });
  await openChat(page);
  await expect(icon(page)).toHaveAccessibleName("Background tasks, 4 running");
  waitOn(four.slice(1));
  await expect(announced(page)).toHaveText("npm run build finished.");
  waitOn(four.slice(3));
  await expect(announced(page)).toHaveText("npm run lint and npm test finished.");
  waitOn([]);
  await expect(announced(page)).toHaveText("All background tasks finished.");
});

test("the icon comes and goes in its kept place, and the panel opens and closes, moving nothing in the chat", async ({ chat: page }) => {
  // The turn works with no background task yet: the line says so, and the icon's place is kept, unseen.
  waitOn([], { publish: false });
  await openChat(page);
  // Its list empty and no count: the turn works, waiting on nothing.
  await expect(line(page, "Assistant is working...")).toBeVisible();
  await expect(icon(page)).toHaveCount(0);
  await expect(keptPlace(page)).toHaveCount(1);
  await expect(keptPlace(page)).toBeHidden();
  await expect(keptPlace(page)).toHaveAttribute("aria-hidden", "true");
  const before = await layout(page);
  expect(before.transcript && before.lastMessage && before.composer && before.messageBox && before.addToMessage).toBeTruthy();

  waitOn([item("a", "npm run build")]);
  await expect(icon(page)).toBeVisible();
  // Among the message box's icons where no plan line shows: on their row, before Add to message, which never slides.
  const iconBox = (await icon(page).boundingBox())!;
  const addBox = (await addToMessage(page).boundingBox())!;
  expect(Math.abs((iconBox.y + iconBox.height / 2) - (addBox.y + addBox.height / 2)), "on the icons' row").toBeLessThanOrEqual(1);
  expect(iconBox.x + iconBox.width, "before Add to message").toBeLessThanOrEqual(addBox.x + 0.5);
  await expect(workingLine(page, 1)).toBeVisible();
  expect(await layout(page), "the icon appearing").toEqual(before);

  await openPanel(page);
  // It lies over the chat, its foot just above the working line and the message box.
  const panelBox = (await panel(page).boundingBox())!;
  expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(before.composer![1] + 0.5);
  const { lastMessage: _moved, ...opened } = await layout(page);
  const { lastMessage: _was, ...fixed } = before;
  expect(opened, "the panel opening").toEqual(fixed);
  await icon(page).click();
  await expect(panel(page)).toHaveCount(0);
  expect(await layout(page), "the panel closing").toEqual(before);

  waitOn([]);
  await expect(icon(page)).toHaveCount(0);
  await expect(keptPlace(page)).toHaveCount(1);
  expect(await layout(page), "the icon going").toEqual(before);
});

test("while the panel is open the transcript's end is padded by it, and a press in the transcript closes it", async ({ fresh: page }) => {
  longConversation(14);
  waitOn(many(6), { publish: false });
  await openChat(page);
  const newest = page.getByText("Answer 14", { exact: true });
  await expect(newest).toBeVisible();
  const body = page.locator(".vibe64-conversation-log .assistant-transcript__body");
  await openPanel(page);
  // The newest message scrolls up out from under the panel, and anything focused in the transcript keeps clear of it.
  await expect.poll(async () => {
    const answer = (await newest.boundingBox())!;
    const sheet = (await panel(page).boundingBox())!;
    return answer.y + answer.height <= sheet.y + 1;
  }, { message: "the newest message above the panel" }).toBe(true);
  expect(parseFloat(await body.evaluate((element) => element.style.scrollPaddingBottom))).toBeGreaterThan(0);
  // A press on the message box leaves it open.
  await messageBox(page).click();
  await expect(panel(page)).toBeVisible();
  // A press in the transcript closes it, and gives the transcript its own padding back.
  await page.getByText("Answer 13", { exact: true }).click();
  await expect(panel(page)).toHaveCount(0);
  expect(await body.evaluate((element) => element.style.scrollPaddingBottom)).toBe("");
  // A press that takes no focus (a touch scroll, the scrollbar) with focus in the panel: focus goes to the icon.
  await openPanel(page);
  await closeButton(page).focus();
  await page.locator(".assistant-transcript").first().dispatchEvent("pointerdown", { pointerType: "touch" });
  await expect(panel(page)).toHaveCount(0);
  await expect(icon(page)).toBeFocused();
});

test("the icon toggles its panel, and is filled on the primary colour while it is open", async ({ chat: page }) => {
  const three = [item("a", "npm run build"), item("b", "npx vitest run"), item("c", "npm run lint")];
  // The turn's own count, when it runs more than it lists: the badge never takes more than three characters.
  waitOn(three, { count: 120, publish: false });
  await openChat(page);
  await expect(icon(page)).toHaveAccessibleName("Background tasks, 120 running");
  await expect(badge(page)).toHaveText("99+");
  await expect(badge(page)).toBeVisible();
  await expect(icon(page)).toHaveAttribute("aria-expanded", "false");
  // Closed, it is an unselected toggle: on-surface-variant.
  await expect(icon(page)).toHaveClass(/text-on-surface-variant/u);
  // Its own live region off, so on the plan line (a polite status) its name and showing never re-read that line.
  await expect(icon(page)).toHaveAttribute("aria-live", "off");
  // aria-controls names an element that is always in the page.
  const controlled = (await icon(page).getAttribute("aria-controls"))!;
  await expect(page.locator(`[id="${controlled}"]`)).toHaveCount(1);

  // From the keyboard: Enter opens it, its heading takes focus.
  await icon(page).focus();
  await page.keyboard.press("Enter");
  await expect(panel(page)).toBeVisible();
  await expect(heading(page)).toBeFocused();
  await expect(heading(page)).toHaveText("Background tasks · 120");
  await expect(icon(page)).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(`[id="${controlled}"]`).locator("[data-testid=vibe64-background-tasks-panel]")).toHaveCount(1);
  // Open: a selected toggle, filled on the primary colour, as the host's tests icon is while its row shows.
  await expect(icon(page)).toHaveClass(/v-btn--variant-flat/u);
  await expect(icon(page)).toHaveClass(/bg-primary/u);
  await expect(icon(page)).not.toHaveClass(/v-btn--variant-text/u);
  // Tab goes to Close, then down the Stops in order; Close shows the project's focus ring, not Vuetify's faint overlay.
  await page.keyboard.press("Tab");
  await expect(closeButton(page)).toBeFocused();
  expect(await focusRing(closeButton(page)), "Close's focus ring").toEqual({ style: "solid", wide: true, primary: true });
  for (const entry of three) {
    await page.keyboard.press("Tab");
    await expect(stop(page, entry.label)).toBeFocused();
  }
  // The icon pressed again closes it, and keeps focus.
  await icon(page).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(icon(page)).toHaveAttribute("aria-expanded", "false");
  await expect(icon(page)).not.toHaveClass(/bg-primary/u);
  await expect(icon(page)).toHaveClass(/text-on-surface-variant/u);
  await expect(icon(page)).toBeFocused();
  // Escape on the icon closes its open panel, and focus stays on it.
  await page.keyboard.press("Space");
  await expect(heading(page)).toBeFocused();
  await icon(page).focus();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await expect(icon(page)).toBeFocused();
  expect(await focusRing(icon(page)), "the icon's focus ring").toEqual({ style: "solid", wide: true, primary: true });
});

test("Close and Escape close the panel and give focus back to the icon", async ({ chat: page }) => {
  waitOn([item("a", "npm run build"), item("b", "npm run lint")], { publish: false });
  await openChat(page);
  const iconName = "Background tasks, 2 running";
  // Escape, from its heading.
  await openPanel(page);
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await expect(icon(page)).toHaveAttribute("aria-expanded", "false");
  await expect.poll(() => focusedName(page), "focus after Escape from the heading").toBe(iconName);
  // Escape, from a row's Stop.
  await openPanel(page);
  await stop(page, "npm run lint").focus();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => focusedName(page), "focus after Escape from a Stop").toBe(iconName);
  // Close, pressed from the keyboard and by the mouse.
  await openPanel(page);
  await page.keyboard.press("Tab");
  await expect(closeButton(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => focusedName(page), "focus after Close (keyboard)").toBe(iconName);
  await openPanel(page);
  await closeButton(page).click();
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => focusedName(page), "focus after Close (mouse)").toBe(iconName);
});

test("focus follows the icon: to the message box as it goes, and to its new place as it moves to the plan line", async ({ chat: page }) => {
  let planShown = false;
  await routePlan(page, () => planShown);
  waitOn([item("a", "npm run build")], { publish: false });
  await openChat(page);
  // Focused while its task ends on its own: the icon goes, and focus goes to the message box.
  await icon(page).focus();
  waitOn([]);
  await expect(icon(page)).toHaveCount(0);
  await expect.poll(() => focusedName(page)).toBe("Message AI assistant");
  // Focused in the message box's row as a plan line comes: focus goes with it to the plan line.
  waitOn([item("b", "npm run lint")]);
  await icon(page).focus();
  planShown = true;
  server.sessionChanged("work-plan-changed");
  const card = page.getByTestId("vibe64-next-step");
  await expect(card.getByTestId("vibe64-background-tasks-icon")).toBeVisible();
  await expect(card.getByTestId("vibe64-background-tasks-icon")).toBeFocused();
});

test("ten rows show in whole 48dp rows, then the panel scrolls in place, its height fixed and its scrolled edges ruled", async ({ chat: page }) => {
  // A window tall enough for ten rows under half the conversation's height.
  await page.setViewportSize({ width: 1280, height: 1400 });
  waitOn(many(10), { publish: false });
  await openChat(page);
  await openPanel(page);
  await expect(rows(page)).toHaveCount(10);
  const scroller = panel(page).locator(".vibe64-background-tasks-panel__scroll");
  const measure = () => scroller.evaluate((element) => {
    const style = getComputedStyle(element);
    const sheet = element.closest("[data-testid=vibe64-background-tasks-panel]")!;
    const conversation = element.closest(".assistant-conversation")!;
    return {
      scrolls: element.scrollHeight > element.clientHeight + 1,
      panel: Math.round(sheet.getBoundingClientRect().height),
      // The list's own view, in whole rows.
      view: element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
      underHalf: sheet.getBoundingClientRect().height <= conversation.clientHeight / 2,
      above: element.classList.contains("vibe64-background-tasks-panel__scroll--above"),
      below: element.classList.contains("vibe64-background-tasks-panel__scroll--below"),
      // Rows whose whole height is in view.
      whole: [...element.querySelectorAll("li")].filter((li) => {
        const box = li.getBoundingClientRect();
        const view = element.getBoundingClientRect();
        return box.top >= view.top - 0.5 && box.bottom <= view.bottom + 0.5;
      }).length
    };
  });
  const ten = await measure();
  expect(ten).toEqual({ scrolls: false, panel: ten.panel, view: 480, underHalf: true, above: false, below: false, whole: 10 });

  waitOn(many(11));
  await expect(rows(page)).toHaveCount(11);
  await expect.poll(measure).toEqual({ scrolls: true, panel: ten.panel, view: 480, underHalf: true, above: false, below: true, whole: 10 });
  await expect(heading(page)).toHaveText("Background tasks · 11");
  // The outline-variant divider shows at an edge the list has scrolled past.
  expect(await scroller.evaluate((element) => getComputedStyle(element).borderBottomColor))
    .not.toBe(await scroller.evaluate((element) => getComputedStyle(element).borderTopColor));

  waitOn(many(25));
  await expect(rows(page)).toHaveCount(25);
  expect((await measure()).panel, "a longer list keeps the panel's height").toBe(ten.panel);
  // The last row's Stop, reached from the keyboard, is scrolled into the panel's own view; the page does not scroll.
  const pageScroll = await page.evaluate(() => window.scrollY);
  await stop(page, "npm run task-25").focus();
  await expect(stop(page, "npm run task-25")).toBeInViewport();
  await expect.poll(async () => [(await measure()).above, (await measure()).below]).toEqual([true, false]);
  expect(await page.evaluate(() => window.scrollY)).toBe(pageScroll);
});

test("where the window is short, the panel shows fewer whole rows, still scrolling, under the floating controls", async ({ chat: page }) => {
  await page.setViewportSize({ width: 1280, height: 1400 });
  waitOn(many(14), { publish: false });
  await openChat(page);
  await openPanel(page);
  // A focused row stays in the list's view as the panel re-measures.
  await stop(page, "npm run task-10").focus();
  await page.setViewportSize({ width: 360, height: 640 });
  await expect(rows(page)).toHaveCount(14);
  const fit = () => panel(page).evaluate((element) => {
    const scroller = element.querySelector(".vibe64-background-tasks-panel__scroll")!;
    const style = getComputedStyle(scroller);
    const view = scroller.getBoundingClientRect();
    const avatar = element.closest(".assistant-conversation")!.querySelector(":scope > .assistant-conversation__avatar");
    const avatarBottom = avatar && avatar.getClientRects().length ? avatar.getBoundingClientRect().bottom : null;
    const focused = document.activeElement!.getBoundingClientRect();
    return {
      scrolls: scroller.scrollHeight > scroller.clientHeight + 1,
      rows: (scroller.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) /
        parseFloat(getComputedStyle(scroller.querySelector("li")!).minBlockSize),
      belowControls: avatarBottom === null || element.getBoundingClientRect().top >= avatarBottom,
      focusedInView: focused.top >= view.top - 0.5 && focused.bottom <= view.bottom + 0.5
    };
  });
  await expect.poll(async () => (await fit()).focusedInView, { message: "the focused row in view" }).toBe(true);
  const measured = await fit();
  expect(measured.scrolls).toBe(true);
  expect(Number.isInteger(measured.rows), "whole rows").toBe(true);
  expect(measured.rows).toBeGreaterThanOrEqual(1);
  expect(measured.rows).toBeLessThan(10);
  expect(measured.belowControls, "the panel's top under the floating controls").toBe(true);
  await expectFits(page, 360);
  // Its Close is pressed where it shows.
  await closeButton(page).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(icon(page)).toBeFocused();
});

test("a turn that still works, as Codex's always does, shows its background tasks' icon and panel", async ({ chat: page }) => {
  // Codex runs background commands while its turn works and never enters a background phase.
  const label = "npm run watch";
  waitOn([item("bg-working", label, { kind: "command" })], { publish: false });
  server.state.session.agentSession.turn.phase = "";
  server.state.stopBackgroundItem = async (response) => json(response, { ok: true, stopped: true });
  await openChat(page);
  await expect(page.getByText(/^Still working/u)).toHaveCount(0);
  await expect(icon(page)).toHaveAccessibleName("Background tasks, 1 running");
  await openPanel(page);
  await expect(row(page, label)).toBeVisible();
  await stop(page, label).click();
  await expect.poll(() => server.state.backgroundItemStops).toEqual(["bg-working"]);
  // Compaction speaks in the line's place, and the icon and its panel give way to it.
  server.state.session.agentSession.turn.phase = "compacting";
  server.publishTurn();
  await expect(page.getByText("Compacting conversation context…", { exact: true }).first()).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  await expect(icon(page)).toHaveCount(0);
});

test("an AI that can't list what it runs: an info line in the panel, with its count where it gives one", async ({ chat: page }) => {
  waitOn(null, { count: 2, publish: false });
  await openChat(page);
  await expect(workingLine(page, 2)).toBeVisible();
  await expect(icon(page)).toHaveAccessibleName("Background tasks, 2 running");
  await expect(badge(page)).toHaveText("2");
  await openPanel(page);
  await expect(heading(page)).toHaveText("Background tasks · 2");
  const sentence = panel(page).locator(".vibe64-background-tasks-panel__unknown");
  await expect(sentence).toHaveText("This AI doesn't list its background tasks.");
  await expect(sentence).toHaveClass(/text-body-medium/u);
  await expect(sentence.locator(".v-icon")).toBeVisible();
  // Close is its only button: nothing to stop.
  await expect(panel(page).getByRole("button")).toHaveCount(1);
  // No count from the engine: none shown.
  waitOn(null, { count: 0 });
  await expect(heading(page)).toHaveText("Background tasks");
  await expect(icon(page)).toHaveAccessibleName("Background tasks");
  await expect(badge(page)).toBeHidden();
});

test("a refused stop says why under its item, on the error container, and Stop can be pressed again", async ({ chat: page }) => {
  const label = "npx vitest --watch=false";
  waitOn([item("bg-refused", label)], { publish: false });
  server.state.stopBackgroundItem = async (response) =>
    json(response, { ok: false, code: "vibe64_background_item_stop_unconfirmed", error: REFUSAL });
  await openChat(page);
  await openPanel(page);
  // A field marked invalid elsewhere on the page, outside any form: the stop settling never sends focus there.
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend",
    '<input aria-invalid="true" aria-label="Marked elsewhere" data-testid="marked-elsewhere" style="position:fixed;top:0;left:0">'));
  // Pressed from the keyboard, Stop keeps focus through its pending state and its refusal.
  await stop(page, label).focus();
  await page.keyboard.press("Enter");
  const refusal = row(page, label).locator(".vibe64-background-item__refusal");
  await expect(refusal).toHaveText(REFUSAL);
  // Past v-pending's settling (a task queued as the pending state ended).
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  await expect(stop(page, label)).toBeFocused();
  await page.getByTestId("marked-elsewhere").evaluate((element) => element.remove());
  // A compact row on the error container, with its error icon, both on-error-container.
  expect(await refusal.evaluate((element) => {
    const probe = document.createElement("div");
    probe.style.background = "rgb(var(--v-theme-error-container))";
    probe.style.color = "rgb(var(--v-theme-on-error-container))";
    element.append(probe);
    const expected = getComputedStyle(probe);
    const style = getComputedStyle(element);
    const glyph = getComputedStyle(element.querySelector(".v-icon")!);
    const result = [style.backgroundColor === expected.backgroundColor, style.color === expected.color, glyph.color === expected.color];
    probe.remove();
    return result;
  })).toEqual([true, true, true]);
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
  await expect(refusal).toBeVisible();
  // A second press while pending sends nothing.
  await page.keyboard.press("Enter");
  answer.resolve();
  await expect(row(page, label)).toHaveAttribute("data-state", "running");
  await expect(stop(page, label)).toBeFocused();
  expect(server.state.backgroundItemStops).toEqual(["bg-refused", "bg-refused"]);
});

test("Stop on one of two leaves the other listed; focus moves to the next Stop, and to the message box as the last ends", async ({ chat: page }) => {
  const items = [item("a", "npm run build"), item("b", "npx vitest run"), item("c", "npm run lint")];
  server.state.stopBackgroundItem = async (response) => json(response, { ok: true, stopped: true });
  waitOn(items.slice(0, 2), { publish: false });
  await openChat(page);
  await openPanel(page);
  // One of two stopped: the other stays listed, with its own Stop, and the count follows.
  await stop(page, "npx vitest run").focus();
  await page.keyboard.press("Enter");
  await expect(row(page, "npx vitest run")).toHaveAttribute("data-state", "stopping");
  waitOn([items[0]]);
  await expect(row(page, "npx vitest run")).toHaveCount(0);
  await expect(rows(page)).toHaveCount(1);
  await expect(row(page, "npm run build")).toHaveAttribute("data-state", "running");
  await expect(stop(page, "npm run build")).toBeEnabled();
  await expect(heading(page)).toHaveText("Background tasks · 1");
  await expect(icon(page)).toHaveAccessibleName("Background tasks, 1 running");
  await expect(announced(page)).toHaveText("Stopped npx vitest run.");
  // The last row leaving had the previous row's Stop to go to.
  await expect(stop(page, "npm run build")).toBeFocused();
  expect(server.state.backgroundItemStops).toEqual(["b"]);

  // A row leaving with focus on its Stop hands it to the next row's.
  waitOn(items);
  await expect(rows(page)).toHaveCount(3);
  await stop(page, "npx vitest run").focus();
  await page.keyboard.press("Enter");
  await expect(row(page, "npx vitest run")).toHaveAttribute("data-state", "stopping");
  waitOn([items[0], items[2]]);
  await expect(row(page, "npx vitest run")).toHaveCount(0);
  await expect(stop(page, "npm run lint")).toBeFocused();

  // The last task ending closes the panel and takes the icon with it: focus goes to the message box.
  await page.keyboard.press("Enter");
  await expect(row(page, "npm run lint")).toHaveAttribute("data-state", "stopping");
  waitOn([items[0]]);
  await expect(stop(page, "npm run build")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(row(page, "npm run build")).toHaveAttribute("data-state", "stopping");
  waitOn([]);
  await expect(panel(page)).toHaveCount(0);
  await expect(icon(page)).toHaveCount(0);
  await expect(messageBox(page)).toBeFocused();
  await expect(announced(page)).toHaveText("Stopped npm run build. All background tasks finished.");
  // The next tasks' icon starts closed.
  waitOn([item("d", "tail -f server.log")]);
  await expect(icon(page)).toHaveAttribute("aria-expanded", "false");
  await expect(panel(page)).toHaveCount(0);
});

test("on a plan line, the icon sits among the plan's actions, and its panel still opens over the chat", async ({ chat: page }) => {
  // A plan building while the turn runs: the plan line above the message box, with its Stop.
  await routePlan(page, () => true);
  waitOn([item("a", "npm run build"), item("b", "npm run lint")], { publish: false });
  await openChat(page);
  const card = page.getByTestId("vibe64-next-step");
  await expect(card).toBeVisible();
  await expect(card.getByTestId("vibe64-background-tasks-icon")).toHaveAccessibleName("Background tasks, 2 running");
  // One icon only: none among the message box's icons too.
  await expect(icon(page)).toHaveCount(1);
  await openPanel(page);
  await expect(rows(page)).toHaveCount(2);
  const panelBox = (await panel(page).boundingBox())!;
  const cardBox = (await card.boundingBox())!;
  expect(panelBox.y + panelBox.height, "over the chat, above the plan line").toBeLessThanOrEqual(cardBox.y + 0.5);
  await card.getByTestId("vibe64-background-tasks-icon").click();
  await expect(panel(page)).toHaveCount(0);
  await expect(card.getByTestId("vibe64-background-tasks-icon")).toBeFocused();
});

test("items the AI gave no label, or one name, are background tasks told apart by their place in what is said", async ({ chat: page }) => {
  waitOn([item("a", ""), item("b", "", { kind: "local_agent" }), item("c", "")], { publish: false });
  await openChat(page);
  await openPanel(page);
  await expect(stop(page, "background task 1 of 3")).toBeVisible();
  await expect(stop(page, "background task 2 of 3")).toBeVisible();
  await expect(stop(page, "background task 3 of 3")).toBeVisible();
  await expect(panel(page).locator(".vibe64-background-item__label").first()).toHaveText("Command: background task");
  await expect(panel(page).locator(".vibe64-background-item__label").nth(1)).toHaveText("Helper: background task");
});

test("a cut label's tooltip opens from the keyboard, Escape closes only the tooltip, and the label is not described by it twice", async ({ chat: page }) => {
  waitOn([item("long", LONG_LABEL)], { publish: false });
  await openChat(page);
  await openPanel(page);
  await stop(page, LONG_LABEL).focus();
  await page.keyboard.press("Shift+Tab");
  const label = panel(page).locator(".vibe64-background-item__label");
  await expect(label).toBeFocused();
  const tooltip = page.getByRole("tooltip").filter({ hasText: LONG_LABEL });
  await expect(tooltip).toBeVisible();
  await expect(label).not.toHaveAttribute("aria-describedby", /.+/u);
  expect(await label.evaluate((element) => getComputedStyle(element).outlineStyle)).toBe("solid");
  // Hoverable (WCAG 1.4.13): the pointer can move onto the tooltip to read it, which takes the pointer there.
  expect(await tooltip.evaluate((element) => {
    // The tooltip's own box: Vuetify's overlay content, which is the element or inside it.
    const content = element.matches(".v-overlay__content") ? element : element.querySelector(".v-overlay__content")!;
    const box = content.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return content.contains(hit) || `${hit?.tagName}.${hit?.className}`;
  }), "the tooltip takes the pointer").toBe(true);
  // Escape with the tooltip open closes the tooltip, and the panel stays open with the label focused.
  await page.keyboard.press("Escape");
  await expect(tooltip).toBeHidden();
  await expect(panel(page)).toBeVisible();
  await expect(label).toBeFocused();
  // Escape again closes the panel.
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  // A tooltip the pointer opened, focus elsewhere in the panel: Escape closes the tooltip only (1.4.13), leaving the
  // panel open and focus where it was; the next Escape closes the panel.
  await openPanel(page);
  await label.hover();
  await expect(tooltip).toBeVisible();
  await expect(heading(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(tooltip).toBeHidden();
  await expect(panel(page)).toBeVisible();
  await expect(heading(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toHaveCount(0);
  // Focused while cut, then shown whole (the AI renames the task): it keeps focus, and its tooltip closes.
  await openPanel(page);
  await stop(page, LONG_LABEL).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(label).toBeFocused();
  await expect(tooltip).toBeVisible();
  waitOn([item("long", "npm run lint")]);
  await expect(label).toHaveText(/npm run lint/u);
  await expect(label).toBeFocused();
  await expect(tooltip).toBeHidden();
});

test("an item that ends fades where it stands, and the list closes up once it has gone, never sliding", async ({ chat: page }) => {
  // The suite runs with reduced motion (playwright.config.mjs); this one sees the motion people see.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  waitOn([item("a", "npm run build"), item("b", "npm run lint")], { publish: false });
  await openChat(page);
  await openPanel(page);
  // Every frame, where the row below is in the list (the panel sits on the message box, so its own top moves, not the
  // last row), until the leaving one has gone.
  await page.evaluate(() => {
    const leaving = document.querySelector(".vibe64-background-tasks-panel__list > li[data-item-id='a']")!;
    const below = document.querySelector(".vibe64-background-tasks-panel__list > li[data-item-id='b']")!;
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

test("under reduced motion rows come and go at once", async ({ chat: page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  waitOn([item("a", "npm run build"), item("b", "npm run lint")], { publish: false });
  await openChat(page);
  await openPanel(page);
  const durations = await rows(page).first().evaluate((element) => {
    element.classList.add("vibe64-background-item-fade-leave-active");
    const { transitionDuration } = getComputedStyle(element);
    element.classList.remove("vibe64-background-item-fade-leave-active");
    return transitionDuration;
  });
  expect(durations.split(",").every((value) => parseFloat(value) === 0)).toBe(true);
  waitOn([item("b", "npm run lint")]);
  // Gone in the same frame it is dropped: no row is ever caught leaving.
  await expect(row(page, "npm run build")).toHaveCount(0);
  await expect(panel(page).locator("[class*=leave-active]")).toHaveCount(0);
});

for (const theme of THEMES) {
  for (const width of WIDTHS) {
    test.describe(`at ${width}px in ${theme}`, () => {
      test.use({ viewport: { width, height: 900 } });

      // One page, loaded once in its appearance, stepping through every state: the behaviour is the tests' above; here
      // only what depends on the width and the theme is checked (that it fits), and each state is pictured.
      test(`every state of the icon and the panel fits and is pictured, ${width}px ${theme}`, async ({ fresh: page }, info) => {
        let planShown = false;
        await routePlan(page, () => planShown);
        waitOn([item("one", "npm run build"), item("two", "npx vitest run", { ranFor: 12 }),
          item("three", "Review the data access", { kind: "local_agent", ranFor: 400 })], { publish: false });
        await openChat(page, theme);
        await expect(icon(page)).toHaveAccessibleName("Background tasks, 3 running");
        await expectFits(page, width);
        await shoot(page, info, "icon-closed", width, theme);

        // Opened: one task.
        waitOn([item("one", "npm run build")]);
        await openPanel(page);
        await settlePointer(page);
        await expectFits(page, width);
        await shoot(page, info, "open-one", width, theme);

        // Several, with times of every width: times and Stops line up down the list.
        waitOn([item("m1", "npm run build", { ranFor: 3724 }), item("m2", "npx vitest run", { ranFor: 7 }),
          item("m3", "Review the data access", { kind: "local_agent", ranFor: 41 }), item("m4", "tail -f server.log", { ranFor: 3 })]);
        await expect(rows(page)).toHaveCount(4);
        await expect(panel(page).locator(".vibe64-background-item__time").first()).toHaveText(/^1:02:\d\d$/u);
        const columns = await rows(page).evaluateAll((list) => list.map((element) => ({
          time: element.querySelector(".vibe64-background-item__time")!.getBoundingClientRect(),
          stop: element.querySelector(".vibe64-background-item__stop")!.getBoundingClientRect()
        })).map(({ time, stop }) => ({ timeLeft: Math.round(time.left), timeRight: Math.round(time.right), stopLeft: Math.round(stop.left) })));
        expect(new Set(columns.map((column) => column.stopLeft)).size, "Stops in one column").toBe(1);
        // Ends aligned beside the labels; starts aligned under them where the panel is narrow.
        expect(new Set(columns.map((column) => column.timeRight)).size === 1 ||
          new Set(columns.map((column) => column.timeLeft)).size === 1, "times in one column").toBe(true);
        if (width === 360) await expectTimesWithLabels(page);
        await expectFits(page, width);
        await shoot(page, info, "open-several", width, theme);

        // Keyboard focus on Stop: its 2px focus ring.
        await stop(page, "npm run build").focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await expect(stop(page, "npm run build")).toBeFocused();
        expect(await stop(page, "npm run build").evaluate((element) => {
          const style = getComputedStyle(element);
          return [element.matches(":focus-visible"), style.outlineStyle, style.outlineWidth];
        })).toEqual([true, "solid", "2px"]);
        await shoot(page, info, "stop-focus", width, theme);
        await settlePointer(page);

        waitOn(many(10));
        await expect(rows(page)).toHaveCount(10);
        await expectFits(page, width);
        await shoot(page, info, "open-ten", width, theme);

        waitOn(many(14));
        await expect(rows(page)).toHaveCount(14);
        await panel(page).locator(".vibe64-background-tasks-panel__scroll").evaluate((element) => { element.scrollTop = 60; });
        await expectFits(page, width);
        await shoot(page, info, "open-eleven-plus-scrolling", width, theme);

        waitOn([item("long", LONG_LABEL, { kind: "local_agent", ranFor: 3725 })]);
        await expect(stop(page, LONG_LABEL)).toBeVisible();
        await expectFits(page, width);
        await shoot(page, info, "long-label", width, theme);

        // Each stop's states, from the panel as it is.
        waitOn([item("pending", "npm run test:full"), item("other", "npm run lint", { ranFor: 30 })]);
        await expect(rows(page)).toHaveCount(2);
        const answer = Promise.withResolvers<void>();
        server.state.stopBackgroundItem = async (response) => {
          await answer.promise;
          json(response, { ok: true, stopped: true });
        };
        await stop(page, "npm run test:full").click();
        await expect(row(page, "npm run test:full")).toHaveAttribute("data-state", "pending");
        // Pending reads as unavailable through JSKIT's v-pending, as the plan line's Stop does.
        await expect(page.getByRole("button", { name: "Stopping npm run test:full", exact: true })).toHaveAttribute("aria-disabled", "true");
        await settlePointer(page);
        await expectFits(page, width);
        await shoot(page, info, "stop-pending", width, theme);
        answer.resolve();
        await expect(row(page, "npm run test:full")).toHaveAttribute("data-state", "stopping");
        await expectFits(page, width);
        await shoot(page, info, "stopping", width, theme);

        server.state.stopBackgroundItem = async (response) =>
          json(response, { ok: false, code: "vibe64_background_item_stop_unconfirmed", error: REFUSAL });
        waitOn([item("refused", "npm run dev"), item("other", "npm run lint", { ranFor: 30 })]);
        await stop(page, "npm run dev").click();
        await expect(row(page, "npm run dev").getByText(REFUSAL, { exact: true })).toBeVisible();
        // Focused by the mouse press, not the keyboard: no state layer once the pointer has gone.
        await page.mouse.move(0, 0);
        await expect(stop(page, "npm run dev")).toBeFocused();
        await expect.poll(() => stop(page, "npm run dev").evaluate((element) =>
          getComputedStyle(element.querySelector(".v-btn__overlay")!).opacity)).toBe("0");
        await settlePointer(page);
        await expectFits(page, width);
        await shoot(page, info, "stop-refused", width, theme);

        // The last one ending: Stopping…, then the panel and the icon gone, the message box focused.
        server.state.stopBackgroundItem = async (response) => json(response, { ok: true, stopped: true });
        waitOn([item("last", "npm run preview")]);
        await stop(page, "npm run preview").focus();
        await page.keyboard.press("Enter");
        await expect(row(page, "npm run preview")).toHaveAttribute("data-state", "stopping");
        await expectFits(page, width);
        await shoot(page, info, "last-ending", width, theme);
        waitOn([], { count: 0 });
        await expect(panel(page)).toHaveCount(0);
        await expect(icon(page)).toHaveCount(0);
        await expect(messageBox(page)).toBeFocused();
        await expectFits(page, width);
        await shoot(page, info, "last-ended", width, theme);

        waitOn(null, { count: 2 });
        await expect(icon(page)).toHaveAccessibleName("Background tasks, 2 running");
        await openPanel(page);
        await expect(panel(page).getByText("This AI doesn't list its background tasks.", { exact: true })).toBeVisible();
        await settlePointer(page);
        await expectFits(page, width);
        await shoot(page, info, "cant-list", width, theme);

        // The icon beside the host's tests icon: among the message box's icons, then on the plan line.
        await closeButton(page).click();
        await expect(panel(page)).toHaveCount(0);
        waitOn([item("one", "npm run build"), item("two", "npx vitest run", { ranFor: 12 })]);
        await expect(icon(page)).toHaveAccessibleName("Background tasks, 2 running");
        // Right of the host's tests icon (a stand-in here), before Add to message.
        await addTestsIconStandIn(page);
        const tests = (await page.getByTestId("host-tests-stand-in").boundingBox())!;
        const ours = (await icon(page).boundingBox())!;
        expect(tests.x + tests.width, "right of the tests icon").toBeLessThanOrEqual(ours.x + 0.5);
        await settlePointer(page);
        await expectFits(page, width);
        await shoot(page, info, "composer-tests-icon", width, theme);
        await removeTestsIconStandIn(page);

        // A plan line comes: the icon moves to it, beside its actions.
        planShown = true;
        server.sessionChanged("work-plan-changed");
        const card = page.getByTestId("vibe64-next-step");
        await expect(card.getByTestId("vibe64-background-tasks-icon")).toBeVisible();
        await addTestsIconStandIn(page);
        await settlePointer(page);
        await expectFits(page, width);
        await shoot(page, info, "plan-line", width, theme);
        await removeTestsIconStandIn(page);
        await openPanel(page);
        // Open, beside the host's tests icon too (Vue's update as it opened took the earlier stand-in's place).
        await addTestsIconStandIn(page);
        await settlePointer(page);
        await expectFits(page, width);
        await shoot(page, info, "plan-line-open", width, theme);
      });
    });
  }
}
