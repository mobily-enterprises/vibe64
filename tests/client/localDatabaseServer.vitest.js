import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

// What the database server panel does for the person, driven through the rendered panel: which Env values Save and
// check sends, a saved password kept, the fields folded while nothing answers, the help opened for each check, the
// create command shown masked and copied real, and the suggested login. The panel renders without Vuetify, so each
// Vuetify element stays a plain node carrying its props, which a test reads and calls as the person's input would.
const mocks = vi.hoisted(() => ({ resource: null, command: null }));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({ useEndpointResource: () => mocks.resource }));
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({ useCommand: () => mocks.command }));
vi.mock("@jskit-ai/shell-web/client/navigation/usePaths", () => ({ usePaths: () => ({ api: (suffix) => `/api/app${suffix}` }) }));
vi.mock("../../packages/vibe64-database-tools/src/client/composables/useVibe64DatabaseTools.js", () => ({
  DATABASE_API_SUFFIX: "/vibe64/database",
  databaseSessionPath: (api, sessionId, suffix) => `${api}/sessions/${sessionId}${suffix}`
}));
// The copy button, as a plain node holding what it shows and what it copies.
vi.mock("/src/components/common/Vibe64CopyCommand.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return { default: defineComponent({
    props: { command: { type: String, default: "" }, copyText: { type: String, default: "" }, label: { type: String, default: "" } },
    setup: (props) => () => h("copy-command", { command: props.command, copyText: props.copyText, label: props.label })
  }) };
});

import LocalDatabaseServer from "../../packages/vibe64-database-tools/src/client/components/LocalDatabaseServer.vue";

// Vitest compiles components for server rendering; the panel gets the client render function its template compiles to.
{
  const filename = new URL("../../packages/vibe64-database-tools/src/client/components/LocalDatabaseServer.vue", import.meta.url).pathname;
  const { descriptor } = parse(readFileSync(filename, "utf8"), { filename });
  const { bindings } = compileScript(descriptor, { id: "local-database-server" });
  LocalDatabaseServer.render = new Function("Vue", compile(descriptor.template.content, {
    bindingMetadata: bindings, mode: "function", prefixIdentifiers: true
  }).code)(Vue);
}

/** A renderer whose nodes are plain objects: an element keeps its tag, props and children. */
function treeRenderer() {
  const node = (fields) => ({ children: [], parent: null, props: {}, ...fields });
  return Vue.createRenderer({
    createComment: (text) => node({ comment: text }),
    createElement: (tag) => node({ tag }),
    createText: (text) => node({ text }),
    insert(child, parent, anchor) {
      child.parent?.children.splice(child.parent.children.indexOf(child), 1);
      const at = anchor ? parent.children.indexOf(anchor) : -1;
      parent.children.splice(at < 0 ? parent.children.length : at, 0, child);
      child.parent = parent;
    },
    nextSibling: (child) => child.parent?.children[child.parent.children.indexOf(child) + 1] ?? null,
    parentNode: (child) => child.parent,
    patchProp(element, key, _previous, next) { element.props[Vue.camelize(key)] = next; },
    remove(child) {
      child.parent?.children.splice(child.parent.children.indexOf(child), 1);
      child.parent = null;
    },
    setElementText(element, text) { element.children = [node({ text, parent: element })]; },
    setText(textNode, text) { textNode.text = text; }
  });
}

const all = (root) => [root, ...root.children.flatMap(all)];
const textOf = (element) => all(element).map((one) => one.text ?? "").join("").replace(/\s+/gu, " ").trim();
const field = (root, label) => all(root).find((one) => one.tag === "v-text-field" && one.props.label === label);
const button = (root, text) => all(root).find((one) => one.tag === "v-btn" && textOf(one) === text);
const submitButton = (root) => all(root).find((one) => one.tag === "v-btn" && one.props.type === "submit");

/** The server check's answer for one PostgreSQL server the person runs. */
function serverReport({ state = "wrong-login", host = "127.0.0.1", username = "shop", passwordSet = false, connectsWith = "fields" } = {}) {
  const plain = (semantic, name, value) => ({ name, optional: false, secret: false, semantic, set: Boolean(value), value });
  return {
    managed: false,
    family: "apt",
    databases: [{
      id: "database",
      kind: "postgresql",
      component: "app",
      connectsWith,
      fields: [
        plain("host", "DB_HOST", host),
        plain("port", "DB_PORT", "5432"),
        plain("database", "DB_NAME", "shop_dev"),
        plain("username", "DB_USER", username),
        { name: "DB_PASSWORD", optional: false, secret: true, semantic: "password", set: passwordSet }
      ],
      missing: [],
      check: { state, message: `The server answered: ${state}.` }
    }]
  };
}

