import fs from "node:fs";
import { webcrypto } from "node:crypto";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PlayerComponent from "../../packages/vibe64-training/src/client/TrainingVisualPlayer.vue";
import { alternateVisualResource } from "../fixtures/trainingVisualFixture.js";

// The lesson diagram people see (TrainingVisualPlayer.vue), mounted live with real Vue over the player it drives
// (visualPlayer.js) and the fixture's own authored controller: the frame sandboxed to its own scripts, what it says
// while it loads and once ready, the error and its Reload diagram when the diagram stops answering, and what closing
// it ends. The player's protocol is vibe64TrainingVisualPlayer.unit.test.js's; layout at the standard widths and the
// real browser sandbox are vibe64TrainingVisualPlayer.browser.test.js's, against an authored topic checkout.

/** The component with its template compiled to keep Vuetify's components as their tags (v-btn) with their props. */
function byTag(component) {
  const { descriptor } = parse(fs.readFileSync(component.__file, "utf8"), { filename: component.__file });
  const { code } = compile(descriptor.template.content, {
    bindingMetadata: compileScript(descriptor, { id: component.__file }).bindings,
    mode: "function",
    prefixIdentifiers: true
  });
  return { ...component, render: new Function("Vue", code)(Vue) };
}

const Player = byTag(PlayerComponent);
// The player's own wait for a command's result (createTrainingVisualPlayer's timeoutMs), which the component keeps.
const PLAYER_TIMEOUT_MS = 5000;
const SAVED = { state: "shown", paused: false, labels: { caption: "Saved label" } };

/**
 * The diagram's frame as a browser gives it to the player, on a page that prefers reduced motion: its window posts the
 * handshake once its document loads (`load`), and the fixture's authored controller, from the resource's own verified
 * bytes, answers on the port the player transfers, as the frame's bootstrap mounts it.
 */
function diagramFrame(resource) {
  const listeners = new Set();
  const attributes = new Map();
  const inits = [];
  const ports = [];
  const view = { crypto: webcrypto, atob, btoa, MessageChannel,
    matchMedia: (query) => ({ matches: query === "(prefers-reduced-motion: reduce)" }),
    addEventListener(name, listener) { if (name === "message") listeners.add(listener); },
    removeEventListener(name, listener) { listeners.delete(listener); } };
  const source = Buffer.from(resource.controller.bytes, "base64").toString("utf8");
  const mountVisual = new Function(source.replace("export function mountVisual", "return function mountVisual"))();
  const contentWindow = {
    postMessage(value, origin, [port]) {
      inits.push(value.init);
      ports.push(port);
      const caption = { textContent: "" };
      const svg = { querySelector: (selector) => (selector === "text" ? caption : { animate: () => ({ finished: Promise.resolve() }) }) };
      mountVisual(svg, port, value.init);
    }
  };
  let element = null;
  return {
    attributes, inits, listeners, ports,
    get element() { return element; },
    /** Makes the component's iframe node this frame. */
    adopt(node) {
      element = Vue.markRaw(Object.assign(node, { ownerDocument: { defaultView: view }, contentWindow, srcdoc: "",
        setAttribute(name, value) { attributes.set(name, value); },
        removeAttribute(name) { attributes.delete(name); } }));
      return element;
    },
    /** The frame's document loaded: its bootstrap posts the handshake its srcdoc names. */
    load() {
      const [, payload] = element.srcdoc.match(/\nbootstrap\((\{"playerInstanceId".*\}), url => import\(url\)\);<\/script>/u);
      const { playerInstanceId, token } = JSON.parse(payload);
      for (const listener of [...listeners]) {
        listener({ source: contentWindow, data: { type: "vibe64-visual-handshake", protocolVersion: 1, playerInstanceId, token } });
      }
    }
  };
}

const cleanups = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
  vi.useRealTimers();
});

/**
 * The player mounted live in a plain node tree, its iframe the given frame, so a test reads what it shows and presses
 * its buttons without a DOM. A node's parent isn't enumerable, so a failed assertion never diffs the tree through it.
 * The component mounts its player once Vue has set the iframe ref, after the first render: this waits for that.
 */
