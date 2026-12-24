import fs from "node:fs";
import path from "node:path";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as VueRuntime from "vue";
import {
  createRenderer,
  defineComponent,
  h,
  nextTick,
  ref,
  ssrContextKey
} from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vuetify/components/VBtn", () => ({
  VBtn: passthroughComponent("button")
}));

vi.mock("vuetify/components/VChip", () => ({
  VChip: passthroughComponent("span")
}));

vi.mock("vuetify/components/VSheet", () => ({
  VSheet: passthroughComponent("section")
}));

vi.mock("@/components/studio/StudioErrorNotice.vue", () => ({
  default: defineComponent({
    props: { error: { default: "", type: String }, title: { default: "", type: String } },
    render() {
      return h("error-notice", { error: this.error, title: this.title });
    }
  })
}));

import Vibe64TerminalSurface from "../../src/components/studio/Vibe64TerminalSurface.vue";

const surfacePath = path.resolve("src/components/studio/Vibe64TerminalSurface.vue");
const { descriptor } = parse(fs.readFileSync(surfacePath, "utf8"), {
  filename: surfacePath
});
const surfaceScript = compileScript(descriptor, { id: "vibe64-terminal-surface-test" });
const surfaceTemplate = compile(descriptor.template.content, {
  bindingMetadata: surfaceScript.bindings,
  mode: "function",
  prefixIdentifiers: true
});
Vibe64TerminalSurface.render = new Function("Vue", surfaceTemplate.code)(VueRuntime);

function passthroughComponent(element) {
  return defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs, slots }) {
      return () => h(element, attrs, slots.default?.());
    }
  });
}

function testRenderer() {
  return createRenderer({
    createComment: (text) => ({ style: {}, text, type: "comment" }),
    createElement: (type) => ({
      children: [],
      focus: vi.fn(),
      parent: null,
      props: {},
      style: {},
      type
    }),
    createText: (text) => ({ style: {}, text, type: "text" }),
    insert(child, parent, anchor = null) {
      child.parent = parent;
      const index = anchor ? parent.children.indexOf(anchor) : -1;
      if (index < 0) {
        parent.children.push(child);
      } else {
        parent.children.splice(index, 0, child);
      }
    },
    nextSibling(node) {
      const index = node.parent?.children?.indexOf(node) ?? -1;
      return index >= 0 ? node.parent.children[index + 1] || null : null;
    },
    parentNode: (node) => node.parent,
    patchProp(element, key, _previous, value) {
      element.props[key] = value;
    },
    remove(child) {
      const index = child.parent?.children?.indexOf(child) ?? -1;
      if (index >= 0) {
        child.parent.children.splice(index, 1);
      }
    },
    setElementText(element, text) {
      element.text = text;
    },
    setText(node, text) {
      node.text = text;
    }
  });
}

// Every app a test mounts is unmounted after it, passing or failing; a test's own unmount stays harmless.
const mountedApps = [];
function unmountAfterTest(app) {
  const unmount = app.unmount.bind(app);
  let unmounted = false;
  app.unmount = () => {
    if (unmounted) return;
    unmounted = true;
    unmount();
  };
  mountedApps.push(app);
  return app;
}
afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
});

function mountSurface(component, container) {
  const app = unmountAfterTest(testRenderer().createApp(component));
  app.component("VBtn", passthroughComponent("button"));
  app.component("VChip", passthroughComponent("span"));
  app.component("VSheet", passthroughComponent("section"));
  app.provide(ssrContextKey, { modules: new Set() });
  return { app, surface: app.mount(container) };
}

function findNode(root, predicate) {
  if (predicate(root)) {
    return root;
  }
  for (const child of root.children || []) {
    const match = findNode(child, predicate);
    if (match) {
      return match;
    }
  }
  return null;
}

function findNodes(root, predicate, matches = []) {
  if (predicate(root)) {
    matches.push(root);
  }
  for (const child of root.children || []) {
    findNodes(child, predicate, matches);
  }
  return matches;
}

function nodeText(node) {
  return [node.text || "", ...(node.children || []).map(nodeText)].join("");
}

