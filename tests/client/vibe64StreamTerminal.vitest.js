import fs from "node:fs";
import path from "node:path";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as VueRuntime from "vue";
import { createRenderer, defineComponent, h, nextTick, ssrContextKey } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const terminalMocks = vi.hoisted(() => {
  class FakeTerminal {
    static instances = [];

    constructor(options = {}) {
      this.buffer = { active: { baseY: 0, viewportY: 0 } };
      this.cols = 93;
      this.dataHandler = null;
      this.options = options;
      this.resets = 0;
      this.rows = 28;
      this.scrollHandler = null;
      this.scrolledToBottom = 0;
      this.writes = [];
      FakeTerminal.instances.push(this);
    }

    dispose() {}
    focus() {}
    hasSelection() {
      return false;
    }
    loadAddon() {}
    onData(handler) {
      this.dataHandler = handler;
      return { dispose: () => { this.dataHandler = null; } };
    }
    onScroll(handler) {
      this.scrollHandler = handler;
      return { dispose: () => { this.scrollHandler = null; } };
    }
    onSelectionChange() {
      return { dispose() {} };
    }
    open() {}
    refresh() {}
    reset() {
      this.resets += 1;
      this.writes = [];
    }
    scrollTo(viewportY) {
      this.buffer.active.viewportY = viewportY;
      this.scrollHandler?.(viewportY);
    }
    scrollToBottom() {
      this.scrolledToBottom += 1;
      this.scrollTo(this.buffer.active.baseY);
    }
    write(chunk, callback) {
      this.writes.push(chunk);
      callback?.();
    }
  }

  class FakeFitAddon {
    fit() {}
  }

  return {
    connections: [],
    FakeFitAddon,
    FakeTerminal,
    loadXtermModules: vi.fn()
  };
});

vi.mock("@/lib/xtermModuleLoader.js", () => ({
  loadXtermModules: terminalMocks.loadXtermModules
}));

// The real display, with every connection call it makes recorded.
vi.mock("@/composables/useVibe64TerminalDisplay.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    useVibe64TerminalDisplay(options) {
      const connection = Object.fromEntries(Object.entries(options.connection).map(([name, method]) => (
        [name, vi.fn(method)]
      )));
      terminalMocks.connections.push({ connection, readOnly: options.readOnly });
      return actual.useVibe64TerminalDisplay({ ...options, connection });
    }
  };
});

import Vibe64StreamTerminal from "../../src/components/studio/Vibe64StreamTerminal.vue";

const componentPath = path.resolve("src/components/studio/Vibe64StreamTerminal.vue");
const { descriptor } = parse(fs.readFileSync(componentPath, "utf8"), { filename: componentPath });
const componentScript = compileScript(descriptor, { id: "vibe64-stream-terminal-test" });
const componentTemplate = compile(descriptor.template.content, {
  bindingMetadata: componentScript.bindings,
  mode: "function",
  prefixIdentifiers: true
});
Vibe64StreamTerminal.render = new Function("Vue", componentTemplate.code)(VueRuntime);

