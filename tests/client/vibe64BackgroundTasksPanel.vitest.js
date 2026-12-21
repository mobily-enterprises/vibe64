import { readFileSync } from "node:fs";
import { createSSRApp, effectScope, h, nextTick, reactive } from "vue";
import { renderToString } from "@vue/server-renderer";
import { parse } from "@vue/compiler-sfc";
import { NodeTypes } from "@vue/compiler-dom";
import { createVuetify } from "vuetify";
import { afterEach, expect, it, vi } from "vitest";
import { createMaterialVuetifyOptions } from "@jskit-ai/material-web/client";
import { theme as vibe64Theme } from "../../src/theme/index.js";

vi.mock("@jskit-ai/shell-web/client/error", () => ({ useShellWebErrorRuntime: () => ({ report: vi.fn() }) }));
vi.mock("../../src/composables/useProblemReport.js", () => ({ useProblemReport: () => ({ available: false, open: vi.fn() }) }));
import Vibe64BackgroundTasksButton from "../../src/components/studio/vibe64-session/Vibe64BackgroundTasksButton.vue";
import Vibe64BackgroundTasksPanel from "../../src/components/studio/vibe64-session/Vibe64BackgroundTasksPanel.vue";
import Vibe64NextStep from "../../src/components/studio/vibe64-session/Vibe64NextStep.vue";
import { useVibe64BackgroundItems } from "../../src/composables/useVibe64BackgroundItems.js";
import { chatOf, focusChatComposer } from "../../src/lib/vibe64ChatFocus.js";

// While the AI has background tasks, a running-figure icon with their count sits right of the host's tests icon (or in
// its place), and opens or closes a panel over the chat, above the message box, that lists them; the working line keeps
// its one line of text.
const NOW = new Date("2026-12-11T10:00:00.000Z");
const ago = (seconds) => new Date(NOW.getTime() - seconds * 1000).toISOString();
const command = (id, label, extra = {}) => ({ id, kind: "local_bash", label, startedAt: ago(65), status: "running", ...extra });

const scopes = [];
afterEach(() => {
  while (scopes.length) scopes.pop().stop();
  vi.useRealTimers();
});

function backgroundTasks(turn, { stop = vi.fn(async () => ({ ok: true, stopped: true })), active = true } = {}) {
  const state = reactive({ turn, active });
  const scope = effectScope();
  const items = scope.run(() => useVibe64BackgroundItems({
    active: () => state.active,
    items: () => state.turn.backgroundItems,
    count: () => state.turn.backgroundTasks,
    unknown: () => state.turn.backgroundItemsUnknown === true,
    stop
  }));
  scopes.push(scope);
  return { items, state, stop };
}