describe("Vibe64TerminalSurface", () => {
  it("renders a compact stage, status, and projected output line by default", () => {
    const container = { children: [], parent: null, type: "root" };
    const Root = defineComponent({
      render: () => h(Vibe64TerminalSurface, {
        output: "Preparing\nDownloaded 10%\rDownloaded 90%\r",
        stage: "Installing",
        status: "running",
        title: "Preview terminal"
      })
    });
    const { app } = mountSurface(Root, container);

    const summary = findNode(container, (node) => (
      String(node.props?.class || "").includes("vibe64-terminal-surface__summary")
    ));
    const toggle = findNode(container, (node) => node.type === "button" && nodeText(node) === "Expand");

    expect(summary).toBeTruthy();
    expect(nodeText(summary)).toContain("Installing");
    expect(nodeText(summary)).toContain("Downloaded 90%");
    expect(nodeText(container)).toContain("running");
    expect(toggle.props["aria-expanded"]).toBe("false");
    const body = findNode(container, (node) => String(node.props?.class || "").includes("vibe64-terminal-surface__body"));
    expect(toggle.props["aria-controls"]).toBe(body.props.id);
    expect(body.style.display).toBe("none");
    // Outside the phone's full-screen takeover it is a named region, not a modal dialog.
    const region = findNode(container, (node) => node.props?.role === "region");
    expect(region.props["aria-label"]).toBe("Preview terminal");
    expect(region.props["aria-modal"]).toBeUndefined();
    app.unmount();
  });

  it("keeps its body mounted and restores toggle focus when collapsed", async () => {
    const expanded = ref(true);
    const container = { children: [], parent: null, type: "root" };
    const Root = defineComponent({
      setup() {
        return () => h(Vibe64TerminalSurface, {
          expanded: expanded.value,
          onToggleExpanded: () => {
            expanded.value = !expanded.value;
          },
          output: "Ready",
          title: "Codex terminal"
        });
      }
    });
    const { app } = mountSurface(Root, container);
    const body = findNode(container, (node) => (
      String(node.props?.class || "").includes("vibe64-terminal-surface__body")
    ));
    const toggle = findNode(container, (node) => node.type === "button" && nodeText(node) === "Collapse");

    toggle.props.onClick();
    await nextTick();
    await nextTick();

    const collapsedBody = findNode(container, (node) => node.props?.id === body.props.id);
    expect(collapsedBody).toBe(body);
    expect(body.style.display).toBe("none");
    expect(toggle.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(nodeText(toggle)).toBe("Expand");
    app.unmount();
  });

  it("keeps a non-collapsible log visible without an unavailable Expand action", () => {
    const container = { children: [], parent: null, type: "root" };
    const Root = defineComponent({
      render: () => h(Vibe64TerminalSurface, {
        bodyMode: "log",
        collapsible: false,
        expanded: false,
        output: "Recorded output",
        status: "Recorded",
        title: "Release logs"
      })
    });
    const { app } = mountSurface(Root, container);

    const body = findNode(container, (node) => (
      String(node.props?.class || "").includes("vibe64-terminal-surface__body")
    ));
    const expand = findNode(container, (node) => node.type === "button" && nodeText(node) === "Expand");

    expect(body).toBeTruthy();
    expect(body.style.display).not.toBe("none");
    expect(nodeText(body)).toContain("Recorded output");
    expect(expand).toBeNull();
    app.unmount();
  });

  it("keeps a failure behind an inline disclosure that names, opens and closes its details", async () => {
    const retries = [];
    const container = { children: [], parent: null, type: "root" };
    const Root = defineComponent({
      render: () => h(Vibe64TerminalSurface, {
        error: "Port 3000 is already in use.",
        expanded: true,
        onRetry: () => retries.push("retry"),
        output: "Starting",
        retryable: true,
        title: "Preview terminal"
      })
    });
    const { app } = mountSurface(Root, container);
    const toggle = () => findNode(container, (node) => (
      String(node.props?.class || "").includes("vibe64-terminal-surface__error-toggle")
    ));
    const details = () => findNode(container, (node) => node.props?.id === toggle().props["aria-controls"]);

    // Screen readers hear the failure at once; the details wait behind their button.
    const alert = findNode(container, (node) => node.props?.role === "alert");
    expect(nodeText(alert).trim()).toBe("Terminal needs attention. Port 3000 is already in use.");
    expect(toggle().props).toMatchObject({
      "aria-expanded": "false", "aria-label": "Show terminal error details", color: "error", icon: "$error"
    });
    expect(details().style.display).toBe("none");
    expect(findNode(details(), (node) => node.type === "error-notice").props.error).toBe("Port 3000 is already in use.");
    // The details sit beside the terminal, never over its stage.
    const stage = findNode(container, (node) => String(node.props?.class || "").includes("vibe64-terminal-surface__stage"));
    expect(findNode(stage, (node) => node.type === "error-notice")).toBeNull();

    toggle().props.onClick();
    await nextTick();
    expect(toggle().props["aria-expanded"]).toBe("true");
    expect(toggle().props["aria-label"]).toBe("Hide terminal error details");
    expect(details().style.display).not.toBe("none");

    findNode(container, (node) => node.type === "button" && nodeText(node) === "Retry").props.onClick();
    await nextTick();
    expect(retries).toEqual(["retry"]);
    expect(toggle().props["aria-expanded"]).toBe("false");
    expect(details().style.display).toBe("none");
    app.unmount();
  });

  it("opens a failure's details at once when its owner asks", () => {
    const container = { children: [], parent: null, type: "root" };
    const Root = defineComponent({
      render: () => h(Vibe64TerminalSurface, { error: "Sign-in failed.", openErrorDetails: true, title: "Sign in" })
    });
    const { app } = mountSurface(Root, container);
    const toggle = findNode(container, (node) => String(node.props?.class || "").includes("vibe64-terminal-surface__error-toggle"));
    expect(toggle.props["aria-expanded"]).toBe("true");
    expect(findNode(container, (node) => node.props?.id === toggle.props["aria-controls"]).style.display).not.toBe("none");
    app.unmount();
  });

  it("shows bounded operation output as a read-only log, and a live terminal with its mount and footer", () => {
    const render = (props) => {
      const container = { children: [], parent: null, type: "root" };
      const { app } = mountSurface(defineComponent({ render: () => h(Vibe64TerminalSurface, props) }), container);
      return { app, container };
    };
    const log = render({ bodyMode: "log", collapsible: false, output: "Built in 2 s", status: "Done", title: "Build" });
    const pre = findNode(log.container, (node) => node.props?.role === "log");
    expect(pre.type).toBe("pre");
    expect(pre.props).toMatchObject({ "aria-label": "Build output", "aria-live": "off" });
    expect(nodeText(pre)).toBe("Built in 2 s");
    expect(findNode(log.container, (node) => String(node.props?.class || "").includes("vibe64-terminal-surface__mount"))).toBeNull();
    expect(findNode(log.container, (node) => node.type === "footer")).toBeNull();
    expect(nodeText(findNode(log.container, (node) => node.props?.role === "status"))).toContain("Done");
    log.app.unmount();

    const live = render({ bodyMode: "terminal", expanded: true, output: "Ready", status: "running", title: "Preview terminal" });
    expect(findNode(live.container, (node) => node.props?.role === "log")).toBeNull();
    expect(findNode(live.container, (node) => String(node.props?.class || "").includes("vibe64-terminal-surface__mount"))).not.toBeNull();
    expect(nodeText(findNode(live.container, (node) => node.type === "footer"))).toContain("No command running.");
    live.app.unmount();
  });

  it("shows expanded terminal status once in the footer", () => {
    const container = { children: [], parent: null, type: "root" };
    const Root = defineComponent({
      render: () => h(Vibe64TerminalSurface, {
        bodyMode: "terminal",
        expanded: true,
        output: "Ready",
        status: "running",
        title: "Preview terminal"
      })
    });
    const { app } = mountSurface(Root, container);

    const statusNodes = findNodes(container, (node) => node.text === "running");
    expect(statusNodes).toHaveLength(1);
    app.unmount();
  });

  it("forwards owner placement attributes through its Teleport root", () => {
    const container = { children: [], parent: null, type: "root" };
    const Root = defineComponent({
      render: () => h(Vibe64TerminalSurface, {
        class: "owner-terminal-dock",
        style: { marginTop: "12px" },
        title: "Preview terminal"
      })
    });
    const { app } = mountSurface(Root, container);
    const surface = findNode(container, (node) => (
      String(node.props?.class || "").includes("vibe64-terminal-surface")
    ));

    expect(String(surface.props.class)).toContain("owner-terminal-dock");
    expect(surface.props.style).toMatchObject({ marginTop: "12px" });
    app.unmount();
  });
});
