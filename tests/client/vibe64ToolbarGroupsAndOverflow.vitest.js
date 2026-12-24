import fs from "node:fs";
import path from "node:path";
import { createRenderer, defineComponent, h, nextTick, ref, ssrContextKey } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compileClientRender } from "./helpers/compiledComponent.js";
import PreviewAddressBar from "../../src/components/studio/Vibe64PreviewAddressBar.vue";
import {
  SESSION_HEADER_ACTION_PRIORITY,
  splitVibe64SessionHeader,
  splitVibe64SessionHeaderActions,
  vibe64SessionHeaderStatusWidth,
  vibe64SessionNameStripWidth
} from "../../src/lib/vibe64SessionToolbarVisibility.js";

const root = path.resolve(import.meta.dirname, "../..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const ALL = ["prepare-workspace", "pull-request", "pin", "renew", "temporary-ai"];

// The address bar compiled from its own file and drawn over a Preview surface that answers as the real one does.
const addressBarFile = path.join(root, "src/components/studio/Vibe64PreviewAddressBar.vue");
compileClientRender(PreviewAddressBar, addressBarFile, "vibe64-preview-address-bar-test");

const mountedApps = [];
afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
});

function mountAddressBar() {
  const surface = {
    copyPreviewUrl: vi.fn(), goPreviewBack: vi.fn(), openAction: vi.fn(), previewAddressBlur: vi.fn(), previewAddressFocus: vi.fn(),
    reloadPreview: vi.fn(), resetPreviewAddressDraft: vi.fn(), resumePreview: vi.fn(), submitPreviewAddress: vi.fn(),
    suspendPreview: vi.fn(), togglePreviewPick: vi.fn(),
    launchActions: ref([{ id: "open-app", label: "Open in new tab", href: "http://127.0.0.1:3000/" }]),
    previewAddressDraft: ref("/"), previewAddressError: ref(""), previewBackAvailable: ref(true), previewBaseUrl: ref("http://127.0.0.1:3000"),
    previewDisplayedAddress: ref("/"), previewPickAvailable: ref(true), previewPickBusy: ref(false), previewPicking: ref(false),
    previewSuspended: ref(false)
  };
  const element = (type) => ({ type, props: {}, children: [], parent: null, addEventListener() {}, removeEventListener() {} });
  const renderer = createRenderer({
    createComment: (text) => ({ ...element("comment"), text }),
    createElement: element,
    createText: (text) => ({ ...element("text"), text }),
    insert(child, parent, anchor = null) {
      child.parent = parent;
      const index = anchor ? parent.children.indexOf(anchor) : -1;
      parent.children.splice(index < 0 ? parent.children.length : index, 0, child);
    },
    nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
    parentNode: (node) => node.parent,
    patchProp(node, key, _previous, value) { node.props[key] = value; },
    remove(child) {
      child.parent?.children.splice(child.parent.children.indexOf(child), 1);
      child.parent = null;
    },
    setElementText(node, text) { node.children = [{ ...element("text"), text }]; },
    setText(node, text) { node.text = text; }
  });
  const app = renderer.createApp({ render: () => h(PreviewAddressBar, { surface }) });
  app.component("VBtn", defineComponent({ inheritAttrs: false, setup: (_props, { attrs }) => () => h("button", attrs) }));
  app.provide(ssrContextKey, { modules: new Set() });
  const host = element("root");
  app.mount(host);
  mountedApps.push(app);
  const all = (node) => [node, ...node.children.flatMap(all)];
  const buttons = () => all(host).filter((node) => node.type === "button");
  return {
    surface,
    form: () => all(host).find((node) => node.type === "form"),
    input: () => all(host).find((node) => node.type === "input"),
    buttons: () => buttons().map((node) => [node.props["aria-label"] || node.props.title, node.props.icon]),
    drawn: () => all(host).map((node) => JSON.stringify(node.props) + (node.text || "")).join(" "),
    pressButton: (name) => buttons().find((node) => (node.props["aria-label"] || node.props.title) === name).props.onClick({ preventDefault() {} })
  };
}

