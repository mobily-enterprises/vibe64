import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { describe, expect, it, vi } from "vitest";
import { VIBE64_COLLEAGUE_DATABASE_KEY } from "../../src/lib/vibe64AssistantHost.js";

const mocks = vi.hoisted(() => ({ database: null, route: null, router: null }));
vi.mock("vue-router", () => ({ useRoute: () => mocks.route, useRouter: () => mocks.router }));
vi.mock("../../packages/vibe64-database-tools/src/client/composables/useVibe64DatabaseTools.js", () => ({
  useVibe64DatabaseTools: () => mocks.database
}));
vi.mock("../../packages/vibe64-database-tools/src/client/components/DatabaseErd.vue", () => ({ default: { render: () => null } }));
vi.mock("../../packages/vibe64-database-tools/src/client/components/DatabaseOverview.vue", () => ({ default: { render: () => null } }));
vi.mock("../../packages/vibe64-database-tools/src/client/components/DatabaseSqlEditor.vue", () => ({
  default: { props: { modelValue: { type: String, required: true } }, render: () => null }
}));
vi.mock("vuetify/components/VBtn", () => ({ VBtn: passthroughComponent("button") }));
vi.mock("vuetify/components/VBtnToggle", () => ({ VBtnToggle: passthroughComponent("div") }));
vi.mock("vuetify/components/VIcon", () => ({ VIcon: passthroughComponent("span") }));
vi.mock("vuetify/components/VChip", () => ({ VChip: passthroughComponent("span") }));
vi.mock("vuetify/components/VTextField", () => ({ VTextField: passthroughComponent("input") }));
vi.mock("vuetify/components/VTextarea", () => ({ VTextarea: passthroughComponent("textarea") }));
vi.mock("vuetify/components/VSelect", () => ({ VSelect: passthroughComponent("select") }));
vi.mock("vuetify/components/VAutocomplete", () => ({ VAutocomplete: passthroughComponent("input") }));
vi.mock("vuetify/components/VCheckbox", () => ({ VCheckbox: passthroughComponent("input") }));
vi.mock("vuetify/components/VSkeletonLoader", () => ({ VSkeletonLoader: passthroughComponent("div") }));
vi.mock("vuetify/components/VAlert", () => ({ VAlert: passthroughComponent("aside") }));
vi.mock("vuetify/components/VDialog", () => ({ VDialog: passthroughComponent("dialog") }));
vi.mock("vuetify/components/VGrid", () => ({ VSpacer: passthroughComponent("span") }));
vi.mock("vuetify/components/VCard", () => ({
  VCard: passthroughComponent("article"), VCardTitle: passthroughComponent("header"),
  VCardText: passthroughComponent("div"), VCardActions: passthroughComponent("footer")
}));

import Vibe64DatabaseWorkspace from "../../packages/vibe64-database-tools/src/client/components/Vibe64DatabaseWorkspace.vue";
import DatabaseCopilotPanel from "../../packages/vibe64-database-tools/src/client/components/DatabaseCopilotPanel.vue";
import DatabaseFilterDialog from "../../packages/vibe64-database-tools/src/client/components/DatabaseFilterDialog.vue";
import DatabaseNavigator from "../../packages/vibe64-database-tools/src/client/components/DatabaseNavigator.vue";
import DatabaseQueryEditor from "../../packages/vibe64-database-tools/src/client/components/DatabaseQueryEditor.vue";
import DatabaseQueryFailure from "../../packages/vibe64-database-tools/src/client/components/DatabaseQueryFailure.vue";
import DatabaseQueryResults from "../../packages/vibe64-database-tools/src/client/components/DatabaseQueryResults.vue";
import DatabaseRowDialogs from "../../packages/vibe64-database-tools/src/client/components/DatabaseRowDialogs.vue";
import { useDatabaseTableQueries } from "../../packages/vibe64-database-tools/src/client/composables/useDatabaseTableQueries.js";
import { displayValue, parsedValue } from "../../packages/vibe64-database-tools/src/client/databaseText.js";
import { layoutErdRings } from "../../packages/vibe64-database-tools/src/client/workers/erdLayout.js";

