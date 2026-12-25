import path from "node:path";
import { defineComponent, h, nextTick, ssrContextKey } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allNodes, compileClientRender, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

// A disabled button never shows its title (Vuetify's disabled button takes no pointer and no focus), so the reason
// for the tab's Archive while the session is pinned, and for the header's Pin while another session is, was out of
// reach. Each stays focusable, says it is unavailable, and a press says why where a person without hover reads it.
const mocks = vi.hoisted(() => ({ run: null }));
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({ useCommand: () => ({ run: (...args) => mocks.run(...args) }) }));
for (const name of ["Vibe64RenameSessionDialog", "Vibe64SessionSaveTarget", "Vibe64CreateSessionButton"]) {
  vi.doMock(`../../src/components/studio/vibe64-session/${name}.vue`, () => ({ default: { render: () => null } }));
  vi.doMock(`@/components/studio/vibe64-session/${name}.vue`, () => ({ default: { render: () => null } }));
}

const sessionFolder = "src/components/studio/vibe64-session";
const { default: Toolbar } = await import("../../src/components/studio/vibe64-session/Vibe64SessionToolbar.vue");
const { default: Pin } = await import("../../src/components/studio/vibe64-session/Vibe64SessionPin.vue");
const { createVibe64SessionTooltipState, VIBE64_SESSION_TOOLTIP_KEY } = await import("../../src/lib/vibe64SessionTooltip.js");
compileClientRender(Toolbar, path.resolve(sessionFolder, "Vibe64SessionToolbar.vue"), "pinned-reasons-toolbar");
compileClientRender(Pin, path.resolve(sessionFolder, "Vibe64SessionPin.vue"), "pinned-reasons-pin");

const apps = [];
afterEach(() => { for (const app of apps.splice(0)) app.unmount(); });

function widget(tag, name) {
  return defineComponent({
    inheritAttrs: false,
    setup: (_props, { attrs, slots }) => () => h(tag, { ...attrs, "data-widget": name }, slots.default?.())
  });
}

function mount(Component, props, provide = {}) {
  const app = createTreeRenderer().createApp(Component, props);
  for (const [name, tag] of [["VBtn", "button"], ["VChip", "div"], ["VIcon", "span"], ["VListItem", "div"],
    ["VProgressCircular", "span"], ["VSnackbar", "div"], ["VTooltip", "div"]]) app.component(name, widget(tag, name));
  for (const key of Reflect.ownKeys(provide)) app.provide(key, provide[key]);
  app.provide(ssrContextKey, { modules: new Set() });
  const root = { children: [], props: {}, tag: "root" };
  app.mount(root);
  apps.push(app);
  const widgets = (name) => allNodes(root).filter((node) => node.tag && node.props["data-widget"] === name);
  return { root, widgets };
}

describe("the session tab's Archive while the session is pinned", () => {
  function tab(pinnedSessionId) {
    const request = vi.fn();
    const view = mount(Toolbar, {
      archive: { command: { isRunning: false }, request }, createVisible: false, selectedSessionId: "session-1",
      toolbar: { sessions: [{ sessionId: "session-1", pinnedSessionId, status: "idle", title: "Tidy the login" }] }
    }, { [VIBE64_SESSION_TOOLTIP_KEY]: createVibe64SessionTooltipState() });
    const archive = view.widgets("VBtn").find((node) => String(node.props.class).includes("studio-ai-sessions__tab-archive"));
    return { ...view, archive, request };
  }

  it("stays reachable, says it is unavailable and why, and a press says why instead of archiving", async () => {
    const view = tab("session-1");
    expect(view.archive.props.disabled).toBeFalsy();
    expect(view.archive.props["aria-disabled"]).toBe("true");
    expect(view.archive.props["aria-label"]).toBe("Archive session. Unpin this session before archiving it.");
    expect(view.widgets("VSnackbar")).toEqual([]);
    view.archive.props.onClick({ stopPropagation() {} });
    await nextTick();
    expect(view.request).not.toHaveBeenCalled();
    const [message] = view.widgets("VSnackbar");
    expect(message.props.role).toBe("status");
    expect(textOf(message).trim()).toBe("Unpin this session before archiving it.");
  });

  it("archives on press when the session is not pinned", async () => {
    const view = tab("");
    expect(view.archive.props["aria-disabled"]).toBeUndefined();
    expect(view.archive.props["aria-label"]).toBe("Archive session");
    view.archive.props.onClick({ stopPropagation() {} });
    await nextTick();
    expect(view.request).toHaveBeenCalledOnce();
    expect(view.widgets("VSnackbar")).toEqual([]);
  });
});

describe("the header's Pin while another session is pinned", () => {
  const pin = (pinnedSessionId) => mount(Pin, {
    session: { sessionId: "session-1", pinnedSessionId }, sessionsApiPath: "/api/sessions", refresh: vi.fn()
  });

  it("stays reachable, says it is unavailable, and a press says why without changing the pin", async () => {
    mocks.run = vi.fn();
    const view = pin("session-2");
    const [button] = view.widgets("VBtn");
    expect(button.props.disabled).toBeFalsy();
    expect(button.props["aria-disabled"]).toBe("true");
    expect(view.widgets("VSnackbar")).toEqual([]);
    button.props.onClick();
    await nextTick();
    expect(mocks.run).not.toHaveBeenCalled();
    const [message] = view.widgets("VSnackbar");
    expect(message.props.role).toBe("status");
    expect(textOf(message).trim()).toBe("Another session is the project's pinned source. Unpin it before pinning this one.");
  });

  it("pins on press when no other session is pinned", async () => {
    mocks.run = vi.fn(async () => ({}));
    const view = pin("");
    const [button] = view.widgets("VBtn");
    expect(button.props["aria-disabled"]).toBeUndefined();
    button.props.onClick();
    await nextTick();
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(view.widgets("VSnackbar")).toEqual([]);
  });
});