async function mountPlayer({ resource = alternateVisualResource(), frame = diagramFrame(alternateVisualResource()), snapshot } = {}) {
  const node = (tag, text = "") => Object.defineProperty({ children: [], props: {}, style: {}, tag, text }, "parent", { value: null, writable: true });
  const renderer = Vue.createRenderer({
    createComment: () => node("#comment"),
    createElement: (tag) => (tag === "iframe" ? frame.adopt(node(tag)) : node(tag)),
    createText: (text) => node("#text", text),
    insert(child, parent, anchor = null) {
      child.parent = parent;
      const at = anchor ? parent.children.indexOf(anchor) : -1;
      parent.children.splice(at < 0 ? parent.children.length : at, 0, child);
    },
    nextSibling: (target) => target.parent?.children[target.parent.children.indexOf(target) + 1] || null,
    parentNode: (target) => target.parent,
    patchProp(target, key, _previous, next) { target.props[key] = next; },
    remove(target) { target.parent?.children.splice(target.parent.children.indexOf(target), 1); },
    setElementText(target, text) { target.children = [node("#text", text)]; },
    setText(target, text) { target.text = text; }
  });
  const states = [];
  const errors = [];
  const root = node("#root");
  const app = renderer.createApp(Player, { resource, attemptId: "attempt-one", snapshot,
    onState: (value) => { states.push(value); }, onError: (message) => { errors.push(message); } });
  app.config.warnHandler = () => {};
  // Vitest compiles components for the server, whose setup records each one in the render's context.
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  const player = app.mount(root);
  await Vue.nextTick();
  let mounted = true;
  const unmount = () => { if (mounted) app.unmount(); mounted = false; };
  cleanups.push(() => {
    unmount();
    for (const port of frame.ports) port.close();
  });
  const textOf = (target) => target.text + target.children.map(textOf).join("");
  const clean = (text) => text.replace(/\s+/gu, " ").trim();
  const all = (target, test) => [...(test(target) ? [target] : []), ...target.children.flatMap((child) => all(child, test))];
  const first = (test) => all(root, test)[0];
  return {
    player, states, errors, unmount,
    state: () => states.at(-1),
    tagged: (tag) => all(root, (target) => target.tag === tag),
    role: (role) => first((target) => target.props.role === role),
    button: (label) => first((target) => target.tag === "v-btn" && clean(textOf(target)) === label),
    text: (target) => clean(textOf(target))
  };
}

// A port delivers on a later turn of the event loop, and Vue renders on a microtask: each turn lets both happen.
const settle = () => new Promise((resolve) => setImmediate(resolve));
async function until(check) {
  for (let turn = 0; turn < 100 && !check(); turn += 1) await settle();
  expect(check(), "it never happened").toBe(true);
  await Vue.nextTick();
}

/** A player whose frame loaded and whose controller declared itself ready. */
async function readyPlayer() {
  const frame = diagramFrame(alternateVisualResource());
  const view = await mountPlayer({ frame });
  frame.load();
  await until(() => view.state()?.phase === "ready");
  return { frame, view };
}

it("plays the diagram in a frame sandboxed to its own scripts, and says what it shows while it loads and once ready", async () => {
  const frame = diagramFrame(alternateVisualResource());
  const view = await mountPlayer({ frame });
  const iframe = view.tagged("iframe")[0];
  expect(iframe).toBe(frame.element);
  // The template's own attributes, before the player sets its own.
  expect(iframe.props).toMatchObject({ sandbox: "allow-scripts", referrerpolicy: "no-referrer", title: "Alternate diagram" });
  expect(Object.fromEntries(frame.attributes)).toEqual({ sandbox: "allow-scripts", referrerpolicy: "no-referrer" });
  expect(iframe.srcdoc).toMatch(/connect-src 'none'/u);
  expect(iframe.srcdoc).not.toMatch(/allow-same-origin/u);
  expect(view.tagged("section")[0].props["aria-label"]).toBe("Alternate diagram");
  expect(view.tagged("v-skeleton-loader"), "a skeleton holds the diagram's place while it loads").toHaveLength(1);
  expect(view.text(view.role("status"))).toBe("A labelled indicator.");
  expect(view.role("status").style.display, "the caption shows").not.toBe("none");
  expect(view.role("alert")).toBeUndefined();

  frame.load();
  await until(() => view.state()?.phase === "ready");
  expect(frame.inits[0]).toMatchObject({ initialState: "idle", reducedMotion: true });
  expect(view.tagged("v-skeleton-loader")).toHaveLength(0);
  expect(view.text(view.role("status"))).toBe("Waiting");
  expect(view.button("Reload diagram")).toBeUndefined();

  const done = await view.player.command({ commandId: "advance-one", name: "advance", parameters: { label: "Different vocabulary" } });
  expect(done.state).toBe("shown");
  await until(() => view.state().description === "Different vocabulary");
  expect(view.text(view.role("status"))).toBe("Different vocabulary");
  expect(view.errors).toEqual([]);
});