for (const [component, file] of [
  [Vibe64DatabaseWorkspace, "Vibe64DatabaseWorkspace.vue"],
  [DatabaseCopilotPanel, "DatabaseCopilotPanel.vue"],
  [DatabaseFilterDialog, "DatabaseFilterDialog.vue"],
  [DatabaseNavigator, "DatabaseNavigator.vue"],
  [DatabaseQueryEditor, "DatabaseQueryEditor.vue"],
  [DatabaseQueryFailure, "DatabaseQueryFailure.vue"],
  [DatabaseQueryResults, "DatabaseQueryResults.vue"],
  [DatabaseRowDialogs, "DatabaseRowDialogs.vue"]
]) {
  const filename = new URL(`../../packages/vibe64-database-tools/src/client/components/${file}`, import.meta.url).pathname;
  const { descriptor } = parse(readFileSync(filename, "utf8"), { filename });
  const script = compileScript(descriptor, { id: "database-states-test" });
  component.render = new Function("Vue", compile(descriptor.template.content, {
    bindingMetadata: script.bindings, mode: "function", prefixIdentifiers: true
  }).code)(Vue);
}

function passthroughComponent(element) {
  return Vue.defineComponent({
    inheritAttrs: false,
    props: element === "dialog" ? { modelValue: Boolean } : {},
    setup(props, { attrs, slots }) {
      return () => element === "dialog" && !props.modelValue
        ? null
        : Vue.h(element, attrs, Object.values(slots).flatMap((slot) => slot()));
    }
  });
}

/** An app on a renderer whose nodes are plain objects. */
function treeApp(root) {
  const renderer = Vue.createRenderer({
    createElement: (type) => ({ type, children: [], props: {}, style: {}, parent: null, querySelector: () => null }),
    createComment: (text) => ({ type: "comment", text, children: [], props: {} }),
    createText: (text) => ({ type: "text", text, children: [], props: {} }),
    insert(child, parent, anchor = null) {
      const previous = child.parent?.children?.indexOf(child) ?? -1;
      if (previous >= 0) child.parent.children.splice(previous, 1);
      child.parent = parent;
      const index = anchor ? parent.children.indexOf(anchor) : -1;
      if (index < 0) parent.children.push(child);
      else parent.children.splice(index, 0, child);
    },
    remove(child) {
      const index = child.parent?.children.indexOf(child) ?? -1;
      if (index >= 0) child.parent.children.splice(index, 1);
    },
    parentNode: (node) => node.parent,
    nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1] || null,
    patchProp: (node, key, _previous, value) => { node.props[key] = value; },
    setElementText(node, text) { node.children = []; node.text = text; },
    setText: (node, text) => { node.text = text; }
  });
  const app = renderer.createApp(root);
  for (const [name, element] of [
    ["VBtn", "button"], ["VBtnToggle", "div"], ["VIcon", "span"], ["VChip", "span"],
    ["VTextField", "input"], ["VTextarea", "textarea"], ["VSelect", "select"],
    ["VAutocomplete", "input"], ["VCheckbox", "input"], ["VSkeletonLoader", "div"],
    ["VAlert", "aside"], ["VSpacer", "span"], ["VDialog", "dialog"],
    ["VCard", "article"], ["VCardTitle", "header"], ["VCardText", "div"], ["VCardActions", "footer"]
  ]) app.component(name, passthroughComponent(element));
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  return app;
}

const allNodes = (node) => [node, ...(node.children || []).flatMap(allNodes)];
const nodeText = (node) => allNodes(node).map((one) => (one.type === "comment" ? "" : one.text ?? "")).join("").replace(/\s+/gu, " ").trim();
const buttonNamed = (container, name) => allNodes(container).find((node) => node.type === "button" && nodeText(node) === name);
/** A button of the open dialog that has this title; the editor has its own Save and Cancel. */
const dialogButton = (container, title, name) => buttonNamed(allNodes(container).find((node) => node.type === "dialog" && nodeText(node).includes(title)), name);
const settle = async () => { for (let turn = 0; turn < 4; turn += 1) await Vue.nextTick(); };

const items = { schema: "public", name: "items", qualifiedName: "public.items", kind: "table", columns: [] };
const stateWith = (snippets = []) => ({
  connection: { database: "audit_database" },
  schema: { engine: "postgresql", schemas: [{ name: "public" }], tables: [items], relationships: [] },
  workspace: { history: [], snippets }
});