describe("session header priority overflow", () => {
  it("keeps Save out of the list so it never moves into Session actions", () => {
    expect(SESSION_HEADER_ACTION_PRIORITY).toEqual(["temporary-ai", "renew", "pin", "pull-request", "prepare-workspace"]);
    expect(SESSION_HEADER_ACTION_PRIORITY).not.toContain("save");
  });

  it("moves Prepare workspace first and Temporary AI last", () => {
    expect(splitVibe64SessionHeaderActions(ALL, Infinity)).toEqual({ inline: SESSION_HEADER_ACTION_PRIORITY, overflow: [] });
    expect(splitVibe64SessionHeaderActions(ALL, 4)).toEqual({
      inline: ["temporary-ai", "renew", "pin", "pull-request"], overflow: ["prepare-workspace"]
    });
    expect(splitVibe64SessionHeaderActions(ALL, 2)).toEqual({
      inline: ["temporary-ai", "renew"], overflow: ["pin", "pull-request", "prepare-workspace"]
    });
    expect(splitVibe64SessionHeaderActions(ALL, 0)).toEqual({ inline: [], overflow: SESSION_HEADER_ACTION_PRIORITY });
    expect(splitVibe64SessionHeaderActions(ALL, -3).inline).toEqual([]);
  });

  it("skips unavailable actions without changing the order", () => {
    expect(splitVibe64SessionHeaderActions(["prepare-workspace", "temporary-ai", "pin"], 2)).toEqual({
      inline: ["temporary-ai", "pin"], overflow: ["prepare-workspace"]
    });
  });

  it("renders Save outside the overflowing actions and each action once per place", () => {
    const view = read("src/components/studio/vibe64-session/Vibe64AutopilotSessionHeader.vue");
    const header = view.slice(view.indexOf('<header ref="sessionHeader"'), view.indexOf("</header>"));
    const menu = header.slice(header.indexOf("<v-menu"), header.indexOf("</v-menu>"));
    expect(header.indexOf('data-vibe64-guide="save"')).toBeLessThan(header.indexOf("studio-autopilot__header-actions"));
    expect(menu).not.toContain('data-vibe64-guide="save"');
    for (const id of SESSION_HEADER_ACTION_PRIORITY) {
      expect(header).toContain(`headerActions.inline.includes('${id}')`);
      expect(menu).toContain(`headerActions.overflow.includes('${id}')`);
    }
    expect(view).not.toContain("header-actions--compact");
    expect(view).not.toContain("--session-action-size");
  });
});

describe("session name strip room", () => {
  const element = (classes, offsetWidth, label) => ({
    classList: { contains: (name) => classes.includes(name) },
    offsetWidth,
    querySelector: () => label
  });

  it("counts chips at their full label width up to the max and every other strip element", () => {
    const chip = element(["studio-ai-sessions__tab"], 100, { clientWidth: 40, scrollWidth: 90 });
    const longChip = element(["studio-ai-sessions__tab"], 200, { clientWidth: 150, scrollWidth: 400 });
    const newSession = element(["studio-ai-sessions__create-button"], 28, null);
    expect(vibe64SessionNameStripWidth([chip, longChip, newSession], 240)).toBe((150 + 6) + (240 + 6) + (28 + 6));
    expect(vibe64SessionNameStripWidth(undefined, 240)).toBe(0);
  });

  it("counts chips with their labels cut to a readable few letters, and shorter labels whole", () => {
    const chip = element(["studio-ai-sessions__tab"], 100, { clientWidth: 40, scrollWidth: 90 });
    const shortChip = element(["studio-ai-sessions__tab"], 80, { clientWidth: 30, scrollWidth: 30 });
    expect(vibe64SessionNameStripWidth([chip, shortChip], 240, 48)).toBe((60 + 48 + 6) + (50 + 30 + 6));
  });

  it("measures the whole strip and leaves Save its state colour", () => {
    const view = read("src/components/studio/vibe64-session/Vibe64AutopilotSessionHeader.vue");
    expect(view).toContain('vibe64SessionNameStripWidth(header.querySelector(".studio-ai-sessions__tabs")?.children');
    // Save's own rule sets no colour (whatever the stylesheet's spacing); its grey is the one that gives way to the state colours.
    const saveRule = view.match(/^\.studio-autopilot__save-work\s*\{[^}]*\}/mu)?.[0] || "";
    expect(saveRule).not.toBe("");
    expect(saveRule).not.toMatch(/(?<![-\w])color\s*:/u);
    expect(view).toMatch(/\.studio-autopilot__save-work:not\(\.text-error\):not\(\.text-warning\)\s*\{/u);
  });
});