function render(component, props, slots) {
  const view = createSSRApp({ render: () => h(component, props, slots) });
  // The app's own Vuetify, so the icons are the app's.
  view.use(createVuetify({ ...createMaterialVuetifyOptions(vibe64Theme), ssr: true }));
  return renderToString(view);
}
const button = (html) => html.match(/<button[^>]*>/u)?.[0] || "";
const attribute = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`, "u"))?.[1];
/** Vuetify's badge as rendered: its own classes (the v-badge element's), whether it shows (v-show) and its text. */
function badgeOf(html) {
  const [, tag = "", inner = ""] = html.match(/(<span[^>]*class="[^"]*v-badge__badge[^"]*"[^>]*>)([\s\S]*?)<\/span>/u) || [];
  const classes = [...html.matchAll(/\sclass="([^"]*)"/gu)].map((match) => match[1].split(/\s+/u))
    .find((list) => list.includes("v-badge")) || [];
  return { classes, tag, shown: Boolean(tag) && !/display:\s*none/u.test(tag), text: inner.replace(/<!--[\s\S]*?-->/gu, "").trim() };
}

it("keeps every other task listed when one of two is stopped", async () => {
  vi.useFakeTimers({ now: NOW });
  const { items, state, stop } = backgroundTasks({ backgroundTasks: 2,
    backgroundItems: [command("sleep-120", "Sleep 120 seconds"), command("sleep-180", "Sleep 180 seconds")] });
  items.toggleOpen();
  expect(await items.stopItem("sleep-180")).toBe(true);
  expect(stop).toHaveBeenCalledWith("sleep-180");
  // The server's next turn drops only the stopped one.
  state.turn = { backgroundTasks: 1, backgroundItems: [command("sleep-120", "Sleep 120 seconds")] };
  await nextTick();
  expect(items.rows.map((row) => row.id)).toEqual(["sleep-120"]);
  expect([items.visible, items.open, items.count]).toEqual([true, true, 1]);
});

it("shows the icon only while the turn's working line speaks for its background tasks, with their count", async () => {
  vi.useFakeTimers({ now: NOW });
  const { items, state } = backgroundTasks({ backgroundTasks: 3,
    backgroundItems: [command("a", "Build"), command("b", "Lint"), command("c", "Test")] }, { active: false });
  expect(items.visible).toBe(false);
  state.active = true;
  await nextTick();
  expect([items.visible, items.count, items.buttonLabel]).toEqual([true, 3, "Background tasks, 3 running"]);
  // The turn's own count, when it knows more than it lists (the server lists at most 50).
  state.turn = { backgroundTasks: 120, backgroundItems: Array.from({ length: 50 }, (_, index) => command(`t-${index}`, `Task ${index}`)) };
  await nextTick();
  expect([items.count, items.buttonLabel]).toEqual([120, "Background tasks, 120 running"]);
  // Its badge never takes more than three characters.
  const html = await render(Vibe64BackgroundTasksButton, { state: items, panelId: "panel-1", buttonId: "button-1" });
  expect(badgeOf(html)).toMatchObject({ shown: true, text: "99+" });
  state.turn = { backgroundTasks: 1, backgroundItems: [command("a", "Build")] };
  await nextTick();
  expect([items.count, items.buttonLabel, items.heading]).toEqual([1, "Background tasks, 1 running", "Background tasks · 1"]);
});

it("lays the panel over the chat from above the voice controls, so it never covers them or a voice error", () => {
  const log = readFileSync(new URL("../../src/components/studio/vibe64-session/Vibe64ConversationLog.vue", import.meta.url), "utf8");
  const overlay = log.indexOf('<slot name="hints-overlay" />');
  expect(overlay).toBeGreaterThan(-1);
  expect(overlay).toBeLessThan(log.indexOf("<VoiceConversationHost"));
  expect(overlay).toBeLessThan(log.indexOf('role="alert">{{ voiceError }}'));
});

it("draws the icon as the tests icon is drawn: a small round text icon button, filled on primary while its panel is open", async () => {
  vi.useFakeTimers({ now: NOW });
  const { items } = backgroundTasks({ backgroundTasks: 3,
    backgroundItems: [command("a", "Build"), command("b", "Lint"), command("c", "Test")] });
  const props = { state: items, panelId: "panel-1", buttonId: "button-1" };
  let html = await render(Vibe64BackgroundTasksButton, props);
  let tag = button(html);
  expect(attribute(tag, "aria-label")).toBe("Background tasks, 3 running");
  expect(attribute(tag, "title")).toBe("Background tasks, 3 running");
  expect(attribute(tag, "aria-expanded")).toBe("false");
  expect(attribute(tag, "aria-controls")).toBe("panel-1");
  expect(attribute(tag, "id")).toBe("button-1");
  expect(tag).toContain("v-btn--icon");
  expect(tag).toContain("v-btn--size-small");
  expect(tag).toContain("v-btn--variant-text");
  // Closed: an unselected toggle, on-surface-variant.
  expect(tag).toContain("text-on-surface-variant");
  expect(tag).not.toContain("--reserved");
  // The count in Vuetify's badge, on the error colour, inside the button whose name says it; its live region is off.
  const badge = badgeOf(html);
  expect(badge).toMatchObject({ shown: true, text: "3" });
  expect(badge.tag).toContain("bg-error");
  expect(badge.tag).toContain('aria-live="off"');
  // Material 3's large badge, shared with the Starred icon's count (vibe64-m3.css).
  expect(badge.classes).toContain("v64-large-badge");
  expect(html.indexOf("v-badge")).toBeGreaterThan(html.indexOf("<button"));

  items.toggleOpen();
  html = await render(Vibe64BackgroundTasksButton, props);
  tag = button(html);
  expect(attribute(tag, "aria-expanded")).toBe("true");
  // Open: a selected toggle, filled on the primary colour, as the host's tests icon is while its row shows.
  expect(tag).toContain("v-btn--variant-flat");
  expect(tag).toContain("bg-primary");
  expect(tag).not.toContain("v-btn--variant-text");
  expect(tag).not.toContain("text-on-surface-variant");
  items.toggleOpen();
  expect(items.open).toBe(false);
});

it("shows the icon without a count for an AI that can't list its tasks and gives none, opening to say so", async () => {
  vi.useFakeTimers({ now: NOW });
  const { items, state } = backgroundTasks({ backgroundTasks: 0, backgroundItems: null, backgroundItemsUnknown: true });
  expect([items.visible, items.unknown, items.count, items.buttonLabel, items.heading])
    .toEqual([true, true, null, "Background tasks", "Background tasks"]);
  let html = await render(Vibe64BackgroundTasksButton, { state: items, panelId: "panel-1", buttonId: "button-1" });
  expect(badgeOf(html).shown).toBe(false);
  items.toggleOpen();
  const panel = await render(Vibe64BackgroundTasksPanel, { state: items, id: "panel-1", buttonId: "button-1" });
  expect(panel).toContain("This AI doesn&#39;t list its background tasks.");
  expect(panel).not.toMatch(/<li\b/u);
  // One that gives a count shows it in the badge, the name and the heading.
  state.turn = { backgroundTasks: 2, backgroundItems: null, backgroundItemsUnknown: true };
  await nextTick();
  html = await render(Vibe64BackgroundTasksButton, { state: items, panelId: "panel-1", buttonId: "button-1" });
  expect(badgeOf(html)).toMatchObject({ shown: true, text: "2" });
  expect([items.buttonLabel, items.heading]).toEqual(["Background tasks, 2 running", "Background tasks · 2"]);
});

it("keeps the icon's place, unseen and out of reach, while the turn works without background tasks", async () => {
  vi.useFakeTimers({ now: NOW });
  const { items } = backgroundTasks({ backgroundTasks: 0, backgroundItems: [] });
  expect(items.visible).toBe(false);
  const tag = button(await render(Vibe64BackgroundTasksButton, { state: items, panelId: "panel-1", buttonId: "button-1" }));
  expect(tag).toContain("vibe64-background-tasks-button--reserved");
  expect(attribute(tag, "aria-hidden")).toBe("true");
  expect(attribute(tag, "tabindex")).toBe("-1");
  expect(tag).toMatch(/\sinert/u);
  // Its id is the shown icon's only, where focus goes back.
  expect(attribute(tag, "id")).toBeUndefined();
});

it("opens a panel headed with the count and a Close button, listing every task with its own Stop, in a fixed scrolling height", async () => {
  vi.useFakeTimers({ now: NOW });
  const twelve = Array.from({ length: 12 }, (_, index) => command(`t-${index}`, `Task ${index}`));
  const { items } = backgroundTasks({ backgroundTasks: 12, backgroundItems: twelve });
  const props = { state: items, id: "panel-1", buttonId: "button-1" };
  // Closed: the element the icon's aria-controls names is still in the page, holding only the live region.
  let html = await render(Vibe64BackgroundTasksPanel, props);
  expect(html).toMatch(/<div[^>]*id="panel-1"/u);
  expect(html).not.toContain('role="region"');
  expect(html).toMatch(/<span[^>]*role="status"[^>]*aria-live="polite"/u);

  items.toggleOpen();
  html = await render(Vibe64BackgroundTasksPanel, props);
  const region = html.match(/<section[^>]*role="region"[^>]*>/u)?.[0];
  expect(region).toBeTruthy();
  expect(html.indexOf('id="panel-1"')).toBeLessThan(html.indexOf(region));
  const headingId = attribute(region, "aria-labelledby");
  expect(html).toMatch(new RegExp(`<h2[^>]*id="${headingId}"[^>]*tabindex="-1"[^>]*>Background tasks · 12</h2>`, "u"));
  expect(html).toMatch(/<button[^>]*aria-label="Close background tasks"/u);
  expect(html.match(/<li\b/gu)).toHaveLength(12);
  expect(html.match(/<button[^>]*aria-label="Stop Task \d+"/gu)).toHaveLength(12);
  // Every task is listed; the list scrolls inside its fixed height rather than hiding any behind an expander.
  expect(html).toContain("vibe64-background-tasks-panel__scroll");
  expect(html).not.toContain("aria-expanded");
});

it("closes the panel when its Close is pressed or the last task ends, and opens closed the next time tasks run", async () => {
  vi.useFakeTimers({ now: NOW });
  const { items, state } = backgroundTasks({ backgroundTasks: 1, backgroundItems: [command("a", "Build")] });
  items.toggleOpen();
  items.close();
  expect(items.open).toBe(false);
  items.toggleOpen();
  state.turn = { backgroundTasks: 0, backgroundItems: [] };
  await nextTick();
  expect([items.visible, items.open]).toEqual([false, false]);
  state.turn = { backgroundTasks: 1, backgroundItems: [command("b", "Lint")] };
  await nextTick();
  expect([items.visible, items.open]).toEqual([true, false]);
});

// The icon's place: right of the host's tests icon wherever that is, or in its place where there is none.
const CHAT = parse(readFileSync(new URL("../../src/components/studio/vibe64-session/Vibe64AutopilotChat.vue", import.meta.url), "utf8"))
  .descriptor;
function findElement(node, test) {
  if (node.type === NodeTypes.ELEMENT && test(node)) return node;
  for (const child of node.children || []) {
    const found = findElement(child, test);
    if (found) return found;
  }
  return null;
}
const hasClass = (node, name) => node.props.some((prop) => prop.name === "class" && prop.value?.content === name);

it("puts the icon right after the message box's tests place, before Add to message, when no next step shows", () => {
  const actions = findElement(CHAT.template.ast, (node) => node.tag === "div" && hasClass(node, "studio-autopilot__composer-actions"));
  const row = actions.children.filter((child) => child.type === NodeTypes.ELEMENT);
  expect(row.map((child) => child.tag).slice(0, 4)).toEqual(["Vibe64ChatModeControls", "span", "Vibe64BackgroundTasksButton", "v-menu"]);
  // Its place is kept while the turn works (backgroundTasksPlaced), so the icons after it never slide.
  expect(row[2].props.find((prop) => prop.name === "if")?.exp?.content).toBe("!nextStep && backgroundTasksPlaced");
  expect(CHAT.scriptSetup.content).toMatch(/const backgroundTasksPlaced = computed\(\(\) => backgroundItems\.visible \|\| agentActive\.value\);/u);
});

it("puts the icon right after the plan line's tests place while a next step shows, whether the plan runs, waits or is paused", async () => {
  const nextStep = findElement(CHAT.template.ast, (node) => node.tag === "Vibe64NextStep");
  const slot = nextStep.children.find((child) => child.tag === "template"
    && child.props.some((prop) => prop.name === "slot" && prop.arg?.content === "background-tasks"));
  expect(slot).toBeTruthy();
  expect(slot.props.find((prop) => prop.name === "if")?.exp?.content).toBe("backgroundTasksPlaced");
  expect(findElement(slot, (node) => node.tag === "Vibe64BackgroundTasksButton")).toBeTruthy();
  for (const step of [{ state: "running", icon: "$playCircle", headline: "Plan: working · 1 of 3 built" },
    { state: "waiting", icon: "$pending", headline: "Waiting for you: the AI asked you something" },
    { state: "paused", icon: "$pause", headline: "Paused · 1 of 3 built" }]) {
    for (const checksHostId of ["plan-checks", ""]) {
      const html = await render(Vibe64NextStep, { step, checksHostId }, { "background-tasks": () => h("i", { "data-test": "icon" }) });
      const icon = html.indexOf('data-test="icon"');
      expect(icon, `${step.state} ${checksHostId || "no host"}`).toBeGreaterThan(-1);
      if (checksHostId) expect(html.indexOf(`id="${checksHostId}"`)).toBeLessThan(icon);
    }
  }
});

it("keeps the working line to its one line: no task rows under it, the panel above the message box instead", () => {
  const slot = (name) => findElement(CHAT.template.ast, (node) => node.tag === "template"
    && node.props.some((prop) => prop.name === "slot" && prop.arg?.content === name));
  const hints = slot("hints");
  expect(findElement(hints, (node) => node.tag === "Vibe64BackgroundItems")).toBeNull();
  expect(findElement(hints, (node) => node.tag === "Vibe64BackgroundTasksPanel")).toBeNull();
  // Over the chat from above the voice controls (the conversation log's hints-overlay slot).
  expect(findElement(slot("hints-overlay"), (node) => node.tag === "Vibe64BackgroundTasksPanel")).toBeTruthy();
  expect(findElement(CHAT.template.ast, (node) => node.tag === "Vibe64BackgroundItems")).toBeNull();
});

// 12 Dec 2026 review: every open session keeps its chat in the page, hidden but for the one shown. Focus leaving the
// icon or the panel went to the first chat's message box in the page, which is hidden when another session shows.
it("hands focus to the message box of the control's own chat, never another session's hidden one", () => {
  const page = { activeElement: null };
  const element = ({ visible = true, ...parts } = {}) => ({
    ownerDocument: page,
    getClientRects: () => (visible ? [{}] : []),
    closest: () => null,
    focus() { page.activeElement = this; },
    querySelector: () => null,
    querySelectorAll: () => [],
    ...parts
  });
  const box = (visible) => element({ visible, disabled: false });
  const hiddenBox = box(false);
  const shownBox = box(true);
  const chat = (messageBox) => element({ querySelector: (selector) => (selector.startsWith("textarea") ? messageBox : null) });
  const hiddenChat = chat(hiddenBox);
  const shownChat = chat(shownBox);
  // The page's first message box is the hidden session's.
  Object.assign(page, { querySelector: hiddenChat.querySelector, querySelectorAll: () => [] });
  const panel = element({ closest: (selector) => (selector === ".assistant-conversation" ? shownChat : null) });

  expect(focusChatComposer(chatOf(panel))).toBe(true);
  expect(page.activeElement).toBe(shownBox);
});

