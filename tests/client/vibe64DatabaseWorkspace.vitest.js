import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { describe, expect, it, vi } from "vitest";
import { VIBE64_COLLEAGUE_DATABASE_KEY } from "../../src/lib/vibe64AssistantHost.js";

const mocks = vi.hoisted(() => ({ database: null, route: null, router: null, overviewMounts: 0, overviewUnmounts: 0 }));
vi.mock("vue-router", () => ({ useRoute: () => mocks.route, useRouter: () => mocks.router }));

vi.mock("../../packages/vibe64-database-tools/src/client/composables/useVibe64DatabaseTools.js", () => ({
  useVibe64DatabaseTools: () => mocks.database
}));
vi.mock("../../packages/vibe64-database-tools/src/client/components/DatabaseErd.vue", () => ({
  default: { render: () => null }
}));
vi.mock("../../packages/vibe64-database-tools/src/client/components/DatabaseOverview.vue", () => ({
  default: { mounted() { mocks.overviewMounts += 1; }, unmounted() { mocks.overviewUnmounts += 1; }, render: () => null }
}));
vi.mock("../../packages/vibe64-database-tools/src/client/components/DatabaseSqlEditor.vue", () => ({
  default: {
    props: { modelValue: { type: String, required: true } },
    emits: ["update:modelValue"],
    setup(props, { emit }) {
      return () => Vue.h("textarea", {
        "data-sql-editor": true,
        value: props.modelValue,
        onInput: (event) => emit("update:modelValue", event.target.value)
      });
    }
  }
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
vi.mock("vuetify/components/VGrid", () => ({ VSpacer: passthroughComponent("span") }));
vi.mock("vuetify/components/VDialog", () => ({ VDialog: passthroughComponent("dialog") }));
vi.mock("vuetify/components/VCard", () => ({
  VCard: passthroughComponent("article"), VCardTitle: passthroughComponent("header"),
  VCardText: passthroughComponent("div"), VCardActions: passthroughComponent("footer")
}));

import Vibe64DatabaseWorkspace from "../../packages/vibe64-database-tools/src/client/components/Vibe64DatabaseWorkspace.vue";
import DatabaseCopilotPanel from "../../packages/vibe64-database-tools/src/client/components/DatabaseCopilotPanel.vue";
import DatabaseFilterDialog from "../../packages/vibe64-database-tools/src/client/components/DatabaseFilterDialog.vue";
import DatabaseNavigator from "../../packages/vibe64-database-tools/src/client/components/DatabaseNavigator.vue";
import DatabaseQueryEditor from "../../packages/vibe64-database-tools/src/client/components/DatabaseQueryEditor.vue";
import DatabaseQueryResults from "../../packages/vibe64-database-tools/src/client/components/DatabaseQueryResults.vue";
import DatabaseRowDialogs from "../../packages/vibe64-database-tools/src/client/components/DatabaseRowDialogs.vue";

// Real component setups/templates for the workspace and its parts; database operations and heavyweight
// presentation stay at test boundaries.
for (const [component, file] of [
  [Vibe64DatabaseWorkspace, "Vibe64DatabaseWorkspace.vue"],
  [DatabaseCopilotPanel, "DatabaseCopilotPanel.vue"],
  [DatabaseFilterDialog, "DatabaseFilterDialog.vue"],
  [DatabaseNavigator, "DatabaseNavigator.vue"],
  [DatabaseQueryEditor, "DatabaseQueryEditor.vue"],
  [DatabaseQueryResults, "DatabaseQueryResults.vue"],
  [DatabaseRowDialogs, "DatabaseRowDialogs.vue"]
]) {
  const filename = new URL(`../../packages/vibe64-database-tools/src/client/components/${file}`, import.meta.url).pathname;
  const { descriptor } = parse(readFileSync(filename, "utf8"), { filename });
  const script = compileScript(descriptor, { id: "database-workspace-test" });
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

function findNode(node, predicate) {
  if (predicate(node)) return node;
  for (const child of node.children || []) {
    const match = findNode(child, predicate);
    if (match) return match;
  }
  return null;
}

/** An app on a renderer whose nodes are plain objects, with each Vuetify element as a plain node. */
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

/** One part of the workspace on its own, with its props. */
function mountPart(component, props) {
  const app = treeApp({ setup: () => () => Vue.h(component, props) });
  const container = { type: "root", children: [], props: {} };
  app.mount(container);
  return { container, unmount: () => app.unmount() };
}

const allNodes = (node) => [node, ...(node.children || []).flatMap(allNodes)];
const nodeText = (node) => allNodes(node).map((one) => (one.type === "comment" ? "" : one.text ?? "")).join("").replace(/\s+/gu, " ").trim();

async function flushWorkspace(runQuery) {
  await Vue.nextTick();
  await Promise.all(runQuery.mock.results.map((result) => result.value));
  await Vue.nextTick();
}

function mountDatabaseWorkspace({ active = true, initialState = null, saveLayout = vi.fn(), view = "data", onRequestOverviewAssistant } = {}) {
  const props = Vue.reactive({ active, projectSlug: "alpha", sessionId: "database-session", onRequestOverviewAssistant });
  const route = Vue.reactive({ path: "/app/alpha/dashboard/database", query: { session: props.sessionId, ...(view === null ? {} : { databaseView: view }) } });
  const router = { replace: vi.fn(async (location) => Object.assign(route, location)) };
  mocks.route = route;
  mocks.router = router;
  const colleagueDatabase = Vue.shallowRef(null);
  const state = Vue.ref(initialState);
  const runQuery = vi.fn(async () => ({
    kind: "result-set", columns: [{ index: 0, label: "value", databaseType: "text" }],
    rows: [["kept row"]]
  }));
  const assistantBusy = Vue.ref(false);
  const askAssistant = vi.fn(async () => ({ answer: "Explanation", queries: [] }));
  const assistantCommand = {
    get isRunning() { return assistantBusy.value; },
    run: vi.fn(async ({ payload }) => {
      assistantBusy.value = true;
      try { return await askAssistant(payload.messages); }
      finally { assistantBusy.value = false; }
    })
  };
  mocks.database = {
    state, runQuery, saveLayout, running: Vue.ref(false), loading: Vue.ref(false), error: Vue.ref(""),
    reload: vi.fn(async () => null), askAssistant, assistantBusy, assistantCommand,
    assistantEndpoint: Vue.computed(() => `/api/app/vibe64/database/sessions/${props.sessionId}/assistant`)
  };
  const app = treeApp({
    setup: () => () => Vue.h(Vibe64DatabaseWorkspace, props)
  });
  app.provide(VIBE64_COLLEAGUE_DATABASE_KEY, colleagueDatabase);
  const container = { type: "root", children: [], props: {} };
  let closed = false;
  app.mount(container);
  if (["overview", "erd", "data"].includes(view)) app._instance.subTree.component.setupState.activeView = view;
  return {
    container, props, state, runQuery, route, router, colleagueDatabase,
    workspace: app._instance.subTree.component.setupState,
    editor: () => findNode(container, (node) => node.props["data-sql-editor"] === true),
    // A test may close it to look at what follows, and its finally closes it again.
    async close() {
      if (!closed) app.unmount();
      closed = true;
      await flushWorkspace(runQuery);
    }
  };
}

const firstTable = { schema: "public", name: "items", qualifiedName: "public.items", kind: "table", columns: [] };
const secondTable = { ...firstTable, name: "orders", qualifiedName: "public.orders" };
const firstState = {
  connection: { database: "audit_database" },
  schema: { engine: "postgresql", schemas: [{ name: "public" }], tables: [firstTable], relationships: [] },
  workspace: { history: [], snippets: [] }
};
const secondState = { ...firstState, schema: { ...firstState.schema, tables: [secondTable] } };

describe("Database Workspace automatic table admission", () => {
  it("omits the physical database from MySQL/MariaDB default SELECTs", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: {
      ...firstState,
      schema: { ...firstState.schema, engine: "mysql", tables: [{ ...firstTable, schema: "v64_internal", qualifiedName: "v64_internal.items" }] }
    } });
    try {
      await flushWorkspace(fixture.runQuery);
      fixture.workspace.activeView = "data";
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).toHaveBeenCalledWith(expect.objectContaining({ sql: "SELECT *\nFROM `items`;" }));
    } finally { await fixture.close(); }
  });

  it("requests a bounded ungrouped review preserving manual classifications", async () => {
    const request = vi.fn();
    const fixture = mountDatabaseWorkspace({ initialState: {
      ...firstState, schema: { ...firstState.schema, tables: [{ ...firstTable, reference: "items" }] }
    }, view: "overview", onRequestOverviewAssistant: request });
    try {
      await flushWorkspace(fixture.runQuery);
      fixture.workspace.requestOverviewAssistant({ scope: "ungrouped", tables: ["public.items"] });
      expect(request).toHaveBeenCalledWith({
        input: { abstraction: "balanced", scope: "ungrouped", tables: ["public.items"] },
        message: expect.stringContaining('Review only these currently ungrouped tables: ["items"]')
      });
      expect(request.mock.calls[0][0].message).toContain("Preserve existing actors, names, descriptions, memberships and manual choices");
      expect(fixture.runQuery).not.toHaveBeenCalled();
    } finally { await fixture.close(); }
  });

  it.each([
    ["useAssistantSql", "SELECT count(*) FROM public.items;"],
    ["useAssistantSql", "DELETE FROM public.items WHERE id = 1;"],
    ["loadSql", "SELECT id FROM public.items ORDER BY id;"]
  ])("preserves %s SQL on the first Data visit without executing it: %s", async (action, sql) => {
    const fixture = mountDatabaseWorkspace({ initialState: firstState, view: "overview" });
    try {
      await flushWorkspace(fixture.runQuery);
      fixture.workspace[action](sql);
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.activeView).toBe("data");
      expect(fixture.editor().props.value).toBe(sql);
      expect(fixture.runQuery).not.toHaveBeenCalled();
      fixture.workspace.activeView = "overview";
      await flushWorkspace(fixture.runQuery);
      fixture.workspace.activeView = "data";
      await flushWorkspace(fixture.runQuery);
      expect(fixture.editor().props.value).toBe(sql);
      expect(fixture.runQuery).not.toHaveBeenCalled();
      await fixture.workspace.requestRun();
      if (sql.startsWith("DELETE")) await fixture.workspace.confirmWrite();
      expect(fixture.runQuery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sql, automatic: false }));
    } finally { await fixture.close(); }
  });

  it("runs a manual read read-only, and a write only once its unlock and confirmation name the statement and database", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: firstState });
    try {
      await flushWorkspace(fixture.runQuery);
      fixture.runQuery.mockClear();
      fixture.workspace.updateSqlText("SELECT value FROM public.items;");
      await fixture.workspace.requestRun();
      expect(fixture.runQuery).toHaveBeenCalledExactlyOnceWith({
        automatic: false, queryId: expect.any(String), readOnly: true, sql: "SELECT value FROM public.items;"
      });
      fixture.runQuery.mockClear();
      fixture.workspace.updateSqlText("DELETE FROM public.items;");
      await fixture.workspace.requestRun();
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).not.toHaveBeenCalled();
      expect(fixture.workspace.pendingWrite).toEqual({ database: "audit_database", sql: "DELETE FROM public.items;" });
      expect(findNode(fixture.container, (node) => node.text === "Run this write statement?")).not.toBeNull();
      expect(findNode(fixture.container, (node) => node.text === "audit_database")).not.toBeNull();
      fixture.workspace.cancelWrite();
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.pendingWrite).toBeNull();
      expect(findNode(fixture.container, (node) => node.text === "Run this write statement?")).toBeNull();
      expect(fixture.runQuery).not.toHaveBeenCalled();
      await fixture.workspace.requestRun();
      // What runs is the statement the person confirmed, even if the editor changes behind the dialog.
      fixture.workspace.updateSqlText("DROP TABLE public.items;");
      await fixture.workspace.confirmWrite();
      expect(fixture.runQuery).toHaveBeenCalledExactlyOnceWith({
        automatic: false, confirmationDatabase: "audit_database", confirmed: true, queryId: expect.any(String),
        readOnly: false, sql: "DELETE FROM public.items;", writeUnlocked: true
      });
      expect(fixture.workspace.pendingWrite).toBeNull();
    } finally { await fixture.close(); }
  });

  it("asks before a SELECT that writes INTO a table, and runs a reading verb that writes through Run as write", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: firstState });
    try {
      await flushWorkspace(fixture.runQuery);
      fixture.runQuery.mockClear();
      fixture.workspace.updateSqlText("SELECT * INTO public.archive FROM public.items;");
      await fixture.workspace.requestRun();
      expect(fixture.runQuery).not.toHaveBeenCalled();
      expect(fixture.workspace.pendingWrite).toEqual({ database: "audit_database", sql: "SELECT * INTO public.archive FROM public.items;" });
      fixture.workspace.cancelWrite();
      // Run keeps a reading verb read-only; Run as write asks first, then sends it as a confirmed write.
      fixture.workspace.updateSqlText("SELECT nextval('public.items_id_seq');");
      await fixture.workspace.requestRun();
      expect(fixture.runQuery).toHaveBeenCalledExactlyOnceWith({
        automatic: false, queryId: expect.any(String), readOnly: true, sql: "SELECT nextval('public.items_id_seq');"
      });
      fixture.runQuery.mockClear();
      await flushWorkspace(fixture.runQuery);
      const runAsWrite = findNode(fixture.container, (node) => node.type === "button" &&
        (node.children || []).some((child) => child.text?.trim() === "Run as write"));
      expect(runAsWrite).not.toBeNull();
      runAsWrite.props.onClick();
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).not.toHaveBeenCalled();
      expect(fixture.workspace.pendingWrite).toEqual({ database: "audit_database", sql: "SELECT nextval('public.items_id_seq');" });
      await fixture.workspace.confirmWrite();
      expect(fixture.runQuery).toHaveBeenCalledExactlyOnceWith({
        automatic: false, confirmationDatabase: "audit_database", confirmed: true, queryId: expect.any(String),
        readOnly: false, sql: "SELECT nextval('public.items_id_seq');", writeUnlocked: true
      });
    } finally { await fixture.close(); }
  });

  it.each([
    ["a row-returning INSERT", "INSERT", "INSERT INTO public.items(value) VALUES ('x') RETURNING id;"],
    ["a data-changing WITH its driver called SELECT", "SELECT", "WITH gone AS (DELETE FROM public.items RETURNING *) SELECT * FROM gone;"]
  ])("never repeats %s after a row changes, and reloads instead", async (_label, command, sql) => {
    const fixture = mountDatabaseWorkspace({ initialState: firstState });
    try {
      await flushWorkspace(fixture.runQuery);
      fixture.runQuery.mockClear();
      mocks.database.reload.mockClear();
      fixture.workspace.updateSqlText(sql);
      fixture.workspace.queryResult = { kind: "result-set", command, columns: [], rows: [] };
      await fixture.workspace.refreshVisibleRows();
      expect(fixture.runQuery).not.toHaveBeenCalled();
      expect(mocks.database.reload).toHaveBeenCalledTimes(1);
      expect(fixture.workspace.queryResult).toBeNull();
    } finally { await fixture.close(); }
  });

  it("repeats a SELECT read-only after a row changes", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: firstState });
    try {
      await flushWorkspace(fixture.runQuery);
      fixture.runQuery.mockClear();
      fixture.workspace.updateSqlText("SELECT value FROM public.items;");
      fixture.workspace.queryResult = { kind: "result-set", command: "SELECT", columns: [], rows: [] };
      await fixture.workspace.refreshVisibleRows();
      expect(fixture.runQuery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        readOnly: true, sql: "SELECT value FROM public.items;"
      }));
    } finally { await fixture.close(); }
  });

  it("retains the originating Overview while visiting Data and returning, with a fresh sidebar selection", async () => {
    const before = mocks.overviewMounts;
    const unmounts = mocks.overviewUnmounts;
    const fixture = mountDatabaseWorkspace({ initialState: firstState, view: "overview" });
    try {
      await flushWorkspace(fixture.runQuery);
      fixture.workspace.tableSearch = "does not match";
      fixture.workspace.navigatorTab = "history";
      await fixture.workspace.selectTableFromErd(firstTable, "overview", "Inventory");
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.activeView).toBe("data");
      expect(fixture.workspace.tableSearch).toBe("");
      expect(fixture.workspace.navigatorTab).toBe("tables");
      expect(fixture.workspace.diagramReturn).toEqual({ view: "overview", label: "Inventory" });
      fixture.workspace.returnToDiagram();
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.activeView).toBe("overview");
      expect(mocks.overviewMounts - before).toBe(1);
      expect(mocks.overviewUnmounts - unmounts).toBe(0);
      expect(fixture.runQuery).toHaveBeenCalledTimes(1);
    } finally { await fixture.close(); }
  });

  it("captures each Copilot question's own selected table across Data and diagram selections", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: { ...firstState, assistant: { available: true },
      schema: { ...firstState.schema, tables: [firstTable, secondTable] } } });
    try {
      await flushWorkspace(fixture.runQuery);
      fixture.workspace.assistantBinding.runtime.value.draft.value = "Explain this table";
      await fixture.workspace.assistantBinding.runtime.value.submit();
      fixture.workspace.activeView = "erd";
      fixture.workspace.diagramSelections.erd = secondTable.qualifiedName;
      fixture.workspace.assistantBinding.runtime.value.draft.value = "And this one?";
      await fixture.workspace.assistantBinding.runtime.value.submit();
      const messages = mocks.database.askAssistant.mock.calls.at(-1)[0];
      expect(messages[0]).toMatchObject({ content: "Explain this table", table: "public.items" });
      expect(messages[2]).toMatchObject({ content: "And this one?", table: "public.orders" });
    } finally { await fixture.close(); }
  });
  it("uses Helper availability independently of Code and shows the shared helper model", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: { ...firstState, assistant: {
      available: true, engineId: "opencode", model: "deepseek-flash", variantId: "high"
    } } });
    try {
      fixture.props.assistantAvailable = false;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.assistantStatusLabel).toBe("OpenCode (deepseek-flash high)");
      fixture.workspace.assistantBinding.runtime.value.draft.value = "Explain this table";
      await fixture.workspace.assistantBinding.runtime.value.submit();
      expect(mocks.database.askAssistant).toHaveBeenCalledTimes(1);
      fixture.state.value = { ...firstState, assistant: { available: false, message: "The Helper model was disabled." } };
      fixture.props.assistantAvailable = true;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.assistantUnavailableCopy).toBe("The Helper model was disabled.");
      fixture.workspace.assistantBinding.runtime.value.draft.value = "Another question";
      await fixture.workspace.assistantBinding.runtime.value.submit();
      expect(mocks.database.askAssistant).toHaveBeenCalledTimes(1);
    } finally { await fixture.close(); }
  });
  it("opens a subsystem table in the ERD without admitting a record query", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: firstState, view: "overview" });
    try {
      fixture.props.openRequest = { qualifiedName: "public.items", sequence: 1 };
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.activeView).toBe("erd");
      expect(fixture.runQuery).not.toHaveBeenCalled();
    } finally { await fixture.close(); }
  });

  it("opens Overview without querying records and only admits a query when Data is selected", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: firstState, view: "overview" });
    try {
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.activeView).toBe("overview");
      expect(fixture.runQuery).not.toHaveBeenCalled();
      fixture.workspace.activeView = "erd";
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).not.toHaveBeenCalled();
      fixture.workspace.activeView = "data";
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).toHaveBeenCalledTimes(1);
      fixture.workspace.activeView = "overview";
      fixture.workspace.activeView = "data";
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).toHaveBeenCalledTimes(1);
    } finally { await fixture.close(); }
  });

  it.each(["cached", "late"])("defers %s hidden schema until activation without requiring another state update", async (arrival) => {
    const fixture = mountDatabaseWorkspace({
      active: arrival === "late", initialState: arrival === "cached" ? firstState : null
    });
    try {
      if (arrival === "late") {
        fixture.props.active = false;
        await flushWorkspace(fixture.runQuery);
        fixture.state.value = firstState;
      }
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).not.toHaveBeenCalled();
      expect(fixture.editor().props.value).toBe("");
      const retainedState = fixture.state.value;

      fixture.props.active = true;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.state.value).toBe(retainedState);
      expect(fixture.runQuery).toHaveBeenCalledTimes(1);
      expect(fixture.runQuery).toHaveBeenCalledWith({
        automatic: true, queryId: expect.any(String), readOnly: true,
        sql: 'SELECT *\nFROM "public"."items";'
      });
      expect(fixture.editor().props.value).toBe('SELECT *\nFROM "public"."items";');
      fixture.props.active = false;
      await flushWorkspace(fixture.runQuery);
      fixture.props.active = true;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }
  });

  it("preserves a mounted SQL draft and result through hidden same-table refresh and return", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: firstState });
    const draft = 'SELECT value FROM "public"."items" WHERE value IS NOT NULL;';
    try {
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).toHaveBeenCalledTimes(1);
      const editor = fixture.editor();
      editor.props.onInput({ target: { value: draft } });
      await flushWorkspace(fixture.runQuery);
      fixture.props.active = false;
      await flushWorkspace(fixture.runQuery);
      fixture.state.value = { ...firstState, schema: { ...firstState.schema, refreshedAt: "2026-09-07T00:00:00Z" } };
      await flushWorkspace(fixture.runQuery);
      expect(fixture.editor()).toBe(editor);
      expect(editor.props.value).toBe(draft);
      fixture.props.active = true;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.editor()).toBe(editor);
      expect(editor.props.value).toBe(draft);
      expect(findNode(fixture.container, (node) => node.text === "kept row")).not.toBeNull();
      expect(fixture.runQuery).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.close();
    }
  });

  it("defers replacement of a removed selected table until the workspace is active", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: firstState });
    try {
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).toHaveBeenCalledTimes(1);
      fixture.props.active = false;
      await flushWorkspace(fixture.runQuery);
      fixture.state.value = secondState;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).toHaveBeenCalledTimes(1);
      expect(fixture.editor().props.value).toBe('SELECT *\nFROM "public"."items";');
      fixture.props.active = true;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).toHaveBeenCalledTimes(2);
      expect(fixture.runQuery).toHaveBeenLastCalledWith(expect.objectContaining({
        automatic: true, readOnly: true, sql: 'SELECT *\nFROM "public"."orders";'
      }));
      expect(fixture.editor().props.value).toBe('SELECT *\nFROM "public"."orders";');
    } finally {
      await fixture.close();
    }
  });

  it("does not admit a table query after component teardown", async () => {
    const fixture = mountDatabaseWorkspace();
    try {
      expect(fixture.runQuery).not.toHaveBeenCalled();
    } finally {
      await fixture.close();
    }
    fixture.state.value = firstState;
    fixture.props.active = false;
    await flushWorkspace(fixture.runQuery);
    fixture.props.active = true;
    await flushWorkspace(fixture.runQuery);
    expect(fixture.runQuery).not.toHaveBeenCalled();
  });
});