function mountWorkspace({ runQuery, snippets = [], saveSnippet = vi.fn(), deleteSnippet = vi.fn(async () => ({ ok: true })) }) {
  const props = Vue.reactive({ active: true, projectSlug: "alpha", sessionId: "database-session" });
  const route = Vue.reactive({ path: "/app/alpha/dashboard/database", query: { databaseView: "data" } });
  mocks.route = route;
  mocks.router = { replace: vi.fn(async (location) => Object.assign(route, location)) };
  const reload = vi.fn(async () => null);
  mocks.database = {
    state: Vue.ref(stateWith(snippets)), runQuery, saveSnippet, deleteSnippet, reload,
    running: Vue.ref(false), loading: Vue.ref(false), error: Vue.ref(""),
    assistantBusy: Vue.ref(false), assistantCommand: { isRunning: false, run: vi.fn() },
    assistantEndpoint: Vue.computed(() => "/api/assistant")
  };
  const app = treeApp({ setup: () => () => Vue.h(Vibe64DatabaseWorkspace, props) });
  app.provide(VIBE64_COLLEAGUE_DATABASE_KEY, Vue.shallowRef(null));
  const container = { type: "root", children: [], props: {} };
  app.mount(container);
  const workspace = app._instance.subTree.component.setupState;
  workspace.activeView = "data";
  return { container, reload, workspace, unmount: () => app.unmount() };
}

describe("typed cell values and binary cells", () => {
  it("says to enter valid JSON instead of showing the engine's parse message", () => {
    expect(() => parsedValue("[abc", { a: 1 })).toThrow("Enter valid JSON, for example {\"a\": 1}.");
    expect(() => parsedValue("[abc", "", { databaseType: "jsonb" })).toThrow("Enter valid JSON, for example {\"a\": 1}.");
    expect(parsedValue("{\"a\": 2}", { a: 1 })).toEqual({ a: 2 });
  });

  it("tells a binary cell from a JSON one, and shows its size instead of its bytes", () => {
    const binary = { kind: "binary", byteLength: 1234, base64: "iVBORw0KGgo=" };
    expect(() => parsedValue("hello", binary)).toThrow(/binary value.*"base64"/u);
    expect(displayValue(binary)).toBe("(binary, 1234 bytes)");
    expect(displayValue({ kind: "binary", byteLength: 1, base64: "AA==" })).toBe("(binary, 1 byte)");
    expect(displayValue({ kind: "other", byteLength: 3 })).toBe("{\"kind\":\"other\",\"byteLength\":3}");
  });
});

describe("ERD ring layout", () => {
  it("places the remaining nodes when no stored ring holds any of them", () => {
    const nodes = [
      { id: "other-tables", count: 3, width: 300, height: 140 },
      { id: "extras", count: 1, width: 300, height: 140 }
    ];
    const placed = layoutErdRings(nodes, [["actor:gone"], ["actor:missing"]]);
    expect(placed.map((node) => node.id).sort()).toEqual(["extras", "other-tables"]);
  });
});

