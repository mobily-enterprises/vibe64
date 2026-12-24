// The session header's Renew action, used: rendered with a renderer whose nodes record their attributes and
// children, so a test can find the control a person taps, tap it, and read what a screen reader is told.
import fs from "node:fs";
import path from "node:path";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as VueRuntime from "vue";
import { createRenderer, defineComponent, h, nextTick, ref, ssrContextKey } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({ width: 1000 }));

vi.mock("../../src/components/studio/vibe64-session/Vibe64SessionPin.vue", () => ({
  default: { render: () => null }
}));
vi.mock("@/components/studio/vibe64-session/Vibe64SessionToolbar.vue", () => ({
  default: { render: () => null }
}));

import Vibe64AutopilotSessionHeader from "../../src/components/studio/vibe64-session/Vibe64AutopilotSessionHeader.vue";

const headerPath = path.resolve("src/components/studio/vibe64-session/Vibe64AutopilotSessionHeader.vue");
const { descriptor } = parse(fs.readFileSync(headerPath, "utf8"), { filename: headerPath });
const headerScript = compileScript(descriptor, { id: "vibe64-autopilot-session-header-test" });
const HeaderComponent = {
  ...Vibe64AutopilotSessionHeader,
  ssrRender: undefined,
  render: new Function("Vue", compile(descriptor.template.content, {
    bindingMetadata: headerScript.bindings,
    mode: "function",
    prefixIdentifiers: true
  }).code)(VueRuntime)
};

// A node of the test renderer: an element whose width is the header's room, and which finds nothing inside itself
// to measure, so the header's split depends on that room alone.
function element(tag) {
  return {
    tag, props: {}, children: [], parent: null, dataset: {},
    get clientWidth() { return harness.width; },
    offsetWidth: 0,
    querySelector: () => null,
    querySelectorAll: () => []
  };
}

const renderer = createRenderer({
  createComment: (text) => ({ comment: text, children: [], parent: null }),
  createElement: element,
  createText: (text) => ({ text, children: [], parent: null }),
  insert(child, parent, anchor = null) {
    child.parent = parent;
    const index = anchor ? parent.children.indexOf(anchor) : -1;
    if (index < 0) parent.children.push(child);
    else parent.children.splice(index, 0, child);
  },
  nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] || null,
  parentNode: (node) => node.parent,
  patchProp(node, key, _previous, next) {
    node.props[key] = next;
  },
  remove(child) {
    child.parent?.children.splice(child.parent.children.indexOf(child), 1);
    child.parent = null;
  },
  setElementText(node, text) {
    node.children = [{ text, children: [], parent: node }];
  },
  setText(node, text) {
    node.text = text;
  }
});

function all(node, matches, found = []) {
  if (matches(node)) found.push(node);
  for (const child of node.children || []) all(child, matches, found);
  return found;
}

function passthrough(tag) {
  return defineComponent({
    inheritAttrs: false,
    setup: (_props, { attrs, slots }) => () => h(tag, attrs, slots.default?.())
  });
}

// A menu or tooltip shows its activator and, here always, its content.
function withActivator(tag) {
  return defineComponent({
    inheritAttrs: false,
    setup: (_props, { attrs, slots }) => () => h(tag, attrs, [slots.activator?.({ props: {} }), slots.default?.()])
  });
}

function headerView({ sessionRenewal, requestSessionRenewal }) {
  const value = (current) => ref(current);
  return {
    createPullRequestOpen: value(false),
    githubProject: value(false),
    mainChatApprovals: { isOwner: false, waitingCount: 0 },
    props: {
      active: true,
      refreshSessionData: vi.fn(),
      session: { sessionId: "session-1", sourceReady: false },
      sessionArchive: null,
      sessionRenewal,
      sessionSelectionArchived: false,
      sessionToolbar: { sessions: [] },
      sessionsApiPath: "/api/vibe64/sessions",
      workState: null
    },
    repositoryOperationActive: value(false),
    requestSaveWork: vi.fn(),
    requestSessionRenewal,
    retryWorkspaceSetup: vi.fn(),
    revealApprovals: vi.fn(),
    saveWorkActivityLabel: value("Save"),
    saveWorkDisabled: value(false),
    saveWorkError: value(""),
    saveWorkHeaderAriaLabel: value("Save"),
    saveWorkHeaderVisible: value(false),
    saveWorkOperationActive: value(false),
    saveWorkRequiresUpdate: value(false),
    saveWorkSending: value(false),
    saveWorkTitle: value("Saved"),
    saveWorkUnsaved: value(false),
    sessionId: value("session-1"),
    sessionPullRequest: value(null),
    sessionPullRequestTarget: value(undefined),
    sessionToolbarVisible: value(false),
    showSaveWorkActivity: vi.fn(),
    sourceOperationsSuspended: value(false),
    temporaryAiWorkspace: value(null),
    updateBeforeSave: vi.fn(),
    updateWorkDisabled: value(false),
    workspaceSetupActionVisible: value(false),
    workspaceSetupRetryDisabled: value(false),
    workspaceSetupRetrying: value(false),
    workspaceSetupRunning: value(false)
  };
}