describe("Database Workspace shared ERD hydration", () => {
  const original = { nodes: [{ table: "public.items", x: 10, y: 20 }], revision: 1 };
  const remote = { nodes: [{ table: "public.items", x: 200, y: 300 }], revision: 2 };

  it("applies live layouts without rerunning SQL and catches up when reactivated", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: { ...firstState, layout: original } });
    try {
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.erdLayout).toEqual(original);
      fixture.state.value = { ...firstState, layout: remote };
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.erdLayout).toEqual(remote);
      expect(fixture.runQuery).toHaveBeenCalledTimes(1);
      fixture.props.active = false;
      fixture.state.value = { ...firstState, layout: { ...remote, revision: 3 } };
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.erdLayout.revision).toBe(2);
      fixture.props.active = true;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.erdLayout.revision).toBe(3);
    } finally {
      await fixture.close();
    }
  });

  it("defers remote hydration through a pending save and refuses an older refresh", async () => {
    let finish;
    const saveLayout = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const fixture = mountDatabaseWorkspace({ initialState: { ...firstState, layout: original }, saveLayout });
    try {
      await flushWorkspace(fixture.runQuery);
      const pending = fixture.workspace.saveDiagramLayout({ nodes: [{ table: "public.items", x: 400, y: 500 }] });
      await flushWorkspace(fixture.runQuery);
      fixture.state.value = { ...firstState, layout: { ...remote, revision: 4 } };
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.erdLayout.nodes[0].x).toBe(400);
      finish({ layout: { nodes: [{ table: "public.items", x: 400, y: 500 }], revision: 3 } });
      await pending;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.erdLayout.revision).toBe(4);
      fixture.state.value = { ...firstState, layout: remote };
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.erdLayout.revision).toBe(4);
    } finally {
      await fixture.close();
    }
  });

  it("does not send queued layout writes after unmount", async () => {
    const saveLayout = vi.fn();
    const fixture = mountDatabaseWorkspace({ initialState: { ...firstState, layout: original }, saveLayout });
    try {
      await flushWorkspace(fixture.runQuery);
      const pending = fixture.workspace.saveDiagramLayout(remote);
      await fixture.close();
      await pending;
      expect(saveLayout).not.toHaveBeenCalled();
    } finally { await fixture.close(); }
  });
});