describe("session header status chips", () => {
  const ACTION = 42;
  // Names: 600 px at full length, 200 px at their readable smallest. Each status chip: 100 px whole. The header keeps
  // one today (messages waiting for approval); the rule holds for any number, so the test gives it two.
  const layout = (room, actions = ALL) => splitVibe64SessionHeader({
    actionWidth: ACTION,
    actions,
    names: 600,
    namesMinimum: 200,
    room,
    statuses: ["approvals", "another-status"].map((id) => ({ id, width: 100 }))
  });

  it("keeps every status chip and action in the header while all fit at full width", () => {
    expect(layout(600 + 200 + 5 * ACTION)).toEqual({
      actions: { inline: SESSION_HEADER_ACTION_PRIORITY, overflow: [] },
      statuses: { inline: ["approvals", "another-status"], overflow: [] }
    });
  });

  it("keeps the status chips whole while each fits beside the names at their smallest and Session actions", () => {
    // 200 + 42 + 2 × 100 = 442: both stay whole, the names give way, and every action waits in Session actions.
    expect(layout(442)).toEqual({
      actions: { inline: [], overflow: SESSION_HEADER_ACTION_PRIORITY },
      statuses: { inline: ["approvals", "another-status"], overflow: [] }
    });
    // One pixel less and the last status chip waits in Session actions too.
    expect(layout(441).statuses).toEqual({ inline: ["approvals"], overflow: ["another-status"] });
    expect(layout(200 + ACTION + 99).statuses).toEqual({ inline: [], overflow: ["approvals", "another-status"] });
  });

  it("keeps actions in priority order beside the full names and the kept chips", () => {
    // 600 + 200 = 800 for names and chips, then Session actions and two actions.
    expect(layout(800 + 3 * ACTION)).toEqual({
      actions: { inline: ["temporary-ai", "renew"], overflow: ["pin", "pull-request", "prepare-workspace"] },
      statuses: { inline: ["approvals", "another-status"], overflow: [] }
    });
  });

  it("keeps every status chip when no action is available and all fit", () => {
    expect(layout(800, [])).toEqual({
      actions: { inline: [], overflow: [] },
      statuses: { inline: ["approvals", "another-status"], overflow: [] }
    });
  });

  it("measures a chip with its whole label, however short its label is drawn", () => {
    const chip = { offsetWidth: 150, querySelector: () => ({ clientWidth: 60, scrollWidth: 120 }) };
    expect(vibe64SessionHeaderStatusWidth(chip)).toBe(150 - 60 + 120 + 2);
  });
});

describe("Preview address bar groups", () => {
  const addressBar = read("src/components/studio/Vibe64PreviewAddressBar.vue");
  const toolbar = read("src/components/studio/Vibe64OutputToolbar.vue");
  const controls = `${addressBar}\n${toolbar}`;
  const serverStart = toolbar.indexOf('aria-label="Preview server"');
  const server = toolbar.slice(serverStart, toolbar.indexOf("embeddedManualStartButtonVisible", serverStart));

  it("keeps back, address, reload, pick, pause, copy and open in a new tab in the client group, as drawn", async () => {
    const bar = mountAddressBar();
    expect(bar.form().props["aria-label"]).toBe("Preview page");
    expect(bar.input().props["aria-label"]).toBe("Preview URL");
    expect(bar.buttons()).toEqual([
      ["Go back in preview", "$arrowBack"], ["Reload preview", "$refresh"], ["Pick element", "$adsClick"],
      ["Suspend preview", "$pause"], ["Copy preview URL", "$contentCopy"], ["Open in new tab", "$openInNew"]
    ]);
    // None of the server's controls sits in this group.
    for (const marker of ["status-dot", "Show run output", "Stop preview", "Restart"]) {
      expect(bar.drawn(), marker).not.toContain(marker);
    }
    bar.surface.previewSuspended.value = true;
    await nextTick();
    expect(bar.buttons()[3]).toEqual(["Resume preview", "$play"]);
    // Pressing a button reaches the Preview's own action.
    bar.pressButton("Reload preview");
    bar.pressButton("Copy preview URL");
    bar.pressButton("Open in new tab");
    expect([bar.surface.reloadPreview, bar.surface.copyPreviewUrl].map((action) => action.mock.calls.length)).toEqual([1, 1]);
    expect(bar.surface.openAction).toHaveBeenCalledWith(bar.surface.launchActions.value[0]);
  });

  it("keeps the status dot, run output, stop and restart in the server group", () => {
    expect(server).toContain('role="group"');
    const order = ["vibe64-launch-controls__status-dot", "Show run output", "Stop preview", "Restart preview"].map((marker) => server.indexOf(marker));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(server).toContain('v-for="action in previewNavVisible ? [] : launchActions"');
  });

  it("uses light outline icons in the address bar", () => {
    expect(controls).not.toMatch(/\$pauseCircle|\$powerSettingsNew|icon="\$stop"/u);
    expect(controls).toContain(":icon=\"previewSuspended ? '$play' : '$pause'\"");
    expect(controls).toContain('icon="$stopCircle"');
  });
});
