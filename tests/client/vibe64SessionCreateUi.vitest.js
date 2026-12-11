import fs from "node:fs";
import path from "node:path";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as VueRuntime from "vue";
import { createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { describe, expect, it, vi } from "vitest";

vi.mock("vuetify/components/VBtn", () => ({
  VBtn: passthroughComponent("button")
}));

vi.mock("vuetify/components/VIcon", () => ({
  VIcon: passthroughComponent("span")
}));

vi.mock("vuetify/components/VChip", () => ({
  VChip: passthroughComponent("button")
}));

vi.mock("vuetify/components/VProgressCircular", () => ({
  VProgressCircular: passthroughComponent("span")
}));

vi.mock("vuetify/components/VTooltip", () => ({
  VTooltip: passthroughComponent("aside")
}));

vi.mock("@/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue", () => ({
  default: emptyComponent()
}));

import Vibe64CreateSessionButton from "../../src/components/studio/vibe64-session/Vibe64CreateSessionButton.vue";
import Vibe64SessionToolbar from "../../src/components/studio/vibe64-session/Vibe64SessionToolbar.vue";
import {
  createVibe64SessionTooltipState,
  VIBE64_SESSION_TOOLTIP_KEY
} from "../../src/lib/vibe64SessionTooltip.js";
import { sessionRepositoryWorkState } from "../../src/lib/vibe64SessionRepositoryWorkState.js";
import { focusCreatedVibe64SessionTab } from "../../src/lib/vibe64SessionFocus.js";

const buttonPath = path.resolve(
  "src/components/studio/vibe64-session/Vibe64CreateSessionButton.vue"
);
const buttonSource = fs.readFileSync(buttonPath, "utf8");
const { descriptor } = parse(buttonSource, { filename: buttonPath });
const componentScript = compileScript(descriptor, {
  id: "vibe64-session-create-ui-test"
});
const componentTemplate = compile(descriptor.template.content, {
  bindingMetadata: componentScript.bindings,
  mode: "function",
  prefixIdentifiers: true
});
Vibe64CreateSessionButton.render = new Function(
  "Vue",
  componentTemplate.code
)(VueRuntime);

const toolbarPath = path.resolve(
  "src/components/studio/vibe64-session/Vibe64SessionToolbar.vue"
);
const { descriptor: toolbarDescriptor } = parse(
  fs.readFileSync(toolbarPath, "utf8"),
  { filename: toolbarPath }
);
const toolbarScript = compileScript(toolbarDescriptor, {
  id: "vibe64-session-toolbar-create-ui-test"
});
const toolbarTemplate = compile(toolbarDescriptor.template.content, {
  bindingMetadata: toolbarScript.bindings,
  mode: "function",
  prefixIdentifiers: true
});
Vibe64SessionToolbar.render = new Function(
  "Vue",
  toolbarTemplate.code
)(VueRuntime);

function passthroughComponent(element) {
  return defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs, slots }) {
      return () => h(element, attrs, slots.default?.());
    }
  });
}

function emptyComponent() {
  return defineComponent({
    setup() {
      return () => null;
    }
  });
}

async function renderCreateButton({
  canCreate = true,
  iconOnly = false,
  running = false,
  title = "Create a new Vibe64 session"
} = {}) {
  const createSession = vi.fn();
  const app = createSSRApp(Vibe64CreateSessionButton, {
    ariaLabel: iconOnly ? "New session" : "Create session",
    buttonClass: iconOnly
      ? "studio-ai-sessions__create-button"
      : "studio-ai-sessions__preview-create-button",
    iconOnly,
    label: "Create session",
    toolbar: {
      canCreateSession: canCreate,
      createSession,
      createSessionRunning: running,
      createSessionTitle: title
    }
  });
  app.component("VBtn", passthroughComponent("button"));
  app.component("VIcon", passthroughComponent("span"));
  return {
    createSession,
    html: await renderToString(app)
  };
}