describe("Database view navigation and Colleague awareness", () => {
  it.each([null, "unknown"])("opens the default Overview without replacing the route for %s", async (view) => {
    const fixture = mountDatabaseWorkspace({ view });
    try {
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.activeView).toBe("overview");
      expect(fixture.router.replace).not.toHaveBeenCalled();
      fixture.workspace.activeView = "erd";
      await flushWorkspace(fixture.runQuery);
      expect(fixture.route.query.databaseView).toBe("erd");
      fixture.workspace.activeView = "overview";
      await flushWorkspace(fixture.runQuery);
      expect(fixture.route.query.databaseView).toBe("overview");
    } finally { await fixture.close(); }
  });

  it("hydrates a requested view before data arrives and publishes only its visible semantic state", async () => {
    const fixture = mountDatabaseWorkspace({ view: "erd" });
    try {
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.activeView).toBe("erd");
      expect({ ...fixture.colleagueDatabase.value }).toEqual({ projectSlug: "alpha", sessionId: "database-session", view: "erd", table: "", selectTable: expect.any(Function), screen: "loading" });
      mocks.database.error.value = "Private driver detail";
      expect(fixture.colleagueDatabase.value.screen).toBe("unavailable");
      mocks.database.loading.value = true;
      expect(fixture.colleagueDatabase.value.screen).toBe("loading");
      mocks.database.error.value = "";
      mocks.database.loading.value = false;
      fixture.state.value = firstState;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.colleagueDatabase.value.screen).toBe("workspace");
      expect(fixture.runQuery).not.toHaveBeenCalled();
      fixture.props.active = false;
      await Vue.nextTick();
      expect(fixture.colleagueDatabase.value).toBeNull();
      fixture.props.active = true;
      await Vue.nextTick();
      expect(fixture.colleagueDatabase.value.view).toBe("erd");
    } finally { await fixture.close(); }
    expect(fixture.colleagueDatabase.value).toBeNull();
  });

  it("keeps manual view selection in the URL and preserves SQL drafts across warm navigation", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: firstState });
    try {
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).toHaveBeenCalledTimes(1);
      fixture.workspace.updateSqlText("SELECT a_saved_draft;");
      fixture.workspace.activeView = "overview";
      await flushWorkspace(fixture.runQuery);
      expect(fixture.route.query.databaseView).toBe("overview");
      fixture.props.active = false;
      await Vue.nextTick();
      fixture.route.query = { session: fixture.props.sessionId, databaseView: "data" };
      await Vue.nextTick();
      expect(fixture.colleagueDatabase.value).toBeNull();
      fixture.props.active = true;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.activeView).toBe("data");
      expect(fixture.editor().props.value).toBe("SELECT a_saved_draft;");
      expect(fixture.runQuery).toHaveBeenCalledTimes(1);
      fixture.route.query.databaseView = "erd";
      await flushWorkspace(fixture.runQuery);
      expect(fixture.colleagueDatabase.value.view).toBe("erd");
      delete fixture.route.query.databaseView;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.activeView).toBe("overview");
    } finally { await fixture.close(); }
  });

  it("honours a new subsystem table request without letting its old request override later view navigation", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: firstState, view: "overview", active: false });
    try {
      fixture.props.openRequest = { qualifiedName: firstTable.qualifiedName, sequence: 1 };
      await Vue.nextTick();
      expect(fixture.workspace.activeView).toBe("overview");
      fixture.props.active = true;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.activeView).toBe("erd");
      expect(fixture.route.query.databaseView).toBe("erd");
      fixture.route.query.databaseView = "overview";
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.activeView).toBe("overview");
      fixture.props.active = false;
      await Vue.nextTick();
      fixture.props.active = true;
      await flushWorkspace(fixture.runQuery);
      expect(fixture.workspace.activeView).toBe("overview");
      expect(fixture.runQuery).not.toHaveBeenCalled();
    } finally { await fixture.close(); }
  });
});


