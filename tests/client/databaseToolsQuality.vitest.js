import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import { allNodes, compileClientRender, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";
import { writeClipboardText } from "../../packages/vibe64-core/src/shared/pageClipboard.js";
import { VIBE64_COLLEAGUE_DATABASE_KEY } from "../../src/lib/vibe64AssistantHost.js";

// What the database tools' states and refusals tell the person: an empty result against an empty search, a re-run in
// progress, a long value, the table list and saved queries before and after a search, unnamed insert fields, the
// selected table for assistive technology, the focus a copy returns, counts in the singular, an empty schema, touch
// targets, and why AI is unavailable.
const mocks = vi.hoisted(() => ({ database: null, overviewAttrs: null, route: null, router: null }));
vi.mock("vue-router", () => ({ useRoute: () => mocks.route, useRouter: () => mocks.router }));

vi.mock("../../packages/vibe64-database-tools/src/client/composables/useVibe64DatabaseTools.js", () => ({
  useVibe64DatabaseTools: () => mocks.database
}));
vi.mock("../../packages/vibe64-database-tools/src/client/components/DatabaseErd.vue", () => ({
  default: { render: () => null }
}));
// The overview keeps what the workspace passes it, for a test to read.
vi.mock("../../packages/vibe64-database-tools/src/client/components/DatabaseOverview.vue", () => ({
  default: { inheritAttrs: false, setup(_props, { attrs }) { mocks.overviewAttrs = attrs; return () => null; } }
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

import DatabaseErdNode from "../../packages/vibe64-database-tools/src/client/components/DatabaseErdNode.vue";
import DatabaseTableList from "../../packages/vibe64-database-tools/src/client/components/DatabaseTableList.vue";
import Vibe64DatabaseWorkspace from "../../packages/vibe64-database-tools/src/client/components/Vibe64DatabaseWorkspace.vue";
import DatabaseCopilotPanel from "../../packages/vibe64-database-tools/src/client/components/DatabaseCopilotPanel.vue";
import DatabaseFilterDialog from "../../packages/vibe64-database-tools/src/client/components/DatabaseFilterDialog.vue";
import DatabaseNavigator from "../../packages/vibe64-database-tools/src/client/components/DatabaseNavigator.vue";
import DatabaseQueryEditor from "../../packages/vibe64-database-tools/src/client/components/DatabaseQueryEditor.vue";
import DatabaseQueryResults from "../../packages/vibe64-database-tools/src/client/components/DatabaseQueryResults.vue";
import DatabaseRowDialogs from "../../packages/vibe64-database-tools/src/client/components/DatabaseRowDialogs.vue";

// Real component setups/templates for the workspace and its parts; database operations and heavyweight
// presentation stay at test boundaries.
const componentsFolder = new URL("../../packages/vibe64-database-tools/src/client/components/", import.meta.url);
for (const [component, file] of [
  [Vibe64DatabaseWorkspace, "Vibe64DatabaseWorkspace.vue"],
  [DatabaseCopilotPanel, "DatabaseCopilotPanel.vue"],
  [DatabaseFilterDialog, "DatabaseFilterDialog.vue"],
  [DatabaseNavigator, "DatabaseNavigator.vue"],
  [DatabaseQueryEditor, "DatabaseQueryEditor.vue"],
  [DatabaseQueryResults, "DatabaseQueryResults.vue"],
  [DatabaseRowDialogs, "DatabaseRowDialogs.vue"],
  [DatabaseErdNode, "DatabaseErdNode.vue"],
  [DatabaseTableList, "DatabaseTableList.vue"]
]) {
  compileClientRender(component, new URL(file, componentsFolder).pathname, "database-tools-quality");
}
const componentSource = (file) => readFileSync(new URL(file, componentsFolder), "utf8");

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

let mounted = null;
afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

function mount(component, props, { ref = null } = {}) {
  const app = createTreeRenderer().createApp({ setup: () => () => Vue.h(component, { ...props, ref }) });
  for (const [name, tag] of [
    ["VBtn", "button"], ["VBtnToggle", "div"], ["VIcon", "span"], ["VTextField", "input"], ["VCheckbox", "input"],
    ["VSkeletonLoader", "div"], ["VAlert", "aside"], ["VSpacer", "span"], ["VDialog", "dialog"], ["VCard", "article"],
    ["VCardTitle", "header"], ["VCardText", "div"], ["VCardActions", "footer"], ["VProgressLinear", "progress"]
  ]) app.component(name, passthroughComponent(tag));
  app.config.warnHandler = () => {};
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  const root = { children: [], parent: null, props: {}, tag: "root" };
  app.mount(root);
  mounted = app;
  return root;
}

const tag = (root, name) => allNodes(root).filter((node) => node.tag === name);
const buttonWithText = (root, text) => tag(root, "button").find((node) => textOf(node).trim() === text);
const resultSet = (rows, extra = {}) => ({
  kind: "result-set", durationMs: 3, columns: [{ index: 0, label: "note", databaseType: "text" }], rows,
  edits: { columns: [{ reason: "Read-only: computed column" }], rows: rows.map(() => []), sources: [] }, ...extra
});
// The edit metadata of a result whose one column is its table's key: every cell is editable.
const editableEdits = (rows) => ({
  columns: [{ column: "note", source: 0 }],
  rows: rows.map(() => [0]),
  sources: [{
    deletable: true, keys: [{ columns: [{ column: "note", index: 0 }], name: "notes_pkey", primary: true }],
    noKeyReason: "", table: { name: "notes", schema: "public" }
  }]
});
const table = (name, extra = {}) => ({ schema: "public", name, qualifiedName: `public.${name}`, kind: "table", comment: "", columns: [], ...extra });

describe("Database query results", () => {
  it("says a query returned no rows, rather than blaming a search nobody used", () => {
    const text = textOf(mount(DatabaseQueryResults, { queryResult: resultSet([]) }));
    expect(text).toContain("The query returned no rows.");
    expect(text).not.toContain("match this search");
  });

  it("offers clearing the search when it hides every row", () => {
    const onSearch = vi.fn();
    const root = mount(DatabaseQueryResults, { queryResult: resultSet([["alpha"]]), search: "zzz", "onUpdate:search": onSearch });
    expect(textOf(root)).toContain("No result rows match this search.");
    expect(textOf(root)).not.toContain("The query returned no rows.");
    buttonWithText(root, "Clear search").props.onClick();
    expect(onSearch).toHaveBeenCalledWith("");
  });

  // The server returns at most 500 rows of a larger result, and the search finds only in those: a value in row 501 or
  // later is never found, so a miss there is not "no row matches" (26 Dec 2026 data pass).
  it("says a search that misses a limited result looked only in the rows loaded, and how to search them all", () => {
    const rows = Array.from({ length: 500 }, (_, index) => [`row ${index}`]);
    const root = mount(DatabaseQueryResults, {
      queryResult: resultSet(rows, { truncated: true, rowCountMoreThan: 500 }), search: "zzz"
    });
    const text = textOf(root);
    expect(text).not.toContain("No result rows match this search.");
    expect(text).toContain("None of the 500 rows loaded match this search.");
    expect(text).toContain("add a WHERE condition");
    expect(buttonWithText(root, "Clear search")).toBeTruthy();
  });

  it("shows a re-run in progress over the previous result, and nothing once it is done", () => {
    const running = mount(DatabaseQueryResults, { queryResult: resultSet([["alpha"]]), running: true });
    const section = tag(running, "section")[0];
    expect(section.props["aria-busy"]).toBe("true");
    expect(String(section.props.class)).toContain("database-workspace__results--running");
    expect(tag(running, "progress")).toHaveLength(1);
    mounted.unmount();
    const idle = mount(DatabaseQueryResults, { queryResult: resultSet([["alpha"]]), running: false });
    expect(tag(idle, "section")[0].props["aria-busy"]).toBeUndefined();
    expect(tag(idle, "progress")).toHaveLength(0);
  });

  it("keeps the full value of a truncated cell readable on hover, editable or not", () => {
    const long = `${"long text ".repeat(20)}end`;
    const readOnly = mount(DatabaseQueryResults, { queryResult: resultSet([[long]]) });
    expect(allNodes(readOnly).find((node) => node.tag === "span" && node.props.title === long)).toBeTruthy();
    expect(tag(readOnly, "td")[0].props.title).toBe("Read-only: computed column");
    mounted.unmount();
    const editable = mount(DatabaseQueryResults, { queryResult: resultSet([[long]], { edits: editableEdits([[long]]) }) });
    expect(tag(editable, "button").find((node) => node.props.class === "database-workspace__cell-editor").props.title).toBe(long);
  });
});

describe("Database table list", () => {
  it("says a database has no tables, and a search that matches none offers clearing it", () => {
    const empty = mount(DatabaseTableList, { schema: { schemas: [{ name: "public" }], tables: [] }, search: "" });
    expect(textOf(empty)).toContain("This database has no tables yet.");
    expect(textOf(empty)).not.toContain("match");
    mounted.unmount();

    const onClear = vi.fn();
    const schema = { schemas: [{ name: "public" }], tables: [table("orders")] };
    const searched = mount(DatabaseTableList, { schema, search: "zzz", onClearSearch: onClear });
    expect(textOf(searched)).toContain("No tables or views match “zzz”.");
    buttonWithText(searched, "Clear search").props.onClick();
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("marks the selected table for assistive technology, not by colour alone", () => {
    const schema = { schemas: [{ name: "public" }], tables: [table("orders"), table("items")] };
    const root = mount(DatabaseTableList, { schema, selectedTableName: "public.items" });
    const buttons = tag(root, "button").filter((node) => /database-workspace__table-button\b/u.test(String(node.props.class)));
    expect(buttons.map((node) => [textOf(node).includes("items"), node.props["aria-current"]])).toEqual([[false, undefined], [true, "true"]]);
  });
});

describe("Database navigator", () => {
  const navigator = (extra) => ({ history: [], schema: { schemas: [{ name: "public" }], tables: [table("orders")] }, snippets: [], ...extra });

  it("tells a first-time person how a query gets saved", () => {
    expect(textOf(mount(DatabaseNavigator, navigator({ tab: "saved" })))).toContain("No saved queries yet. Write SQL in Data and choose Save.");
  });

  it("clears the table search from the list's own Clear search", () => {
    const onSearch = vi.fn();
    const root = mount(DatabaseNavigator, navigator({ search: "zzz", "onUpdate:search": onSearch }));
    buttonWithText(root, "Clear search").props.onClick();
    expect(onSearch).toHaveBeenCalledWith("");
  });
});

describe("Database insert dialog", () => {
  it("names each value field by its column", async () => {
    const dialogs = Vue.ref(null);
    const root = mount(DatabaseRowDialogs, {
      deleteRow: vi.fn(), insertRow: vi.fn(), searchLookup: vi.fn(), updateCell: vi.fn(),
      selectedTable: table("orders", { columns: [{ name: "id", nativeType: "integer" }, { name: "note", nativeType: "text" }] })
    }, { ref: dialogs });
    dialogs.value.openInsertDialog();
    await Vue.nextTick();
    const fields = tag(root, "input").filter((node) => node.props.persistentHint !== undefined || "persistent-hint" in node.props);
    expect(fields.map((node) => node.props["aria-label"])).toEqual(["Value for id", "Value for note"]);
  });
});

describe("Fallback copy", () => {
  it("returns focus to the control that was pressed", async () => {
    const pressed = { focus: vi.fn() };
    const textarea = { style: {}, setAttribute() {}, select() {}, remove() {} };
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("document", {
      activeElement: pressed, body: { append() {} }, createElement: () => textarea, execCommand: () => true
    });
    try {
      expect(await writeClipboardText("npm test")).toBe(true);
      expect(pressed.focus).toHaveBeenCalledWith({ preventScroll: true });
    } finally { vi.unstubAllGlobals(); }
  });
});

// The diagram, the overview and the SQL editor load drawing and editing libraries a rendered test cannot stand in
// for, so their template and style text is read.
describe("Database tools source states", () => {
  it("explains why a new diagram view cannot be saved at the limit", () => {
    const source = componentSource("DatabaseErd.vue");
    expect(source).toContain("You have 20 saved views, the most allowed. Delete one or reuse a name.");
    expect(source).toMatch(/const viewLimitReached = computed\(\(\) => !matchingView\.value && views\.value\.length >= 20\)/u);
    expect(source).toContain(':error="viewLimitReached" :hint="viewDialogHint"');
  });

  it("says why the overview's AI buttons are disabled", () => {
    const source = componentSource("DatabaseOverview.vue");
    expect(source).toMatch(/<p v-if="!assistantAvailable"[^>]*>AI actions are unavailable\. \{\{ assistantUnavailableCopy \}\}<\/p>/u);
    expect(source.match(/:disabled="!assistantAvailable" :title="assistantAvailable \? undefined : assistantUnavailableCopy"/gu)).toHaveLength(3);
    expect(source).toContain("assistantUnavailableCopy: { type: String");
  });

  it("keeps a visible focus ring on the SQL editor", () => {
    expect(componentSource("DatabaseSqlEditor.vue")).toMatch(/\.database-sql-editor:focus-within \{\s*outline: 2px solid rgb\(var\(--v-theme-primary\)\);/u);
  });
});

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
const firstState = {
  connection: { database: "audit_database" },
  schema: { engine: "postgresql", schemas: [{ name: "public" }], tables: [firstTable], relationships: [] },
  workspace: { history: [], snippets: [] }
};

// Quality pass: the database tools' counts, empty schema and touch targets.
const templateOf = (file) => parse(componentSource(file), { filename: file }).descriptor.template.content;
const buttons = (container) => allNodes(container).filter((node) => node.type === "button");

describe("Database tools count words", () => {
  it("writes one row, one affected row, one object, one field and one column in the singular", async () => {
    const one = mountPart(DatabaseQueryResults, { queryResult: { kind: "result-set", columns: [{ index: 0, label: "id", databaseType: "int" }], rows: [[1]], fullRowCount: 1, durationMs: 2 } });
    try { expect(nodeText(one.container)).toContain("1 row"); expect(nodeText(one.container)).not.toContain("1 rows"); } finally { one.unmount(); }
    const more = mountPart(DatabaseQueryResults, { queryResult: { kind: "result-set", columns: [], rows: [], fullRowCount: null, rowCountMoreThan: 1, durationMs: 2 } });
    try { expect(nodeText(more.container)).toContain("More than 1 row"); expect(nodeText(more.container)).not.toContain("1 rows"); } finally { more.unmount(); }
    const many = mountPart(DatabaseQueryResults, { queryResult: { kind: "result-set", columns: [], rows: [], fullRowCount: 2, durationMs: 2 } });
    try { expect(nodeText(many.container)).toContain("2 rows"); } finally { many.unmount(); }
    const command = mountPart(DatabaseQueryResults, { queryResult: { kind: "command", command: "UPDATE", affectedRows: 1, durationMs: 3 } });
    try {
      expect(nodeText(command.container)).toContain("1 affected row ·");
      expect(nodeText(command.container)).not.toContain("1 affected rows");
    } finally { command.unmount(); }

    const table = { schema: "public", name: "items", qualifiedName: "public.items", kind: "table", comment: "", columns: [{ name: "id", nativeType: "int" }] };
    const list = mountPart(DatabaseTableList, { schema: { schemas: [{ name: "public" }], tables: [table] }, search: "" });
    try { expect(nodeText(list.container)).toContain("table · 1 field"); expect(nodeText(list.container)).not.toContain("1 fields"); } finally { list.unmount(); }

    const node = (columns) => mountPart(DatabaseErdNode, { id: "public.items", data: {
      table, columns, relationshipPorts: [], primaryColumns: new Set(), foreignColumns: new Set(), uniqueColumns: new Set(),
      columnMode: "all", collapsed: false, pinned: false, keyColumnCount: 1, onPin() {}, onToggle() {}, onExpand() {}
    } });
    const card = node([{ name: "id", nativeType: "int" }]);
    try { expect(nodeText(card.container)).toContain("1 column"); expect(nodeText(card.container)).not.toContain("1 columns"); } finally { card.unmount(); }
    const wide = node([{ name: "id", nativeType: "int" }, { name: "name", nativeType: "text" }]);
    try { expect(nodeText(wide.container)).toContain("2 columns"); } finally { wide.unmount(); }
  });

  it("writes a one-table schema's header as one object", async () => {
    const fixture = mountDatabaseWorkspace({ initialState: firstState, view: "data" });
    try {
      await flushWorkspace(fixture.runQuery);
      expect(nodeText(fixture.container)).toContain("1 object · refreshed");
      expect(nodeText(fixture.container)).not.toContain("1 objects");
    } finally { await fixture.close(); }
  });

  it("writes the diagram's and overview's counts through the same helper", () => {
    expect(templateOf("DatabaseErd.vue")).toContain("countText(selectedNode.data.table.columns.length, 'column')");
    expect(componentSource("DatabaseErd.vue")).toContain('countText(group.tables.length, "table")');
    expect(templateOf("DatabaseErdNode.vue")).toContain('countText(data.columns.length, "column")');
    const overview = templateOf("DatabaseOverview.vue");
    expect(overview).toContain('countText(actorSchema.tables.length, "table")');
    expect(overview).toContain('countText(graph.coverage.others.length, "ungrouped table")');
    expect(overview).toContain('countText(data.count, "table")');
    expect(overview).toContain('countText(graph.coverage.missingRelationships.length, "main connection")');
  });
});

describe("Database tools empty schema", () => {
  it("says the ERD and the overview have no tables yet and offers the Data view", () => {
    for (const file of ["DatabaseErd.vue", "DatabaseOverview.vue"]) {
      const template = templateOf(file);
      expect(() => compile(template, { mode: "module" }), file).not.toThrow();
      expect(template, file).toContain("No tables yet");
      expect(template, file).toContain("Create some with SQL in Data, then Refresh schema.");
      expect(template, file).toContain("emit('open-data')");
    }
    expect(templateOf("DatabaseErd.vue")).toContain('v-if="!schema.tables?.length"');
    expect(templateOf("DatabaseOverview.vue")).toContain('v-if="!graph.groups.length" class="database-overview__empty" role="status"');
    expect(templateOf("Vibe64DatabaseWorkspace.vue").match(/@open-data="activeView = 'data'"/gu)).toHaveLength(2);
  });
});

describe("Database tools touch targets", () => {
  // Material 3 in JSKIT: every button keeps a 48dp touch target around it, so a component sets no height on one.
  const fixedButtonSize = (file) => {
    const style = componentSource(file).slice(componentSource(file).indexOf("<style"));
    return [...style.matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
      .filter(([, selectors, body]) => /v-btn|touch-target/u.test(selectors) && /(^|[\s;])(min-)?height\s*:/u.test(body))
      .map(([rule]) => rule.trim());
  };

  it("makes the destructive icon buttons small, with JSKIT's own 48dp touch target and no fixed size", () => {
    const result = mountPart(DatabaseQueryResults, { queryResult: { kind: "result-set", columns: [{ index: 0, label: "id", databaseType: "int" }], rows: [[1]], fullRowCount: 1, durationMs: 2 } });
    try {
      const remove = buttons(result.container).find((node) => node.props.title === "Delete source row");
      expect(remove.props.size).toBe("small");
      expect(remove.props["aria-label"]).toBe("Delete source row");
    } finally { result.unmount(); }
    const navigator = mountPart(DatabaseNavigator, {
      history: [], snippets: [{ id: "s1", name: "Orders", sql: "select 1", updatedAt: "2026-12-01T10:00:00Z" }], schema: { schemas: [], tables: [] }, tab: "saved"
    });
    try {
      const remove = buttons(navigator.container).find((node) => node.props.title === "Delete snippet");
      expect(remove.props.size).toBe("small");
    } finally { navigator.unmount(); }
    for (const file of ["DatabaseQueryResults.vue", "DatabaseNavigator.vue"]) expect(fixedButtonSize(file), file).toEqual([]);
  });

  it("makes the diagram cards' pin and collapse buttons small, with JSKIT's own 48dp touch target and no fixed size", () => {
    const table = { schema: "public", name: "items", qualifiedName: "public.items", kind: "table", comment: "", columns: [] };
    const card = mountPart(DatabaseErdNode, { id: "public.items", data: {
      table, columns: [], relationshipPorts: [], primaryColumns: new Set(), foreignColumns: new Set(), uniqueColumns: new Set(),
      columnMode: "all", collapsed: false, pinned: false, keyColumnCount: 1, onPin() {}, onToggle() {}, onExpand() {}
    } });
    try {
      const icons = buttons(card.container).filter((node) => ["Pin table", "Collapse table"].includes(node.props["aria-label"]));
      expect(icons.map((node) => node.props["aria-label"])).toEqual(["Pin table", "Collapse table"]);
      expect(icons.map((node) => node.props.size)).toEqual(["small", "small"]);
    } finally { card.unmount(); }
    expect(fixedButtonSize("DatabaseErdNode.vue")).toEqual([]);
  });
});

describe("Database overview's unavailable assistant", () => {
  it("gets the server's own message for why AI is unavailable, not the overview's default", async () => {
    mocks.overviewAttrs = null;
    const message = "The owner turned off AI for this project. Database browsing and editing work without AI.";
    const fixture = mountDatabaseWorkspace({ initialState: { ...firstState, assistant: { message } }, view: "overview" });
    try {
      await flushWorkspace(fixture.runQuery);
      expect(mocks.overviewAttrs, "the overview is shown").toBeTruthy();
      expect(mocks.overviewAttrs["assistant-unavailable-copy"] ?? mocks.overviewAttrs.assistantUnavailableCopy).toBe(message);
    } finally { await fixture.close(); }
  });
});