let app;
afterEach(() => app?.unmount());

async function settle() {
  for (let round = 0; round < 3; round += 1) await Vue.nextTick();
}

async function mountPanel(report, { nextReport = null, components = {} } = {}) {
  const data = Vue.ref(report);
  mocks.resource = {
    data,
    isFetching: Vue.ref(false),
    reload: vi.fn(async () => { if (nextReport) data.value = nextReport; })
  };
  mocks.command = { isRunning: false, run: vi.fn(async () => ({ ok: true })) };
  const root = { children: [], parent: null, props: {}, tag: "root" };
  app = treeRenderer().createApp(LocalDatabaseServer, { sessionId: "session-a" });
  app.config.warnHandler = () => {};
  for (const [name, component] of Object.entries(components)) app.component(name, component);
  // The server-compiled setup records its module in the render's context.
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.mount(root);
  await settle();
  const type = async (label, value) => {
    field(root, label).props["onUpdate:modelValue"](value);
    await settle();
  };
  const submit = async () => {
    await all(root).find((one) => one.tag === "form").props.onSubmit({ preventDefault() {} });
    await settle();
  };
  return { data, root, run: mocks.command.run, reload: mocks.resource.reload, submit, type };
}

describe("Database server panel", () => {
  it("saves only the changed fields, each with its secret flag, and keeps a saved password left empty", async () => {
    const panel = await mountPanel(serverReport({ passwordSet: true }), { nextReport: serverReport({ host: "db.local", passwordSet: true }) });
    expect(textOf(submitButton(panel.root))).toBe("Check again");
    expect(field(panel.root, "Password").props.placeholder).toBe("Saved · leave empty to keep it");
    await panel.type("Host", "db.local");
    expect(textOf(submitButton(panel.root))).toBe("Save and check");
    await panel.submit();
    expect(panel.run).toHaveBeenCalledWith({ values: { DB_HOST: { secret: false, value: "db.local" } } });
    expect(panel.reload).toHaveBeenCalledTimes(1);

    await panel.type("Password", "n3w-secret");
    await panel.submit();
    expect(panel.run).toHaveBeenLastCalledWith({ values: { DB_PASSWORD: { secret: true, value: "n3w-secret" } } });
    expect(field(panel.root, "Password").props.modelValue).toBe("");
  });

  // The command presents its own refusal and rethrows it: the form must not let it escape.
  it("keeps the typed values when the save is refused, without letting the refusal escape the form", async () => {
    const panel = await mountPanel(serverReport());
    panel.run.mockRejectedValueOnce(new Error("Env could not be saved."));
    await panel.type("Host", "db.local");
    const form = all(panel.root).find((one) => one.tag === "form");
    await expect(form.props.onSubmit({ preventDefault() {} })).resolves.toBeUndefined();
    await settle();
    expect(panel.run).toHaveBeenCalledTimes(1);
    expect(panel.reload).not.toHaveBeenCalled();
    expect(field(panel.root, "Host").props.modelValue).toBe("db.local");
    expect(textOf(submitButton(panel.root))).toBe("Save and check");
  });

  it("keeps a saved password when its field is left empty", async () => {
    const panel = await mountPanel(serverReport({ passwordSet: true }), { nextReport: serverReport({ host: "db.local", passwordSet: true }) });
    await panel.type("Host", "db.local");
    await panel.submit();
    expect(panel.run).toHaveBeenCalledTimes(1);
    expect(panel.run.mock.calls[0][0].values).not.toHaveProperty("DB_PASSWORD");
  });

  it("follows the saved values again after Save and check, so a later check never writes stale ones back", async () => {
    const panel = await mountPanel(serverReport(), { nextReport: serverReport({ host: "db.local" }) });
    await panel.type("Host", "db.local");
    await panel.submit();
    expect(field(panel.root, "Host").props.modelValue).toBe("db.local");
    // Env changed elsewhere; the next background check reads it.
    panel.data.value = serverReport({ host: "db.elsewhere" });
    await settle();
    expect(field(panel.root, "Host").props.modelValue).toBe("db.elsewhere");
    expect(textOf(submitButton(panel.root))).toBe("Check again");
  });

  it("keeps what the person is typing through a background check", async () => {
    const panel = await mountPanel(serverReport());
    await panel.type("Host", "db.typing");
    panel.data.value = serverReport({ host: "db.elsewhere" });
    await settle();
    expect(field(panel.root, "Host").props.modelValue).toBe("db.typing");
    expect(textOf(submitButton(panel.root))).toBe("Save and check");
  });

  it("shows and hides the password with Space as well as Enter, as a button does", async () => {
    // A password field that draws its inner append slot, where the eye sits.
    const VTextField = Vue.defineComponent({
      inheritAttrs: false,
      setup: (_props, { attrs, slots }) => () => Vue.h("v-text-field", attrs, slots["append-inner"]?.())
    });
    const panel = await mountPanel(serverReport({ passwordSet: true }), { components: { VTextField } });
    const eye = () => all(panel.root).find((one) => one.tag === "v-icon" && one.props.role === "button");
    expect(eye().props.ariaLabel).toBe("Show password");
    for (const key of [" ", "Enter"]) {
      const event = { key, preventDefault: vi.fn() };
      const before = eye().props.ariaLabel;
      for (const handler of [eye().props.onKeydown].flat()) handler(event);
      await settle();
      expect(event.preventDefault).toHaveBeenCalled();
      expect(eye().props.ariaLabel).toBe(before === "Show password" ? "Hide password" : "Show password");
    }
  });

  it("folds the settings into one line while nothing answers, and leads with how to start the server", async () => {
    const panel = await mountPanel(serverReport({ state: "not-running" }));
    expect(field(panel.root, "Host")).toBeUndefined();
    expect(textOf(panel.root)).toContain("Looking for it at 127.0.0.1:5432 · database shop_dev · user shop");
    expect(all(panel.root).find((one) => one.tag === "v-expansion-panels").props.modelValue).toEqual(["server"]);
    await button(panel.root, "Change").props.onClick();
    await settle();
    expect(field(panel.root, "Host").props.modelValue).toBe("127.0.0.1");
  });

  it.each([
    ["unreachable", ["server"]],
    ["wrong-login", ["login"]],
    ["login-method", ["login"]],
    ["database-missing", ["login"]],
    ["no-access", ["login"]],
    ["failed", []]
  ])("opens the help that a %s check needs", async (state, open) => {
    const panel = await mountPanel(serverReport({ state }));
    expect(all(panel.root).find((one) => one.tag === "v-expansion-panels").props.modelValue).toEqual(open);
  });

  it("shows the create command with the password masked and copies the real one", async () => {
    const panel = await mountPanel(serverReport({ state: "database-missing" }));
    await panel.type("Password", "s3cret-pass");
    const command = all(panel.root).find((one) => one.tag === "copy-command" && one.props.label === "Copy the command that creates the login and database");
    expect(command.props.command).toContain("PASSWORD '•••••••••••'");
    expect(command.props.command).not.toContain("s3cret-pass");
    expect(command.props.copyText).toContain("PASSWORD 's3cret-pass'");
  });

  it("suggests a project user in place of the server's administrator, with a strong password", async () => {
    const panel = await mountPanel(serverReport({ state: "database-missing", username: "postgres" }));
    expect(textOf(panel.root)).toContain("“postgres” is the server's administrator.");
    await button(panel.root, "Suggest a user and password").props.onClick();
    await settle();
    expect(field(panel.root, "User").props.modelValue).toBe("shop_dev");
    expect(field(panel.root, "Password").props.modelValue).toMatch(/^[A-Za-z0-9]{20}$/u);
    expect(all(panel.root).some((one) => one.tag === "copy-command" && one.props.label === "Copy the command that creates the login and database")).toBe(true);
  });

  it("with a password already saved, says to type it again for the command instead of asking for a user and password", async () => {
    const panel = await mountPanel(serverReport({ state: "database-missing", passwordSet: true }));
    const text = textOf(panel.root);
    expect(text).not.toContain("Choose a user and password above");
    expect(text).toContain("Type the saved password in Password above to get the command");
    expect(text).toContain("a suggested one replaces the saved password");
  });
});
