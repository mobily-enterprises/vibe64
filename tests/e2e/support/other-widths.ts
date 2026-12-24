import { expect, type Page } from "@playwright/test";
import { viewports } from "./base-shell-data.ts";

type Viewport = (typeof viewports)[number];

/** Menus, dialogs and other overlays a person works in while they are open: not tooltips or snackbars, which only inform. */
const OPEN_OVERLAYS = ".v-overlay.v-overlay--active:not(.v-tooltip):not(.v-snackbar)";

/**
 * A behaviour that used to run in full at several widths runs once, at one of them, and checks at each of the others
 * only what the width changes: its layout. These helpers move a page to another width in place, in that width's own
 * project layout, and check that the controls a person uses there are usable.
 */

/**
 * Every control a person could not use at the current width: each control shown in `root` (a selector), or in the
 * topmost menu, dialog or other overlay open over the page (the highest in Vuetify's overlay stack; what it covers
 * waits until it closes), that once scrolled to lies outside the screen or under another element at its centre (its
 * own label, or another part of its own field, counts as itself; feedback that times out does not cover it), a root
 * that is not shown while no overlay is open, and a root that scrolls sideways. A control that takes no pointer now (disabled) is not one a person can use at any width.
 * Empty when everything shown is usable at this width.
 */
async function unusableControls(page: Page, root: string): Promise<string[]> {
  return page.evaluate(([rootSelector, openOverlays]) => {
    const overlays = [...document.querySelectorAll(`${openOverlays} > .v-overlay__content`)];
    const stackLevel = (content: Element) => Number.parseInt(getComputedStyle(content.parentElement!).zIndex, 10) || 0;
    const topmost = overlays.reduce<Element | null>((top, content) => top === null || stackLevel(content) >= stackLevel(top) ? content : top, null);
    const container = document.querySelector(rootSelector);
    // A hidden root shows no controls, so sweeping it would find nothing to refuse.
    if (overlays.length === 0 && !container?.checkVisibility({ visibilityProperty: true })) return [`${rootSelector} is not shown`];
    const problems: string[] = [];
    if (overlays.length === 0 && container && container.scrollWidth > container.clientWidth + 1) {
      problems.push(`${rootSelector} scrolls sideways: ${container.scrollWidth}px of content in ${container.clientWidth}px`);
    }
    const ownField = (element: Element | null) => element?.closest(".v-field, .v-selection-control") ?? null;
    const describe = (element: Element | null) => element
      ? `${element.tagName.toLowerCase()}${element.getAttribute("role") ? `[role=${element.getAttribute("role")}]` : ""} "${(element.getAttribute("aria-label") || element.textContent || "").trim().replace(/\s+/gu, " ").slice(0, 60)}"`
      : "nothing";
    const controls = 'a[href], button, input:not([type="hidden"]), select, textarea, [tabindex="0"], [role="button"], [role="checkbox"], [role="combobox"], [role="link"], [role="option"], [role="switch"], [role="tab"]';
    for (const scope of topmost ? [topmost] : [container!]) {
      for (const control of scope.querySelectorAll<HTMLElement>(controls)) {
        if (control.getBoundingClientRect().width === 0 || control.getBoundingClientRect().height === 0) continue;
        if (!control.checkVisibility({ visibilityProperty: true })) continue;
        if (control.matches(":disabled, [aria-disabled='true']") || getComputedStyle(control).pointerEvents === "none") continue;
        (control as HTMLElement & { scrollIntoViewIfNeeded(centerIfNeeded?: boolean): void }).scrollIntoViewIfNeeded(true);
        const box = control.getBoundingClientRect();
        const x = box.left + box.width / 2;
        const y = box.top + box.height / 2;
        if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
          problems.push(`${describe(control)} lies outside the screen at (${Math.round(x)}, ${Math.round(y)})`);
          continue;
        }
        const hit = document.elementFromPoint(x, y);
        const labels = [...((control as HTMLInputElement).labels || [])];
        const own = hit !== null && (hit === control || control.contains(hit) || labels.some((label) => label.contains(hit))
          || (ownField(control) !== null && ownField(control) === ownField(hit)) || hit.closest(".v-snackbar") !== null);
        if (!own) problems.push(`${describe(control)} is under ${describe(hit)}`);
      }
    }
    return problems;
  }, [root, OPEN_OVERLAYS]);
}

/** Waits until every control shown in `root`, or in the topmost open overlay, is usable at this width. */
async function expectUsable(page: Page, root: string, width: string) {
  await expect(async () => expect({ width, unusable: await unusableControls(page, root) }).toEqual({ width, unusable: [] }))
    .toPass({ timeout: 10_000 });
}