describe("Colleague exact Database table selection", () => {
  it("uses the native table read and restores per-table drafts without executing authored SQL", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: { ...firstState,
      schema: { ...firstState.schema, tables: [firstTable, secondTable] } }, view: "overview" });
    try {
      await flushWorkspace(fixture.runQuery);
      const panel = fixture.colleagueDatabase.value;
      expect(fixture.runQuery).not.toHaveBeenCalled();
      panel.selectTable(secondTable.qualifiedName);
      await flushWorkspace(fixture.runQuery);
      expect(panel.table).toBe(secondTable.qualifiedName);
      expect(panel.view).toBe("data");
      expect(fixture.runQuery).toHaveBeenCalledTimes(1);
      expect(fixture.runQuery).toHaveBeenLastCalledWith(expect.objectContaining({
        automatic: true, readOnly: true, sql: 'SELECT *\nFROM "public"."orders";'
      }));
      fixture.workspace.updateSqlText("DELETE FROM public.orders;");
      panel.selectTable(firstTable.qualifiedName);
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).toHaveBeenCalledTimes(2);
      panel.selectTable(secondTable.qualifiedName);
      await flushWorkspace(fixture.runQuery);
      expect(fixture.editor().props.value).toBe("DELETE FROM public.orders;");
      expect(fixture.runQuery).toHaveBeenCalledTimes(2);
      panel.selectTable(secondTable.qualifiedName);
      await flushWorkspace(fixture.runQuery);
      expect(fixture.runQuery).toHaveBeenCalledTimes(2);
      fixture.workspace.activeView = "erd";
      expect(panel.table).toBe("");
    } finally { await fixture.close(); }
  });

  it("rejects unavailable, missing, busy, hidden and disposed selections without executing a query", async () => {
    const fixture = mountDatabaseWorkspace({ view: "overview" });
    const panel = fixture.colleagueDatabase.value;
    try {
      expect(() => panel.selectTable(firstTable.qualifiedName)).toThrow(/not available/);
      fixture.state.value = firstState;
      await flushWorkspace(fixture.runQuery);
      expect(() => panel.selectTable("items")).toThrow(/not in this session/);
      expect(() => panel.selectTable(secondTable.qualifiedName)).toThrow(/not in this session/);
      mocks.database.running.value = true;
      expect(() => panel.selectTable(firstTable.qualifiedName)).toThrow(/query is running/);
      mocks.database.running.value = false;
      fixture.props.active = false;
      await Vue.nextTick();
      expect(() => panel.selectTable(firstTable.qualifiedName)).toThrow(/not available/);
      expect(fixture.runQuery).not.toHaveBeenCalled();
    } finally { await fixture.close(); }
    expect(() => panel.selectTable(firstTable.qualifiedName)).toThrow(/not available/);
    expect(fixture.runQuery).not.toHaveBeenCalled();
  });
});