const ADVISORY = { attention: true, color: "warning", label: "Renew soon", reason: "This conversation is approaching its safe context limit." };
let app = null;
let resizeCallbacks = [];

// Mounts the header in `width` px of room, measured as a browser would once it lays the header out.
async function mountHeader({ width, advisory = ADVISORY } = {}) {
  harness.width = width;
  const requestSessionRenewal = vi.fn(() => true);
  const sessionRenewal = { visible: true, advisoryPresentation: advisory, request: vi.fn() };
  const root = element("root");
  app = renderer.createApp(HeaderComponent, { view: headerView({ sessionRenewal, requestSessionRenewal }) });
  app.component("VBadge", passthrough("span"));
  app.component("VBtn", passthrough("button"));
  app.component("VChip", passthrough("span"));
  app.component("VDivider", passthrough("hr"));
  app.component("VIcon", passthrough("span"));
  app.component("VList", passthrough("ul"));
  app.component("VListItem", passthrough("li"));
  app.component("VMenu", withActivator("div"));
  app.component("VTooltip", withActivator("div"));
  // The component is built for the server too, and records its styles' module there.
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount(root);
  await nextTick();
  for (const callback of resizeCallbacks) callback();
  await nextTick();
  const find = (matches) => all(root, (node) => node.props && matches(node.props));
  return { find, requestSessionRenewal };
}

beforeEach(() => {
  resizeCallbacks = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback) { resizeCallbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("getComputedStyle", () => ({ paddingLeft: "0", paddingRight: "0" }));
});

afterEach(() => {
  app?.unmount();
  app = null;
  vi.unstubAllGlobals();
});

describe("the session header's Renew action", () => {
  it("renews from the header's own button, returning focus to the button that was tapped", async () => {
    const { find, requestSessionRenewal } = await mountHeader({ width: 1000 });
    const [renew] = find((props) => props["data-vibe64-header-action"] === "renew");
    expect(renew.tag).toBe("button");
    expect(renew.props["aria-label"]).toBe("Renew soon");
    expect(renew.props.title).toBe(ADVISORY.reason);
    expect(find((props) => "data-vibe64-session-actions" in props)).toEqual([]);

    renew.props.onClick({ currentTarget: renew });
    expect(requestSessionRenewal).toHaveBeenCalledWith(renew);
  });

  it("renews from Session actions when the header has no room, returning focus to Session actions", async () => {
    const { find, requestSessionRenewal } = await mountHeader({ width: 60 });
    expect(find((props) => props["data-vibe64-header-action"] === "renew")).toEqual([]);
    const [trigger] = find((props) => "data-vibe64-session-actions" in props);
    // The advisory that moved into the menu is still said on the button that opens it.
    expect(trigger.props["aria-label"]).toBe("Session actions: Renew soon");
    const [item] = find((props) => "data-vibe64-session-renew-action" in props);
    expect(item.tag).toBe("li");
    expect(item.props.title).toBe("Renew soon");

    item.props.onClick({ currentTarget: item });
    expect(requestSessionRenewal).toHaveBeenCalledWith(trigger);
  });

  it("names Session actions alone when the renewal it holds needs no attention", async () => {
    const { find } = await mountHeader({ width: 60, advisory: { ...ADVISORY, attention: false, label: "Renew session" } });
    const [trigger] = find((props) => "data-vibe64-session-actions" in props);
    expect(trigger.props["aria-label"]).toBe("Session actions");
  });
});
