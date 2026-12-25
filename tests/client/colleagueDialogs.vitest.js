import * as Vue from "vue";
import { afterEach, expect, it } from "vitest";
import { allNodes, compileClientRender, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

import OperationsDialog from "../../packages/vibe64-colleague/src/client/ColleagueOperationsDialog.vue";
import WatchesDialog from "../../packages/vibe64-colleague/src/client/ColleagueWatchesDialog.vue";

// What Colleague's Operations and Watches dialogs say in words: a receipt's status and time as a person reads them,
// and an assignment's turns left counted and spelled right whatever the record holds.
const folder = new URL("../../packages/vibe64-colleague/src/client/", import.meta.url).pathname;
compileClientRender(OperationsDialog, `${folder}ColleagueOperationsDialog.vue`, "operations");
compileClientRender(WatchesDialog, `${folder}ColleagueWatchesDialog.vue`, "watches");

let app;
afterEach(() => app?.unmount());

function mount(component, props) {
  const root = { children: [], parent: null, props: {}, tag: "root" };
  app = createTreeRenderer({ camelizeProps: true }).createApp(component, props);
  app.config.warnHandler = () => {};
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.mount(root);
  const text = () => textOf(root).replace(/\s+/gu, " ").trim();
  return { text, items: () => allNodes(root).filter((node) => node.tag === "li") };
}

const AT = "2026-12-24T09:14:03.221Z";

it("the operations list says what each status means and shows the time as a person reads it", () => {
  const view = mount(OperationsDialog, { operations: [
    { id: "a", label: "Save", status: "unknown", at: AT, error: "The outcome could not be verified." },
    { id: "b", label: "Publish", status: "failed", at: AT },
    { id: "c", label: "Rename", status: "completed", at: "not a time" },
    { id: "d", label: "Build", status: "executing" }
  ] });
  const [unknown, failed, completed, executing] = view.items().map((item) => textOf(item).replace(/\s+/gu, " ").trim());
  expect(unknown).toMatch(/^Save · Outcome not recorded · /u);
  expect(failed).toMatch(/^Publish · Failed · /u);
  expect(completed).toBe("Rename · Done");
  expect(executing).toBe("Build · Running");
  expect(view.text()).not.toMatch(/unknown|2026-12-24T|\.221Z/u);
});

it("an assignment says how many turns are left in the singular, never NaN or a negative count", () => {
  const view = mount(WatchesDialog, { watches: [], assignments: [
    { assignmentId: "1", projectSlug: "shop", status: "active", turnLimit: 5, turnsUsed: 4, summary: "s1", criteria: "c1" },
    { assignmentId: "2", projectSlug: "blog", status: "active", turnLimit: 5, turnsUsed: 2, summary: "s2", criteria: "c2" },
    { assignmentId: "3", projectSlug: "docs", status: "active", turnLimit: 3, turnsUsed: 4, summary: "s3", criteria: "c3" },
    { assignmentId: "4", projectSlug: "app", status: "active", turnLimit: 3, summary: "s4", criteria: "c4" }
  ] });
  const [one, three, over, missing] = view.items().map((item) => textOf(item).replace(/\s+/gu, " ").trim());
  expect(one).toContain("shop · active · 1 turn left");
  expect(one).not.toContain("1 turns");
  expect(three).toContain("blog · active · 3 turns left");
  expect(over).toContain("docs · active · 0 turns left");
  expect(missing).not.toMatch(/NaN|turns? left/u);
  expect(view.text()).not.toMatch(/NaN|-\d/u);
});