describe("Database Copilot supplied bounded-task binding", () => {
  it("clears only hydrated history and discards an old session's pending answer and query results", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: { ...firstState, assistant: { available: true } } });
    const pending = Promise.withResolvers();
    try {
      await flushWorkspace(fixture.runQuery);
      mocks.database.askAssistant.mockImplementationOnce(() => pending.promise);
      fixture.workspace.assistantBinding.runtime.value.draft.value = "Explain this table";
      const sending = fixture.workspace.assistantBinding.runtime.value.submit();
      expect(fixture.workspace.assistantBinding.runtime.value.draft.value).toBe("");
      expect(fixture.workspace.assistantAdapter.conversation.turns).toHaveLength(1);
      expect(fixture.workspace.assistantAdapter.delivery).toBeUndefined();
      fixture.workspace.assistantBinding.runtime.value.draft.value = "Keep this draft";
      fixture.props.sessionId = "next-session";
      fixture.state.value = { ...secondState, assistant: { available: true } };
      await flushWorkspace(fixture.runQuery);
      const currentResult = fixture.workspace.queryResult;
      expect(fixture.workspace.assistantAdapter.conversation.turns).toEqual([]);
      expect(fixture.workspace.assistantBinding.runtime.value.draft.value).toBe("Keep this draft");
      pending.resolve({ answer: "Old session answer", sql: "SELECT old_value", queries: [{ result: { rows: [["old"]] } }] });
      expect(await sending).toBeUndefined();
      expect(fixture.workspace.assistantAdapter.conversation.turns).toEqual([]);
      expect(fixture.workspace.queryResult).toBe(currentResult);
      expect(fixture.workspace.assistantBinding.runtime.value.draft.value).toBe("Keep this draft");
      expect(mocks.database.askAssistant).toHaveBeenCalledTimes(1);
      expect(mocks.database.assistantCommand.run.mock.calls[0][0].path)
        .toBe("/api/app/vibe64/database/sessions/database-session/assistant");
    } finally { pending.resolve(null); await fixture.close(); }
  });

  it("keeps a hidden admitted question alive with modifier-Enter and its original table result placement", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: { ...firstState, assistant: { available: true } } });
    const pending = Promise.withResolvers();
    try {
      await flushWorkspace(fixture.runQuery);
      mocks.database.askAssistant.mockImplementationOnce(() => pending.promise);
      fixture.workspace.copilotOpen = true;
      fixture.workspace.assistantBinding.runtime.value.draft.value = "Explain this table";
      const sending = fixture.workspace.assistantBinding.runtime.value.submit();
      expect(fixture.workspace.assistantAdapter.composer.submitOnEnter).toBe(false);
      expect(fixture.workspace.assistantAdapter.composer.submitOnModifierEnter).toBe(true);
      expect(fixture.workspace.assistantAdapter.composer.pending).toBe(true);
      fixture.workspace.copilotOpen = false;
      fixture.state.value = { ...firstState, assistant: { available: false } };
      await Vue.nextTick();
      const rows = { kind: "result-set", rows: [["copilot result"]] };
      pending.resolve({ answer: "Kept hidden reply", intent: "answer", sql: "SELECT value", queries: [{ result: rows }] });
      expect(await sending).toBeUndefined();
      const turns = fixture.workspace.assistantAdapter.conversation.turns;
      expect(turns).toHaveLength(1);
      expect(turns[0].user).toMatchObject({ text: "Explain this table", table: "public.items" });
      expect(turns[0].assistant).toMatchObject({ text: "Kept hidden reply", sql: "SELECT value", intent: "answer" });
      expect(turns[0].messages).toHaveLength(2);
      expect(fixture.workspace.queryResult).toEqual(rows);
      expect(fixture.workspace.copilotOpen).toBe(false);
      expect(fixture.workspace.assistantAdapter.delivery).toBeUndefined();
      expect(mocks.database.askAssistant).toHaveBeenCalledTimes(1);
    } finally { pending.resolve(null); await fixture.close(); }
  });

  it("retains an unanswered local row and the original command error without a receipt or automatic retry", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: { ...firstState, assistant: { available: true } } });
    try {
      await flushWorkspace(fixture.runQuery);
      const failure = new Error("The original command failed.");
      mocks.database.askAssistant.mockRejectedValueOnce(failure);
      fixture.workspace.assistantBinding.runtime.value.draft.value = "First question";
      await expect(fixture.workspace.assistantBinding.runtime.value.submit()).rejects.toBe(failure);
      expect(fixture.workspace.assistantBinding.runtime.value.draft.value).toBe("");
      expect(fixture.workspace.assistantAdapter.conversation.turns).toHaveLength(1);
      expect(fixture.workspace.assistantAdapter.conversation.turns[0].user.text).toBe("First question");
      expect(fixture.workspace.assistantAdapter.conversation.turns[0].assistant).toBeUndefined();
      expect(fixture.workspace.assistantAdapter.delivery).toBeUndefined();
      await Vue.nextTick();
      expect(mocks.database.askAssistant).toHaveBeenCalledTimes(1);
      fixture.workspace.assistantBinding.runtime.value.draft.value = "Second question";
      expect(await fixture.workspace.assistantBinding.runtime.value.submit()).toBeUndefined();
      expect(mocks.database.askAssistant.mock.calls[1][0]).toEqual([
        { content: "First question", role: "user", table: "public.items" },
        { content: "Second question", role: "user", table: "public.items" }
      ]);
      expect(mocks.database.askAssistant).toHaveBeenCalledTimes(2);
    } finally { await fixture.close(); }
  });
});