async function renderToolbar({
  canCreate = true,
  createVisible = true,
  projectContext = undefined,
  sessions = [],
  selectedSessionId = "",
  sessionsApiPath = "",
  showRepositoryProblem = null,
  title = "Create a new Vibe64 session"
} = {}) {
  const app = createSSRApp(Vibe64SessionToolbar, {
    selectedSessionId,
    showRepositoryProblem,
    archive: { command: { isRunning: false } },
    createVisible,
    toolbar: {
      canCreateSession: canCreate,
      createSession: vi.fn(),
      createSessionRunning: false,
      createSessionTitle: title,
      projectContext,
      sessionsApiPath,
      sessions
    }
  });
  app.provide(VIBE64_SESSION_TOOLTIP_KEY, createVibe64SessionTooltipState());
  app.component("VBtn", passthroughComponent("button"));
  app.component("VChip", passthroughComponent("button"));
  app.component("VIcon", passthroughComponent("span"));
  app.component("VTooltip", passthroughComponent("aside"));
  return renderToString(app);
}

describe("session creation controls", () => {
  function mountSessionToolbars() {
    const nodes = [];
    const renderer = VueRuntime.createRenderer({
      createElement(type) {
        const node = { type, props: {}, style: {} };
        nodes.push(node);
        return node;
      },
      createText: (text) => ({ text }),
      createComment: (text) => ({ text }),
      insert() {},
      remove() {},
      parentNode: () => null,
      nextSibling: () => null,
      patchProp(node, key, _previous, value) { node.props[key] = value; },
      setElementText(node, text) { node.text = text; },
      setText(node, text) { node.text = text; }
    });
    const selected = VueRuntime.ref("session-1");
    const sessionTooltip = createVibe64SessionTooltipState();
    const selectSession = vi.fn((id) => { selected.value = id; });
    const sessions = [{ sessionId: "session-1" }, { sessionId: "session-2" }];
    const app = renderer.createApp({
      setup() {
        VueRuntime.provide(VIBE64_SESSION_TOOLTIP_KEY, sessionTooltip);
        // The real panel retains a separate runtime/toolbar for each session.
        return () => h("main", {
          onPointermove: sessionTooltip.trackPointer,
          onPointerleave: sessionTooltip.resumeHover
        }, sessions.map(({ sessionId }) => h(Vibe64SessionToolbar, {
          key: sessionId,
          active: selected.value === sessionId,
          selectedSessionId: sessionId,
          archive: { command: { isRunning: false } },
          createVisible: false,
          toolbar: { selectSession, sessions }
        })));
      }
    });
    app.provide(VueRuntime.ssrContextKey, { modules: new Set() });
    app.component("VBtn", passthroughComponent("button"));
    app.component("VChip", passthroughComponent("button"));
    app.component("VIcon", passthroughComponent("span"));
    app.component("VTooltip", passthroughComponent("aside"));
    app.mount({});
    const tabs = nodes.filter((node) => node.props["data-vibe64-session-id"]);
    const tooltips = nodes.filter((node) => node.type === "aside");
    const panel = nodes.find((node) => node.type === "main");
    return {
      app, nodes, tabs, tooltips, selected, selectSession,
      requestOpen: (index) => tooltips[index].props["onUpdate:modelValue"](true),
      visible: (index) => tooltips[index].props["model-value"],
      movePointer(sessionId) {
        panel.props.onPointermove({ target: {
          closest: () => sessionId ? { dataset: { vibe64SessionId: sessionId } } : null
        } });
      },
      leavePanel: () => panel.props.onPointerleave()
    };
  }

  it.each([false, true])("keeps clicked details closed across retained toolbar swaps (initially open: %s)", async (initiallyOpen) => {
    const { app, tabs, tooltips, selected, requestOpen, visible, movePointer, leavePanel } = mountSessionToolbars();
    try {
      expect(tooltips.every((node) => node.props["open-delay"] === 1000)).toBe(true);
      if (initiallyOpen) requestOpen(1);
      await VueRuntime.nextTick();
      expect(visible(1)).toBe(initiallyOpen);

      tabs[1].props.onClick(); // First toolbar selects the second runtime.
      await VueRuntime.nextTick();
      expect(selected.value).toBe("session-2");
      expect(visible(1)).toBe(false);
      expect(tooltips[1].props.disabled).toBe(true);
      expect(tooltips[3].props.disabled).toBe(false);
      requestOpen(1); // Pending request from the now-hidden toolbar.
      requestOpen(3); // Newly shown toolbar receives hover under stationary mouse.
      await VueRuntime.nextTick();
      expect(visible(1)).toBe(false);
      expect(visible(3)).toBe(false);

      expect(tabs[3].props.onMouseenter).toBeUndefined();
      movePointer("session-2"); // Moving inside the clicked tab is not a new hover.
      requestOpen(3);
      await VueRuntime.nextTick();
      expect(visible(3)).toBe(false);

      movePointer(); // Real movement outside the tab permits a later hover.
      requestOpen(3);
      await VueRuntime.nextTick();
      expect(visible(3)).toBe(true);

      tabs[2].props.onClick(); // Switch back to the retained first toolbar.
      await VueRuntime.nextTick();
      expect(selected.value).toBe("session-1");
      expect(visible(3)).toBe(false);
      requestOpen(0);
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(false);
      leavePanel();
      requestOpen(0);
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(true);
    } finally {
      app.unmount();
    }
  });

  it("preserves deliberate keyboard focus and the explicit info action after selection", async () => {
    const { app, nodes, tabs, tooltips, requestOpen, visible, selectSession } = mountSessionToolbars();
    try {
      tabs[0].props.onClick();
      await VueRuntime.nextTick();
      tabs[0].props.onFocusin({ target: { hasAttribute: () => false, matches: () => false } });
      requestOpen(0);
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(false);
      tabs[0].props.onFocusin({ target: { hasAttribute: () => false, matches: (selector) => selector === ":focus-visible" } });
      requestOpen(0);
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(true);

      tabs[0].props.onClick();
      await VueRuntime.nextTick();
      const info = nodes.find((node) => node.props["aria-label"] === "Session info: Session session-1. Checking whether work is saved");
      info.props.onClick({ stopPropagation() {} });
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(true);
      expect(selectSession).toHaveBeenCalledTimes(2);
      tooltips[0].props["onUpdate:modelValue"](false);
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(false);
    } finally {
      app.unmount();
    }
  });

  it("keeps a new session's details closed when its tab gets the focus placed after creation", async () => {
    const { app, tabs, requestOpen, visible } = mountSessionToolbars();
    // The created session's tab, focused from the keyboard: the browser gives the placed focus its keyboard ring, and
    // focus() fires focusin before it returns.
    const attributes = new Map([["data-vibe64-session-id", "session-1"]]);
    const tab = {
      getAttribute: (name) => attributes.get(name) ?? null,
      hasAttribute: (name) => attributes.has(name),
      setAttribute: (name, value) => attributes.set(name, value),
      removeAttribute: (name) => attributes.delete(name),
      getClientRects: () => [{}],
      matches: (selector) => selector === ":focus-visible",
      focus() {
        globalThis.document.activeElement = tab;
        tabs[0].props.onFocusin({ target: tab });
      }
    };
    vi.stubGlobal("document", {
      activeElement: null,
      querySelectorAll: (selector) => selector === "[data-vibe64-session-id]" ? [tab] : []
    });
    try {
      expect(await focusCreatedVibe64SessionTab("session-1")).toBe(true);
      requestOpen(0); // The tooltip's focus delay ends a second later.
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(false);

      tabs[0].props.onFocusin({ target: tab }); // The person moves the focus back to the tab themselves.
      requestOpen(0);
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      app.unmount();
    }
  });

  it("keeps a new session's details closed when the pointer moves off the panel before the placed focus's delay ends", async () => {
    const { app, tabs, requestOpen, visible, movePointer, leavePanel } = mountSessionToolbars();
    const attributes = new Map([["data-vibe64-session-id", "session-1"]]);
    const tab = {
      getAttribute: (name) => attributes.get(name) ?? null,
      hasAttribute: (name) => attributes.has(name),
      setAttribute: (name, value) => attributes.set(name, value),
      removeAttribute: (name) => attributes.delete(name),
      getClientRects: () => [{}],
      matches: (selector) => selector === ":focus-visible",
      focus() {
        globalThis.document.activeElement = tab;
        tabs[0].props.onFocusin({ target: tab });
      }
    };
    vi.stubGlobal("document", {
      activeElement: null,
      querySelectorAll: (selector) => selector === "[data-vibe64-session-id]" ? [tab] : []
    });
    try {
      // 11 Dec 2026: created from the keyboard, the tooltip's one-second focus delay began with the placed focus; the
      // pointer then moved to New session, outside the panel, and the delay ended with the tab still focused, so its
      // details opened over Reload chat and stayed.
      expect(await focusCreatedVibe64SessionTab("session-1")).toBe(true);
      movePointer();
      leavePanel();
      requestOpen(0); // The placed focus's delay ends.
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(false);

      movePointer("session-1"); // The pointer moves onto the tab: its hover opens them.
      requestOpen(0);
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      app.unmount();
    }
  });

  it("keeps details closed with their button closed while the pointer stays on that tab", async () => {
    const { app, nodes, requestOpen, visible, movePointer } = mountSessionToolbars();
    try {
      const info = nodes.find((node) => node.props["aria-label"] === "Session info: Session session-1. Checking whether work is saved");
      info.props.onClick({ stopPropagation() {} });
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(true);
      info.props.onClick({ stopPropagation() {} });
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(false);
      requestOpen(0); // The hover delay that began when the pointer reached the tab ends after the click.
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(false);
      info.props.onClick({ stopPropagation() {} }); // The button itself still opens them.
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(true);
      info.props.onClick({ stopPropagation() {} });
      await VueRuntime.nextTick();
      movePointer("session-2"); // Moving to another tab lets a later hover open them again.
      requestOpen(0);
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(true);
    } finally {
      app.unmount();
    }
  });

  it("makes each tab's work-state icon the button that opens its info, with no separate info button", async () => {
    const { app, nodes, tooltips, visible, selectSession } = mountSessionToolbars();
    try {
      const name = "Session info: Session session-1. Checking whether work is saved";
      const stateButton = nodes.find((node) => node.props["aria-label"] === name);
      expect(stateButton?.type).toBe("button");
      expect(stateButton.props.class).toContain("studio-ai-sessions__repository-state--checking");
      expect(stateButton.props.title).toBe("Checking whether work is saved");
      expect(stateButton.props["aria-describedby"]).toBe(tooltips[0].props.id);
      expect(stateButton.props["aria-expanded"]).toBe(false);
      // Its icon is the work state's own, and no tab carries an info icon of its own.
      expect(nodes[nodes.indexOf(stateButton) + 1].props.icon).toBe("$pending");
      expect(nodes.some((node) => node.props.icon === "$info")).toBe(false);

      stateButton.props.onClick({ stopPropagation() {} });
      await VueRuntime.nextTick();
      expect(visible(0)).toBe(true);
      expect(stateButton.props["aria-expanded"]).toBe(true);
      expect(selectSession).not.toHaveBeenCalled();

      // Enter and Space stop at the icon, whose own click they make, so the tab's keys never select the session.
      for (const key of ["Enter", " "]) {
        const stopPropagation = vi.fn();
        stateButton.props.onKeydown({ key, stopPropagation });
        expect(stopPropagation).toHaveBeenCalledTimes(1);
      }
      const tabKey = vi.fn();
      stateButton.props.onKeydown({ key: "Tab", stopPropagation: tabKey });
      expect(tabKey).not.toHaveBeenCalled();
    } finally {
      app.unmount();
    }
  });

  it("does not share click suppression between project panels", () => {
    const first = createVibe64SessionTooltipState();
    const second = createVibe64SessionTooltipState();
    first.suppressedSessionId.value = "session-1";
    second.resumeHover();
    expect(first.suppressedSessionId.value).toBe("session-1");
    expect(second.suppressedSessionId.value).toBe("");
  });

  it("uses stable accessible pending feedback without a circular loader", async () => {
    const toolbar = await renderCreateButton({ iconOnly: true, running: true });
    const preview = await renderCreateButton({ running: true });

    for (const { html } of [toolbar, preview]) {
      expect(html).toContain('aria-busy="true"');
      expect(html).toContain('aria-label="Creating session…"');
      expect(html).toContain('title="Creating session…"');
      expect(html).toContain("disabled");
      expect(html).not.toContain("progressbar");
      expect(html).not.toContain("v-progress-circular");
    }
    expect(preview.html).toContain("Creating session…");
    expect(buttonSource).not.toContain(":loading=");
  });

  it("retains ordinary action names while idle", async () => {
    const toolbar = await renderCreateButton({ iconOnly: true });
    const preview = await renderCreateButton();

    expect(toolbar.html).toContain('aria-label="New session"');
    expect(toolbar.html).toContain('title="Create a new Vibe64 session"');
    expect(toolbar.html).not.toContain("aria-busy");
    expect(toolbar.html).not.toContain("disabled");
    expect(preview.html).toContain('aria-label="Create session"');
    expect(preview.html).toContain("Create session");
  });

  it("hides the toolbar plus at three sessions while keeping the standalone disabled reason", async () => {
    const reason = "Studio allows up to 3 open sessions. Archive one before creating another.";
    const button = await renderCreateButton({
      canCreate: false,
      iconOnly: true,
      title: reason
    });
    const toolbar = await renderToolbar({
      canCreate: false,
      createVisible: true,
      sessions: [1, 2, 3].map((id) => ({ sessionId: `session-${id}` })),
      title: reason
    });

    expect(button.html).toContain('aria-disabled="true"');
    expect(button.html).toContain(`aria-label="New session. ${reason}"`);
    expect(button.html).not.toContain(" disabled");
    expect(button.html).toContain(`title="${reason}"`);
    expect(button.html).not.toContain("aria-busy");
    expect(toolbar).not.toContain("New session");
    expect(toolbar.match(/data-vibe64-session-id=/g)).toHaveLength(3);
  });

  it.each([0, 1, 2])("keeps New session available with %i sessions", async (count) => {
    const toolbar = await renderToolbar({
      sessions: Array.from({ length: count }, (_, id) => ({ sessionId: `session-${id}` }))
    });

    expect(toolbar).toContain('aria-label="New session"');
  });

  it("omits the toolbar action when the server marks creation invisible", async () => {
    const toolbar = await renderToolbar({
      canCreate: false,
      createVisible: false,
      title: "This project shares one development database."
    });

    expect(toolbar).not.toContain('aria-label="New session"');
    expect(toolbar).not.toContain("This project shares one development database.");
  });

  it("uses the authoritative visibility projection at every create-session entry point", () => {
    const panelSource = fs.readFileSync(path.resolve(
      "src/components/studio/Vibe64SessionPanel.vue"
    ), "utf8");
    const autopilotSource = fs.readFileSync(path.resolve(
      "src/components/studio/vibe64-session/Vibe64AutopilotSessionHeader.vue"
    ), "utf8");
    const runtimeHostSource = fs.readFileSync(path.resolve(
      "src/composables/useVibe64SessionRuntimeHost.js"
    ), "utf8");

    expect(panelSource).toContain(
      ':create-visible="!emptyStateInitialLoading && toolbar.createSessionVisible"'
    );
    expect(panelSource).toContain('v-else-if="toolbar.createSessionVisible"');
    expect(panelSource).toContain('v-if="emptyStateInitialLoading"');
    expect(autopilotSource).toContain(
      ':create-visible="props.sessionToolbar.createSessionVisible === true"'
    );
    expect(runtimeHostSource).toContain(
      "createSessionRunning: props.sessionData.createSessionRunning"
    );
    expect(runtimeHostSource).toContain(
      "createSessionVisible: props.sessionData.createSessionVisible"
    );
    expect(buttonSource).toContain("min-height: 3rem");
    expect(buttonSource).toContain("min-width: 3rem");
    expect(buttonSource).toContain("prefers-reduced-motion: reduce");
  });
});