it("a diagram that stops answering shows why with Reload diagram, which starts a new frame from its saved state", async () => {
  const { frame, view } = await readyPlayer();
  await view.player.command({ commandId: "advance-one", name: "advance", parameters: { label: "Saved label" } });
  await until(() => view.state().description === "Saved label");
  const stalled = view.player.command({ commandId: "stall-one", name: "stall" }).then(() => "completed", (error) => error.message);
  await until(() => view.state().phase === "accepted");

  vi.advanceTimersByTime(PLAYER_TIMEOUT_MS);
  expect(await stalled).toMatch(/did not confirm its result in time.*will not be replayed/u);
  await Vue.nextTick();
  expect(view.state().phase).toBe("failed");
  expect(view.text(view.role("alert"))).toMatch(/did not confirm its result in time/u);
  expect(view.errors).toEqual([view.state().error]);
  expect(frame.element.srcdoc, "the stalled frame is emptied").toBe("");
  const reload = view.button("Reload diagram");
  expect(reload.props).toMatchObject({ rounded: "pill", variant: "tonal" });

  const before = view.state().playerInstanceId;
  reload.props.onClick();
  expect(frame.element.srcdoc).toMatch(/bootstrap\(/u);
  frame.load();
  await until(() => view.state().phase === "ready");
  expect(view.state().playerInstanceId).not.toBe(before);
  expect(frame.inits.at(-1).snapshot, "the new frame starts from the saved state, nothing replayed").toEqual(SAVED);
  expect(view.text(view.role("status"))).toBe("Saved label");
  expect(view.role("alert")).toBeUndefined();
  expect(view.button("Reload diagram")).toBeUndefined();
  expect(await view.player.snapshot()).toEqual(SAVED);
});

it("closing the diagram ends a command still waiting and leaves no listener behind", async () => {
  const { frame, view } = await readyPlayer();
  const waiting = view.player.command({ commandId: "close-pending", name: "stall" }).then(() => "completed", (error) => error.message);
  await until(() => view.state().phase === "accepted");
  view.unmount();
  expect(await waiting).toMatch(/player closed; unfinished commands were not replayed/u);
  expect(view.state().phase).toBe("disposed");
  expect(frame.listeners.size).toBe(0);
  expect(frame.element.srcdoc).toBe("");
});

it("a diagram whose verified resource is invalid says so with Reload diagram, and never loads its frame", async () => {
  const frame = diagramFrame(alternateVisualResource());
  const view = await mountPlayer({ resource: { ...alternateVisualResource(), visual: undefined }, frame });
  expect(view.tagged("section")[0].props["aria-label"]).toBe("Lesson diagram");
  expect(view.text(view.role("alert"))).toMatch(/^The verified diagram descriptor is missing or invalid\./u);
  expect(view.button("Reload diagram")).toBeTruthy();
  expect(view.errors).toEqual(["The verified diagram descriptor is missing or invalid."]);
  expect(view.role("status").style.display, "no description to show").toBe("none");
  view.button("Reload diagram").props.onClick();
  await Vue.nextTick();
  expect(view.errors).toHaveLength(2);
  expect(frame.attributes.size, "the player never touched the frame").toBe(0);
  expect(frame.element.srcdoc).toBe("");
});

it("a saved diagram state that no longer fits fails once, and Reload diagram starts the declared initial state", async () => {
  const frame = diagramFrame(alternateVisualResource());
  const view = await mountPlayer({ frame, snapshot: { state: "no-such-state", paused: false, labels: {} } });
  expect(view.text(view.role("alert"))).toMatch(/saved semantic state is invalid/u);
  expect(frame.attributes.size, "the invalid state never reached the frame").toBe(0);
  view.button("Reload diagram").props.onClick();
  expect(frame.element.srcdoc).toMatch(/bootstrap\(/u);
  frame.load();
  await until(() => view.state().phase === "ready");
  expect(frame.inits.at(-1).snapshot, "no saved state, so the frame starts from its declared initial state").toBeUndefined();
  expect(frame.inits.at(-1).initialState).toBe("idle");
  expect(view.role("alert")).toBeUndefined();
  expect(view.button("Reload diagram")).toBeUndefined();
});