describe("Database result cells and saved snippets", () => {
  it("tells the person that one click edits a cell, as the results subtitle says", () => {
    const part = mountPart(DatabaseQueryResults, {
      queryResult: {
        kind: "result-set", durationMs: 4, columns: [{ index: 0, label: "name", databaseType: "text" }],
        rows: [["Ada"]],
        edits: {
          columns: [{ column: "name", source: 0 }], rows: [[0]],
          sources: [{
            deletable: false, keys: [{ columns: [{ column: "name", index: 0 }], name: "people_name_key", primary: false }],
            noKeyReason: "", table: { name: "people", schema: "public" }
          }]
        }
      }
    });
    try {
      const cell = allNodes(part.container).find((node) => node.type === "td" && /editable/u.test(String(node.props.class)));
      expect(nodeText(part.container)).toContain("click one to change its source value");
      expect(cell.props.title).toBe("Click to edit the physical source value");
    } finally { part.unmount(); }
  });

  it("offers Load and Delete snippet as two separate buttons, neither inside the other", () => {
    const onLoadSql = vi.fn();
    const onRemoveSnippet = vi.fn();
    const part = mountPart(DatabaseNavigator, {
      history: [], schema: firstState.schema, tab: "saved", onLoadSql, onRemoveSnippet,
      snippets: [{ id: "snippet-1", name: "Open orders", sql: "SELECT * FROM orders;", updatedAt: "2026-12-01T10:00:00.000Z" }]
    });
    try {
      const buttons = allNodes(part.container).filter((node) => node.type === "button");
      for (const button of buttons) {
        expect(allNodes(button).slice(1).some((inner) => inner.type === "button" || inner.props?.role === "button")).toBe(false);
      }
      const remove = buttons.find((node) => node.props["aria-label"] === "Delete snippet Open orders");
      remove.props.onClick({ stopPropagation() {} });
      expect(onRemoveSnippet).toHaveBeenCalledWith("snippet-1");
      expect(onLoadSql).not.toHaveBeenCalled();
      const load = buttons.find((node) => nodeText(node).includes("Open orders") && node !== remove);
      load.props.onClick({});
      expect(onLoadSql).toHaveBeenCalledWith("SELECT * FROM orders;");
    } finally { part.unmount(); }
  });
});