describe("session closure progress", () => {
  it.each([
    ["stopping", "Stopping preview, AI and tools (1/3)"],
    ["resources", "Archiving resources (2/3)"],
    ["source", "Archiving workspace and history (3/3)"]
  ])("shows the durable %s stage and elapsed time outside the truncated tab", async (phase, label) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-16T00:02:05Z"));
    try {
      const html = await renderToolbar({ sessions: [{
        sessionId: "closing-session", archiving: true,
        archiveStartedAt: "2026-09-16T00:00:00Z", archiveOperation: { phase }
      }] });
      expect(html).toContain('role="status"');
      expect(html).toContain(label);
      expect(html).toContain("2m 5s elapsed");
      expect(html).toContain("Completion has not been confirmed");
      expect(html).toContain("You can keep working in another session");
    } finally { vi.useRealTimers(); }
  });
  it("does not infer a stage before the server admits closure", async () => {
    const html = await renderToolbar({ sessions: [{ sessionId: "pending", archiving: true }] });
    expect(html).toContain("Waiting for the server to begin");
    expect(html).not.toContain("elapsed");
  });
  it("removes progress when no closure is active", async () => {
    expect(await renderToolbar()).not.toContain("archive-progress");
  });
});


describe("session toolbar archive and repository controls", () => {
  it.each([undefined, "working"])("retains original archive and repository controls for Working purpose %s", async purpose => {
    const html = await renderToolbar({
      createVisible: false, selectedSessionId: "work",
      sessions: [{ sessionId: "work", ...(purpose ? { purpose } : {}) }]
    });
    expect(html).toContain('aria-label="Archive session"');
    expect(html).toContain("studio-ai-sessions__repository-state");
    expect(html).toContain("Checking whether work is saved");
    expect(html).toContain("Session info: Session work. Checking whether work is saved");
  });

  it("greys the saved tick while the session's assistant is working, then shows it as saved", async () => {
    const savedSession = (agentThinking) => ({ sessionId: "work", agentThinking, repositoryWorkState: { state: "saved" } });
    const icon = (html) => html.match(/<button[^>]*studio-ai-sessions__repository-state[^>]*>/u)?.[0] || "";
    const provisional = "All work was saved at the last check; the assistant is still working";

    const working = await renderToolbar({ createVisible: false, sessions: [savedSession(true)] });
    expect(icon(working)).toContain("studio-ai-sessions__repository-state--saved");
    expect(icon(working)).toContain("studio-ai-sessions__repository-state--provisional");
    expect(icon(working)).toContain(`title="${provisional}"`);
    expect(working).toContain(`. ${provisional}.`);
    expect(working).toMatch(new RegExp(`<dd[^>]*>${provisional}</dd>`, "u"));
    expect(working).not.toContain("All work is saved");

    const finished = await renderToolbar({ createVisible: false, sessions: [savedSession(false)] });
    expect(icon(finished)).toContain("studio-ai-sessions__repository-state--saved");
    expect(icon(finished)).not.toContain("--provisional");
    expect(icon(finished)).toContain('title="All work is saved"');

    // Only the green tick is provisional; unsaved work stays red while the turn runs.
    const unsaved = await renderToolbar({ createVisible: false, sessions: [{
      sessionId: "work", agentThinking: true, repositoryWorkState: { changedCount: 2, state: "unsaved" }
    }] });
    expect(icon(unsaved)).toContain("studio-ai-sessions__repository-state--unsaved");
    expect(icon(unsaved)).not.toContain("--provisional");

    // The grey is the theme's disabled colour, which Vuetify sets per light and dark theme.
    const styles = toolbarDescriptor.styles.map((style) => style.content).join("\n");
    expect(styles).toMatch(/\.studio-ai-sessions__repository-state--saved\.studio-ai-sessions__repository-state--provisional\s*\{\s*color: rgba\(var\(--v-theme-on-surface\), var\(--v-disabled-opacity\)\);/u);
  });

  it("says why the repository needs help and what to do next, on the icon, the tab name and its info", async () => {
    const message = "2 files need review before this session can update: package-lock.json, package.json. Resolve them manually or with AI, then use Review resolved conflicts to apply Update. Fix it with AI can help with the repair.";
    const next = "Resolve the listed files yourself, in Main chat or with Fix it with AI, then choose Review resolved conflicts on the Update notice.";
    const repositoryWorkState = sessionRepositoryWorkState({
      unsaved: false,
      updateOperation: { code: "vibe64_session_update_conflict", conflictRecovery: { reviewId: "review-1" }, error: message, status: "failed" }
    });
    const html = await renderToolbar({
      createVisible: false, selectedSessionId: "work", showRepositoryProblem: vi.fn(),
      sessions: [{ sessionId: "work", repositoryWorkState }]
    });
    const icon = html.match(/<button[^>]*studio-ai-sessions__repository-state[^>]*>/u)?.[0] || "";
    expect(icon).toContain("studio-ai-sessions__repository-state--needs_help");
    expect(icon).toContain(`title="Repository needs help: ${message} ${next}"`);
    expect(html).toContain(`aria-label="Session work. Repository needs help: ${message} ${next}"`);
    const fact = (label, value) => new RegExp(`<dt[^>]*>${label}</dt><dd[^>]*>${value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}</dd>`, "u");
    expect(html).toMatch(fact("Work", "Repository needs help"));
    expect(html).toMatch(fact("Why", message));
    expect(html).toMatch(fact("Next", next));
    // Every device reads the same facts through the tab's work-state icon; the notice can be shown again from there.
    expect(html).toContain("Show Update notice");

    const unselected = await renderToolbar({
      createVisible: false, selectedSessionId: "other", showRepositoryProblem: vi.fn(),
      sessions: [{ sessionId: "work", repositoryWorkState }, { sessionId: "other" }]
    });
    expect(unselected).toMatch(fact("Why", message));
    expect(unselected).not.toContain("Show Update notice");
  });
});

describe("session toolbar Save target", () => {
  const project = { repository: { defaultBranch: "main", github: { fullName: "example-owner/example-app" }, mode: "github" }, repositoryMode: "github" };
  const fact = (label) => new RegExp(`<dt[^>]*>${label}</dt><dd[^>]*>([\\s\\S]*?)</dd>`, "u");
  const savesTo = (html) => (html.match(fact("Saves to"))?.[1] || "").replace(/<[^>]+>/gu, "");
  const renderTarget = (destination, projectContext = project) => renderToolbar({
    createVisible: false, projectContext, selectedSessionId: "work",
    sessions: [{
      metadata: { branch: "vibe64/work" }, sessionId: "work",
      repositoryWorkState: sessionRepositoryWorkState({ checkedAt: "now", destination, unsaved: false })
    }]
  });

  it("always names where Save goes, plainly when it is the project's main branch", async () => {
    const html = await renderTarget({ branch: "main", mode: "github", repository: "example-owner/example-app", sessionId: "work" });
    expect(savesTo(html)).toBe("example-owner/example-app · main");
    expect(html).toContain("vibe64-save-target__branch");
    expect(html).not.toContain("vibe64-save-target--off-main");
    expect(html).not.toContain("not main");
    // The session's own working branch keeps its row under a name that tells the two apart.
    expect(html).toMatch(/<dt[^>]*>Session branch<\/dt><dd[^>]*>vibe64\/work<\/dd>/u);
  });

  it("highlights a branch other than the project's main branch", async () => {
    const html = await renderTarget({ branch: "example-feature", mode: "github", repository: "example-owner/example-app", sessionId: "work" });
    expect(savesTo(html)).toBe("example-owner/example-app · example-feature (not main)");
    expect(html).toMatch(/class="vibe64-save-target vibe64-save-target--off-main"/u);
    // The highlight is the theme's warning colour and its on-colour, defined for light and dark.
    const styles = fs.readFileSync(path.resolve("src/components/studio/vibe64-session/Vibe64SessionSaveTarget.vue"), "utf8");
    expect(styles).toMatch(/\.vibe64-save-target--off-main \.vibe64-save-target__branch\s*\{\s*background: rgb\(var\(--v-theme-warning\)\);\s*border-color: transparent;\s*color: rgb\(var\(--v-theme-on-warning\)\);/u);
  });

  it("shows a local project folder as the project's own repository, never its path", async () => {
    const html = await renderTarget(
      { branch: "main", mode: "local_source", repository: "/home/example/projects/example-app", sessionId: "work" },
      { repository: { defaultBranch: "main", mode: "local_source" }, repositoryMode: "local_source" }
    );
    expect(savesTo(html)).toBe("Project repository · main");
    expect(html).not.toContain("/home/example/projects");
  });

  it("names a URL's repository in short form without its credentials", async () => {
    const html = await renderTarget({
      branch: "main", mode: "github", sessionId: "work",
      repository: "https://x-access-token:example-secret@github.com/example-owner/example-app.git?token=example-hidden"
    });
    expect(savesTo(html)).toBe("example-owner/example-app · main");
    expect(html).not.toContain("example-secret");
    expect(html).not.toContain("example-hidden");
    expect(html).not.toContain("x-access-token");
  });

  it("keeps the row while the server has not resolved the destination yet", async () => {
    const html = await renderToolbar({ createVisible: false, projectContext: project, sessions: [{ sessionId: "work" }] });
    expect(html).toMatch(/<dt[^>]*>Saves to<\/dt><dd[^>]*>Checking…<\/dd>/u);
  });
});
