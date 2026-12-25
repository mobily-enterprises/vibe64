// The error notice's own words: its title falls back from the title to the code to a general line, its message and
// details come from the props or the error object in a fixed order, and Copy says whether the repair command was copied.
import { createRenderer, createSSRApp, h, ssrContextKey } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, describe, expect, it, vi } from "vitest";
import StudioErrorNotice from "../../src/components/studio/StudioErrorNotice.vue";

let app = null;
afterEach(() => {
  app?.unmount();
  app = null;
  vi.unstubAllGlobals();
});

function mount(props = {}) {
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ ...StudioErrorNotice, render: () => null }, props);
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app._instance.setupState;
}

describe("the title", () => {
  it("prefers the title prop, then the error's title, then the code written as words, then a general line", () => {
    expect(mount({ title: "Own title", code: "some_code", error: { title: "Error title" } }).displayTitle).toBe("Own title");
    app.unmount();
    expect(mount({ code: "some_code", error: { title: "Error title" } }).displayTitle).toBe("Error title");
    app.unmount();
    expect(mount({ code: "workspace_setup-failed" }).displayTitle).toBe("Workspace Setup Failed");
    app.unmount();
    expect(mount({ error: { code: "disk_full" } }).displayTitle).toBe("Disk Full");
    app.unmount();
    expect(mount({}).displayTitle).toBe("Something needs attention");
    app.unmount();
    expect(mount({ title: "   ", error: "boom" }).displayTitle).toBe("Something needs attention");
  });

  it("shows the code from the prop, else from the error", () => {
    expect(mount({ code: "a_b", error: { code: "c_d" } }).displayCode).toBe("a_b");
    app.unmount();
    expect(mount({ error: { code: "c_d" } }).displayCode).toBe("c_d");
    app.unmount();
    expect(mount({}).displayCode).toBe("");
  });
});

describe("the message", () => {
  it("is the message prop, else the error object's message, else the error text", () => {
    expect(mount({ message: "Prop", error: { message: "Object" } }).displayMessage).toBe("Prop");
    app.unmount();
    expect(mount({ error: { message: "  Object  " } }).displayMessage).toBe("Object");
    app.unmount();
    expect(mount({ error: "Plain text" }).displayMessage).toBe("Plain text");
    app.unmount();
    expect(mount({}).displayMessage).toBe("");
  });
});

describe("the details", () => {
  it("are the details prop, else the error's details, output, stderr, then stdout, in that order", () => {
    const error = { details: "D", output: "O", stderr: "E", stdout: "S" };
    expect(mount({ details: "Prop", error }).displayDetails).toBe("Prop");
    app.unmount();
    expect(mount({ error }).displayDetails).toBe("D");
    app.unmount();
    expect(mount({ error: { output: "O", stderr: "E", stdout: "S" } }).displayDetails).toBe("O");
    app.unmount();
    expect(mount({ error: { stderr: "E", stdout: "S" } }).displayDetails).toBe("E");
    app.unmount();
    expect(mount({ error: { stdout: " S " } }).displayDetails).toBe("S");
    app.unmount();
    expect(mount({ error: { message: "only" } }).displayDetails).toBe("");
  });

  it("are written as indented JSON when they are an object or an array", () => {
    expect(mount({ details: { path: "a", count: 2 } }).displayDetails).toBe('{\n  "path": "a",\n  "count": 2\n}');
    app.unmount();
    expect(mount({ details: ["x", "y"] }).displayDetails).toBe('[\n  "x",\n  "y"\n]');
  });

  it("fall back to text when they cannot be written as JSON", () => {
    const circular = {};
    circular.self = circular;
    expect(mount({ details: circular }).displayDetails).toBe("[object Object]");
  });
});

describe("Details", () => {
  it("is a toggle that says it is collapsed until opened", async () => {
    const app = createSSRApp({ render: () => h(StudioErrorNotice, { details: "stack text" }) });
    app.use(createVuetify());
    const html = await renderToString(app);
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*>(?:(?!<\/button>)[\s\S])*Details/u);
  });
});

describe("Copy repair command", () => {
  function clipboard(writeText) {
    vi.stubGlobal("navigator", { clipboard: { writeText } });
  }

  it("copies the command and says so", async () => {
    const writeText = vi.fn(async () => {});
    clipboard(writeText);
    const notice = mount({ repairCommand: "  npm run repair  " });
    expect(notice.copyStatus).toBe("");
    await notice.copyRepairCommand();
    expect(writeText).toHaveBeenCalledWith("npm run repair");
    expect(notice.copyStatus).toBe("Repair command copied.");
  });

  it("takes the command from the error object when the prop is empty", async () => {
    const writeText = vi.fn(async () => {});
    clipboard(writeText);
    const notice = mount({ error: { repairCommand: "make fix" } });
    await notice.copyRepairCommand();
    expect(writeText).toHaveBeenCalledWith("make fix");
  });

  const WOULD_NOT_COPY = "This browser would not copy. Select the command and copy it yourself.";

  it("says what to do when the clipboard refuses, and never says it was copied", async () => {
    clipboard(vi.fn(async () => { throw new Error("Denied"); }));
    const notice = mount({ repairCommand: "npm run repair" });
    await notice.copyRepairCommand();
    expect(notice.copyStatus).toBe(WOULD_NOT_COPY);
  });

  it("says what to do when there is no clipboard and the page cannot copy either", async () => {
    vi.stubGlobal("navigator", {});
    const notice = mount({ repairCommand: "npm run repair" });
    await notice.copyRepairCommand();
    expect(notice.copyStatus).toBe(WOULD_NOT_COPY);
  });

  it("copies through the page's copy command where the browser offers no clipboard (an insecure address)", async () => {
    vi.stubGlobal("navigator", {});
    const field = { remove: vi.fn(), select: vi.fn(), setAttribute() {}, style: {} };
    const execCommand = vi.fn(() => true);
    vi.stubGlobal("document", { body: { append: vi.fn() }, createElement: () => field, execCommand });
    const notice = mount({ repairCommand: "npm run repair" });
    await notice.copyRepairCommand();
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(field.value).toBe("npm run repair");
    expect(notice.copyStatus).toBe("Repair command copied.");
  });

  it("copies nothing without a command", async () => {
    const writeText = vi.fn(async () => {});
    clipboard(writeText);
    const notice = mount({});
    await notice.copyRepairCommand();
    expect(writeText).not.toHaveBeenCalled();
    expect(notice.copyStatus).toBe("");
  });
});