describe("a table whose rows fail to load", () => {
  const table = items;
  const options = (runQuery) => ({
    activeView: Vue.ref("data"), cancelQuery: vi.fn(), connection: Vue.computed(() => ({ database: "audit_database" })),
    reload: vi.fn(async () => null), runQuery, running: Vue.ref(false),
    schema: Vue.computed(() => ({ engine: "postgresql", tables: [table] }))
  });

  it("keeps the failure after the toast goes, until the next run, and retries the same query", async () => {
    const runQuery = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ kind: "result-set", columns: [], rows: [] });
    const queries = useDatabaseTableQueries(options(runQuery));
    await queries.openTable(table);
    expect(queries.queryResult.value).toBeNull();
    expect(queries.queryError.value).toBe("The rows of items could not be loaded.");
    await queries.retryQuery();
    expect(runQuery).toHaveBeenCalledTimes(2);
    expect(runQuery.mock.calls[1][0].sql).toBe(runQuery.mock.calls[0][0].sql);
    expect(queries.queryError.value).toBe("");
    expect(queries.queryResult.value.kind).toBe("result-set");
  });

  // Review of the Quality pass: Retry sent a failed confirmed write again read-only, which the server refuses as an
  // unconfirmed write; a write is asked for again, as the person's first Run asked.
  it.each([
    ["a writing statement", "DELETE FROM items WHERE id = 1", "requestRun"],
    ["a reading verb run as a write", "SELECT nextval('items_id_seq')", "requestRunAsWrite"]
  ])("asks again before retrying %s that failed, never sending it read-only", async (_kind, sql, run) => {
    const runQuery = vi.fn(async () => null);
    const queries = useDatabaseTableQueries(options(runQuery));
    queries.sqlText.value = sql;
    await queries[run]();
    expect(queries.pendingWrite.value).toEqual({ database: "audit_database", sql });
    await queries.confirmWrite();
    expect(runQuery).toHaveBeenCalledTimes(1);
    expect(runQuery.mock.calls[0][0]).toMatchObject({ readOnly: false, confirmed: true, sql });
    expect(queries.queryError.value).toBe("The SQL statement could not be run.");
    await queries.retryQuery();
    expect(runQuery).toHaveBeenCalledTimes(1);
    expect(queries.pendingWrite.value).toEqual({ database: "audit_database", sql });
    await queries.confirmWrite();
    expect(runQuery).toHaveBeenCalledTimes(2);
    expect(runQuery.mock.calls[1][0]).toMatchObject({ readOnly: false, confirmed: true, sql });
  });

  it("shows the failure with Retry in the results area, not the first-use prompt", async () => {
    const runQuery = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({
      kind: "result-set", columns: [{ index: 0, label: "id", databaseType: "int" }], rows: [[7]]
    });
    const fixture = mountWorkspace({ runQuery });
    try {
      await settle();
      const text = nodeText(fixture.container);
      expect(text).toContain("The rows of items could not be loaded.");
      expect(text).not.toContain("Run the editable SQL above.");
      expect(allNodes(fixture.container).some((node) => node.props?.role === "alert" && /could not be loaded/u.test(nodeText(node)))).toBe(true);
      buttonNamed(fixture.container, "Retry").props.onClick();
      await settle();
      expect(runQuery).toHaveBeenCalledTimes(2);
      expect(nodeText(fixture.container)).not.toContain("could not be loaded");
      // The rows the retry loaded, counted with the noun in the singular for one.
      expect(nodeText(fixture.container)).toContain("1 row");
      expect(nodeText(fixture.container)).not.toContain("1 rows");
    } finally { fixture.unmount(); }
  });
});

describe("saved SQL snippets", () => {
  const okRun = () => vi.fn(async () => ({ kind: "result-set", columns: [], rows: [] }));

  it("sends one save for a double click and disables Save while it is sent", async () => {
    let finish;
    const saveSnippet = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const fixture = mountWorkspace({ runQuery: okRun(), saveSnippet });
    try {
      await settle();
      fixture.workspace.snippetName = "Open orders";
      fixture.workspace.snippetDialog = true;
      await settle();
      const save = dialogButton(fixture.container, "Save SQL snippet", "Save");
      save.props.onClick();
      save.props.onClick();
      await settle();
      expect(saveSnippet).toHaveBeenCalledTimes(1);
      expect(dialogButton(fixture.container, "Save SQL snippet", "Save").props.disabled).toBe(true);
      finish({ ok: true });
      await settle();
      expect(fixture.workspace.snippetDialog).toBe(false);
    } finally { fixture.unmount(); }
  });

  it("asks before deleting a snippet and deletes it once confirmed", async () => {
    const deleteSnippet = vi.fn(async () => ({ ok: true }));
    const fixture = mountWorkspace({
      runQuery: okRun(), deleteSnippet, snippets: [{ id: "s1", name: "Open orders", sql: "SELECT 1;" }]
    });
    try {
      await settle();
      fixture.workspace.requestRemoveSnippet("s1");
      await settle();
      expect(deleteSnippet).not.toHaveBeenCalled();
      expect(nodeText(fixture.container)).toContain("Delete snippet “Open orders”?");
      dialogButton(fixture.container, "Delete snippet", "Cancel").props.onClick();
      await settle();
      expect(deleteSnippet).not.toHaveBeenCalled();
      fixture.workspace.requestRemoveSnippet("s1");
      await settle();
      const confirm = dialogButton(fixture.container, "Delete snippet", "Delete");
      confirm.props.onClick();
      confirm.props.onClick();
      await settle();
      expect(deleteSnippet).toHaveBeenCalledTimes(1);
      expect(deleteSnippet).toHaveBeenCalledWith("s1");
      expect(fixture.reload).toHaveBeenCalled();
      expect(nodeText(fixture.container)).not.toContain("Delete snippet “Open orders”?");
    } finally { fixture.unmount(); }
  });
});