/**
 * Moves the page to each of `widths` in place and runs `check` there, then returns it to the width it had, in the pane
 * and scroll it had (a check scrolls to what it measures, and a long menu list draws only the options in view).
 * A wide screen shows the chat beside the project, as it opens there; a narrow one shows one pane, the one the page
 * shows at home when home is narrow, else the one `narrowPane` names (the project unless told otherwise). The pane is
 * changed only while the screen is wide, where the project stays shown either way: a narrow screen showing the other
 * pane would hide the field being edited, which then loses its focus and what was typed into it. The chat's toggle is
 * pressed without a pointer or a focus change, which would close an open menu or dialog, and found and pressed in one
 * read of the page. `returnHome: false` leaves the page at the last of `widths`, in that width's layout, for a caller
 * that opens the page afresh next, so the trip back would show nothing.
 */
async function atOtherWidths(page: Page, widths: Viewport[], check: (width: Viewport) => Promise<void>,
  { narrowPane, returnHome = true }: { narrowPane?: "project" | "chat"; returnHome?: boolean } = {}) {
  const home = page.viewportSize()!;
  const narrow = (size: { width: number }) => size.width <= 980;
  const toggle = (name: string) => page.getByRole("button", { name, exact: true });
  const press = (name: string) => toggle(name).evaluateAll((buttons: HTMLElement[], label) => {
    // As a locator's evaluate does, refuse a name that more than one button answers to.
    if (buttons.length > 1) throw new Error(`${buttons.length} buttons are named "${label}"`);
    buttons[0]?.click();
  }, name);
  const homeChatShown = await toggle(narrow(home) ? "Show project" : "Collapse chat").count() > 0;
  const narrowChatShown = narrow(home) ? homeChatShown : narrowPane === "chat";
  await page.evaluate(() => {
    const scrollable = [...document.querySelectorAll("*")]
      .filter((element) => element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth);
    (window as typeof window & { widthCheckScroll?: [Element, number, number][] }).widthCheckScroll =
      scrollable.map((element) => [element, element.scrollTop, element.scrollLeft]);
  });
  let current = home;
  const moveTo = async (size: { width: number; height: number }, chatShownWhenWide: boolean) => {
    if (!narrow(current) && narrow(size)) await press(narrowChatShown ? "Show chat" : "Collapse chat");
    await page.setViewportSize(size);
    if (narrow(current) && !narrow(size)) await press(chatShownWhenWide ? "Show chat" : "Collapse chat");
    current = size;
  };
  for (const width of widths) {
    await moveTo(width, true);
    await check(width);
  }
  if (!returnHome) return;
  await moveTo(home, homeChatShown);
  if (!narrow(home)) await press(homeChatShown ? "Show chat" : "Collapse chat");
  await page.evaluate(() => {
    const browser = window as typeof window & { widthCheckScroll?: [Element, number, number][] };
    for (const [element, top, left] of browser.widthCheckScroll ?? []) element.scrollTo({ top, left, behavior: "instant" });
    delete browser.widthCheckScroll;
  });
}

/**
 * Checks, at each of `widths` in place, that everything shown in `root` is usable (expectUsable), unless the page shows
 * exactly what it showed at its last check, of the same root at the same widths: the same document and styles at the
 * same widths give the same layout. `returnHome` is atOtherWidths' own: false leaves the page at the last width it
 * checked, when it checked any.
 */
async function expectUsableAtOtherWidths(page: Page, root: string, widths: Viewport[],
  { returnHome = true }: { returnHome?: boolean } = {}) {
  if (widths.length === 0) return;
  const checked = JSON.stringify([root, widths.map(({ width, height }) => [width, height])]);
  const unchanged = await page.evaluate(([rootSelector, openOverlays, check]) => {
    const shown = check + [document.querySelector(rootSelector), ...document.querySelectorAll(openOverlays)]
      .map((element) => element?.outerHTML ?? "").join("");
    const browser = window as typeof window & { lastWidthCheck?: string };
    const same = browser.lastWidthCheck === shown;
    browser.lastWidthCheck = shown;
    return same;
  }, [root, OPEN_OVERLAYS, checked]);
  if (!unchanged) await atOtherWidths(page, widths, (width) => expectUsable(page, root, width.name), { returnHome });
}

// 360px takes the same phone code path as 390px (`compact`), so a flow does not run again there: it is checked there, in
// place, for the sideways scroll that is all a narrower phone changes.
const SMALLEST_PHONE: Viewport[] = [{ name: "360px", width: 360, height: 780 }];

/** How many pixels the page scrolls sideways: 0 when it fits. */
const sidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

function viewportsNamed(...names: string[]): Viewport[] {
  return names.map((name) => viewports.find((viewport) => viewport.name === name)!);
}

export { SMALLEST_PHONE, atOtherWidths, expectUsable, expectUsableAtOtherWidths, sidewaysScroll, unusableControls, viewportsNamed };