function testRenderer() {
  return createRenderer({
    createComment: (text) => ({ style: {}, text, type: "comment" }),
    createElement: (type) => ({
      addEventListener: vi.fn(),
      children: [],
      contains: () => false,
      parent: null,
      props: {},
      removeEventListener: vi.fn(),
      replaceChildren() {},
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

const mountedApps = [];

async function mountStreamTerminal(props = {}) {
  const followChanges = [];
  let exposed = null;
  const container = { children: [], parent: null, type: "root" };
  const app = testRenderer().createApp(defineComponent({
    render: () => h(Vibe64StreamTerminal, {
      ...props,
      onFollowChange: (following) => followChanges.push(following),
      ref: (instance) => {
        exposed = instance;
      }
    })
  }));
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount(container);
  mountedApps.push(app);
  await vi.waitFor(() => expect(terminalMocks.FakeTerminal.instances).toHaveLength(1));
  return {
    connection: terminalMocks.connections.at(-1),
    container,
    followChanges,
    terminal: terminalMocks.FakeTerminal.instances[0],
    stream: exposed
  };
}

describe("Vibe64StreamTerminal", () => {
  let originalWebSocket;
  let originalWindow;

  beforeEach(() => {
    originalWebSocket = globalThis.WebSocket;
    originalWindow = globalThis.window;
    terminalMocks.connections.length = 0;
    terminalMocks.FakeTerminal.instances.length = 0;
    terminalMocks.loadXtermModules.mockReset();
    terminalMocks.loadXtermModules.mockResolvedValue({
      FitAddon: terminalMocks.FakeFitAddon,
      Terminal: terminalMocks.FakeTerminal
    });
    globalThis.WebSocket = class {
      constructor() {
        throw new Error("A stream terminal opens no socket.");
      }
    };
    globalThis.window = {
      addEventListener() {},
      clearTimeout: globalThis.clearTimeout,
      removeEventListener() {},
      setTimeout: globalThis.setTimeout
    };
  });

  afterEach(() => {
    for (const app of mountedApps.splice(0)) {
      app.unmount();
    }
    globalThis.WebSocket = originalWebSocket;
    globalThis.window = originalWindow;
  });

  it("is a focusable, labelled log with its own scrollback", async () => {
    const { container, terminal } = await mountStreamTerminal({ ariaLabel: "Test output" });
    const root = container.children[0];

    expect(root.props.role).toBe("log");
    expect(root.props["aria-label"]).toBe("Test output");
    expect(root.props.tabindex).toBe("0");
    expect(terminal.options.scrollback).toBe(5000);
  });

  it("takes a caller's scrollback", async () => {
    const { terminal } = await mountStreamTerminal({ scrollback: 1200 });

    expect(terminal.options.scrollback).toBe(1200);
  });

  it("appends chunks in order without rewriting earlier text", async () => {
    const { stream, terminal } = await mountStreamTerminal();

    stream.append("first ");
    stream.append("second");
    stream.append(" third");

    expect(terminal.writes).toEqual(["first ", "second", " third"]);
    expect(terminal.resets).toBe(0);
    expect(stream.text()).toBe("first second third");
  });

  it("writes a lone LF as CRLF and keeps ANSI colours, and its text is what it shows, without the colour codes", async () => {
    const { stream, terminal } = await mountStreamTerminal();

    stream.append("\u001b[31mred\u001b[0m\nplain\r\n\nend\n");
    stream.append("split\r");
    stream.append("\nafter\n");

    expect(terminal.writes).toEqual([
      "\u001b[31mred\u001b[0m\r\nplain\r\n\r\nend\r\n",
      "split\r",
      "\nafter\r\n"
    ]);
    expect(stream.text()).toBe("red\nplain\r\n\nend\nsplit\r\nafter\n");
    // A code cut across two chunks is still a code.
    stream.append("\u001b[2");
    stream.append("m… 3 KB of earlier output not shown …\u001b[0m\n");
    expect(stream.text().endsWith("after\n… 3 KB of earlier output not shown …\n")).toBe(true);
  });

  it("stops following when the person scrolls up and resumes with followLatest", async () => {
    const { followChanges, stream, terminal } = await mountStreamTerminal();
    terminal.buffer.active.baseY = 40;
    terminal.buffer.active.viewportY = 40;
    stream.append("line\n");
    expect(terminal.scrolledToBottom).toBe(1);

    terminal.scrollTo(12);
    await nextTick();
    stream.append("more\n");

    expect(followChanges).toEqual([false]);
    expect(terminal.scrolledToBottom).toBe(1);
    expect(terminal.buffer.active.viewportY).toBe(12);

    stream.followLatest();
    await nextTick();
    stream.append("latest\n");

    expect(followChanges).toEqual([false, true]);
    expect(terminal.buffer.active.viewportY).toBe(40);
    expect(terminal.scrolledToBottom).toBe(3);
  });

  it("clears its screen and text on reset", async () => {
    const { stream, terminal } = await mountStreamTerminal();
    stream.append("old run\n");

    stream.reset();
    stream.append("new run\n");

    expect(terminal.resets).toBe(1);
    expect(terminal.writes).toEqual(["new run\r\n"]);
    expect(stream.text()).toBe("new run\n");
  });

  it("keeps a bounded tail of a long stream's text, saying earlier output is not kept, whatever the stream printed", async () => {
    // A live check log streams on for as long as the terminal stays open; the display keeps only its scrollback rows.
    const line = `${"x".repeat(1023)}\n`;
    const chunk = line.repeat(64);
    async function textAfter(megabytes) {
      terminalMocks.FakeTerminal.instances.length = 0;
      const { stream } = await mountStreamTerminal();
      for (let index = 0; index < megabytes * 16; index += 1) stream.append(chunk);
      stream.append("the last line\n");
      return stream.text();
    }
    const few = await textAfter(3);
    const many = await textAfter(24);
    expect(many.length).toBe(few.length);
    expect(many.length).toBeLessThan(3 * 1024 * 1024);
    expect(many.startsWith("… earlier output not kept …\n")).toBe(true);
    expect(many.endsWith(`${line}the last line\n`)).toBe(true);

    terminalMocks.FakeTerminal.instances.length = 0;
    const { stream } = await mountStreamTerminal();
    for (let index = 0; index < 48; index += 1) stream.append(chunk);
    stream.reset();
    stream.append("new run\n");
    expect(stream.text()).toBe("new run\n");
  });

  it("never sends input", async () => {
    const { connection, terminal } = await mountStreamTerminal();

    terminal.dataHandler("ls\r");
    terminal.dataHandler("\u0003");

    expect(connection.readOnly()).toBe(true);
    expect(connection.connection.sendTerminalData).not.toHaveBeenCalled();
  });
});
