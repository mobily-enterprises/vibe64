import { readFileSync } from "node:fs";
import { parse } from "@vue/compiler-sfc";
import { createRenderer, h, nextTick, reactive, ref, ssrContextKey } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/composables/useVibe64ProjectScope.js", () => ({ useVibe64ProjectSlug: () => ref("books") }));

const { default: RuntimeConfigRecordsTable } = await import("../../src/components/studio/RuntimeConfigRecordsTable.vue");

let app;
afterEach(() => {
  app?.unmount();
  app = null;
});

// Mounts the person's rows with live props, so a refresh can replace the
// records while the rows stay mounted, as the Env panel does after a save.
function mountRows(initialProps) {
  const node = () => ({});
  const renderer = createRenderer({ createComment: node, createElement: node, createText: node, setText() {}, setElementText() {},
    patchProp() {}, insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  const props = reactive({ environmentLabel: "development", saveBusy: false, showActions: true, ...initialProps });
  const Rows = { ...RuntimeConfigRecordsTable, render: () => null };
  app = renderer.createApp({ render: () => h(Rows, { ...props }) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return { props, rows: app._instance.subTree.component.setupState };
}

// The row's Save and Remove bindings (:disabled and v-pending), evaluated for one record.
function buttons(rows, record) {
  return {
    remove: { disabled: rows.writeBusy && !rows.rowPending(record, "remove"), pending: rows.rowPending(record, "remove") },
    save: { disabled: !rows.draftTouched(record) || (rows.writeBusy && !rows.rowPending(record, "save")), pending: rows.rowPending(record, "save") }
  };
}

const API_URL = { editable: true, key: "API_URL", scope: "dev", source: "user", value: "https://old.example.test", valuePresent: true };
const SHOP_NAME = { editable: true, key: "SHOP_NAME", scope: "dev", source: "user", value: "Books", valuePresent: true };

describe("saving one Env row", () => {
  it("shows progress on that row alone, waits the others and keeps their drafts through the refresh", async () => {
    let finish;
    const onSaveRecord = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    const { props, rows } = mountRows({ onSaveRecord, records: [API_URL, SHOP_NAME] });
    rows.setDraftValue(API_URL, "https://new.example.test");
    rows.setDraftValue(SHOP_NAME, "Books & more");
    expect(buttons(rows, SHOP_NAME).save).toEqual({ disabled: false, pending: false });

    const saving = rows.saveRecord(API_URL);
    await nextTick();
    expect(onSaveRecord).toHaveBeenCalledWith({ record: API_URL, value: "https://new.example.test" });
    expect(buttons(rows, API_URL)).toEqual({ remove: { disabled: true, pending: false }, save: { disabled: false, pending: true } });
    expect(buttons(rows, SHOP_NAME)).toEqual({ remove: { disabled: true, pending: false }, save: { disabled: true, pending: false } });
    expect(rows.draftValue(API_URL)).toBe("https://new.example.test");
    expect(await rows.saveRecord(SHOP_NAME)).toBe(false);
    expect(onSaveRecord).toHaveBeenCalledTimes(1);

    // Progress ends once the value is written; the row shows it until the
    // quiet refresh swaps in new records while the rows stay mounted.
    finish();
    expect(await saving).toBe(true);
    expect(buttons(rows, API_URL)).toEqual({ remove: { disabled: false, pending: false }, save: { disabled: true, pending: false } });
    expect(rows.draftTouched(API_URL)).toBe(false);
    expect(rows.recordValueLabel(API_URL)).toBe("https://new.example.test");
    expect(rows.draftValue(SHOP_NAME)).toBe("Books & more");
    expect(buttons(rows, SHOP_NAME).save).toEqual({ disabled: false, pending: false });

    props.records = [{ ...API_URL, value: "https://refreshed.example.test" }, { ...SHOP_NAME }];
    await nextTick();
    expect(rows.recordValueLabel(props.records[0]), "the refreshed record replaces the saved value").toBe("https://refreshed.example.test");
    expect(rows.draftValue(SHOP_NAME)).toBe("Books & more");
  });

  it("shows a saved secret as hidden until the refresh", async () => {
    const TOKEN = { editable: true, key: "API_TOKEN", scope: "dev", secret: true, source: "user", value: "", valuePresent: false };
    const { rows } = mountRows({ onSaveRecord: async () => {}, records: [TOKEN] });
    expect(rows.recordValueLabel(TOKEN)).toBe("");
    rows.setDraftValue(TOKEN, "sk-new");
    expect(await rows.saveRecord(TOKEN)).toBe(true);
    expect(rows.recordValueLabel(TOKEN)).toBe("••••••••");
  });

  it("keeps the typed value and shows the failure inline on that row only", async () => {
    const onSaveRecord = vi.fn(async () => {
      throw new Error("API_URL must be a URL.");
    });
    const { rows } = mountRows({ onSaveRecord, records: [API_URL, SHOP_NAME] });
    rows.setDraftValue(API_URL, "not a url");

    expect(await rows.saveRecord(API_URL)).toBe(false);
    expect(rows.draftValue(API_URL)).toBe("not a url");
    expect(rows.rowError(API_URL)).toBe("API_URL must be a URL.");
    expect(rows.rowError(SHOP_NAME)).toBe("");
    expect(buttons(rows, API_URL).save).toEqual({ disabled: false, pending: false });
    rows.setDraftValue(API_URL, "https://fixed.example.test");
    expect(rows.rowError(API_URL)).toBe("");
  });

  it("keeps an edit typed while the save was in flight", async () => {
    let finish;
    const { rows } = mountRows({ onSaveRecord: () => new Promise((resolve) => { finish = resolve; }), records: [API_URL] });
    rows.setDraftValue(API_URL, "https://first.example.test");
    const saving = rows.saveRecord(API_URL);
    rows.setDraftValue(API_URL, "https://second.example.test");
    finish();
    expect(await saving).toBe(true);
    expect(rows.draftValue(API_URL)).toBe("https://second.example.test");
  });

  it("removes with progress and errors on that row alone, and another write only waits the rows", async () => {
    let fail;
    const onRemoveRecord = vi.fn(() => new Promise((_resolve, reject) => { fail = reject; }));
    const { props, rows } = mountRows({ onRemoveRecord, onSaveRecord: vi.fn(), records: [API_URL, SHOP_NAME] });
    rows.setDraftValue(API_URL, "https://draft.example.test");

    const removing = rows.removeRecord(SHOP_NAME);
    await nextTick();
    expect(onRemoveRecord).toHaveBeenCalledWith(SHOP_NAME);
    expect(buttons(rows, SHOP_NAME).remove).toEqual({ disabled: false, pending: true });
    expect(buttons(rows, API_URL)).toEqual({ remove: { disabled: true, pending: false }, save: { disabled: true, pending: false } });
    fail(new Error("SHOP_NAME could not be removed."));
    expect(await removing).toBe(false);
    expect(rows.rowError(SHOP_NAME)).toBe("SHOP_NAME could not be removed.");
    expect(rows.draftValue(API_URL)).toBe("https://draft.example.test");

    props.saveBusy = true;
    await nextTick();
    for (const record of [API_URL, SHOP_NAME]) {
      expect(buttons(rows, record).remove).toEqual({ disabled: true, pending: false });
      expect(buttons(rows, record).save.pending).toBe(false);
      expect(buttons(rows, record).save.disabled).toBe(true);
    }
  });

  it("says Revealing… on the secret being revealed, by its visible label and its accessible name", async () => {
    const TOKEN = { editable: true, key: "API_TOKEN", scope: "dev", secret: true, source: "user", value: "", valuePresent: true };
    const { props, rows } = mountRows({ records: [TOKEN], secretRevealBusyKey: "API_TOKEN", secretRevealEnabled: true });
    expect(rows.secretVisibilityAction(TOKEN)).toBe("Revealing…");
    expect(rows.secretVisibilityLabel(TOKEN)).toBe("Revealing API_TOKEN…");

    props.secretRevealBusyKey = "";
    await nextTick();
    expect(rows.secretVisibilityAction(TOKEN)).toBe("Reveal");
    expect(rows.secretVisibilityLabel(TOKEN)).toBe("Reveal API_TOKEN");
    props.revealedSecrets = { API_TOKEN: "sk-live" };
    await nextTick();
    expect(rows.secretVisibilityAction(TOKEN)).toBe("Hide");
    expect(rows.secretVisibilityLabel(TOKEN)).toBe("Hide API_TOKEN");
  });

  it("binds each row's progress and inline error to that row, never to the panel-wide flag", () => {
    const source = readFileSync(new URL("../../src/components/studio/RuntimeConfigRecordsTable.vue", import.meta.url), "utf8");
    const markup = parse(source).descriptor.template.content;
    expect(markup).not.toContain('"saveBusy"');
    expect(markup).toMatch(/<v-text-field\s+:error-messages="rowError\(record\)"\s+:hide-details="!rowError\(record\)"/u);
    // Pending (stays focusable, says what it is doing), never a spinner: the JSKIT Material 3 contract.
    expect(markup).toMatch(/<v-btn\s+v-pending="rowPending\(record, 'save'\)"\s+:disabled="!draftTouched\(record\) \|\| \(writeBusy && !rowPending\(record, 'save'\)\)"[\s\S]*?@click="saveRecord\(record\)"\s+>\s+\{\{ rowPending\(record, 'save'\) \? "Saving…" : "Save" \}\}\s+<\/v-btn>/u);
    // Remove is an icon button: its accessible name and tooltip say Removing… while it runs.
    expect(markup).toMatch(/<v-btn\s+v-pending="rowPending\(record, 'remove'\)"\s+:aria-label="rowPending\(record, 'remove'\) \? `Removing \$\{record\.key\}…` : `Remove \$\{record\.key\}`"\s+:disabled="writeBusy && !rowPending\(record, 'remove'\)"[\s\S]*?@click="removeRecord\(record\)"\s+>\s+<v-icon icon="\$delete" \/>\s+<v-tooltip activator="parent" location="top" :text="rowPending\(record, 'remove'\) \? 'Removing…' : 'Remove'" \/>\s+<\/v-btn>/u);
    expect(markup).not.toContain(":loading=");
  });

  it("lays rows out by the list's own width: the value wraps under the name only in a very narrow pane", () => {
    const source = readFileSync(new URL("../../src/components/studio/RuntimeConfigRecordsTable.vue", import.meta.url), "utf8");
    const style = parse(source).descriptor.styles[0].content;
    expect(style).toContain("container: runtime-config-records / inline-size;");
    expect(style).toContain("@container runtime-config-records (max-width: 24rem) {");
    expect(style).not.toContain("@media");
    expect(style).not.toContain("table-layout");
    // One line per value: the name and value truncate rather than push the actions off the row.
    expect(style).toMatch(/\.runtime-config-records-table__name \{[^}]*text-overflow: ellipsis;/u);
    expect(style).toMatch(/\.runtime-config-records-table__value \{[^}]*text-overflow: ellipsis;/u);
  });

  it("refreshes the Env panel quietly: only the first load replaces the list", () => {
    const source = readFileSync(new URL("../../src/components/studio/EnvPanel.vue", import.meta.url), "utf8");
    const { descriptor } = parse(source);
    const markup = descriptor.template.content;
    const script = readFileSync(new URL("../../src/composables/useVibe64ProjectEnv.js", import.meta.url), "utf8");
    expect(markup).toContain('v-if="envInitialLoading || envLoadError"');
    expect(script).toMatch(/const envInitialLoading = computed\(\(\) =>\s*envResource\.isInitialLoading\.value\s*===\s*true\)/u);
    expect(script).not.toContain("isLoading.value");
    // Add is disabled without a key or while another save runs, and pending (not a spinner) while its own add saves: the
    // shared add row holds the button since 8 Dec 2026 (RuntimeConfigAddForm.vue), the panel what it may do.
    expect(markup).toMatch(/<RuntimeConfigAddForm[\s\S]*?:busy="addBusy"\s+:disabled="saveBusy && !addBusy"/u);
    const form = parse(readFileSync(new URL("../../src/components/studio/RuntimeConfigAddForm.vue", import.meta.url), "utf8")).descriptor.template.content;
    // Disabled without a key (envPanelAddRow.vitest.js renders that), pending while its own add saves.
    expect(form).toMatch(/v-pending="busy"\s+:disabled="!(?:trimmedKey|entry\.key) \|\| disabled"/u);
    expect(markup).toMatch(/<v-btn\s+v-pending="refreshBusy"\s+prepend-icon="\$refresh"[\s\S]*?@click="refresh"\s+>\s+\{\{ refreshBusy \? "Refreshing…" : "Refresh" \}\}\s+<\/v-btn>/u);
    // The first load's skeleton keeps its loading state; no button draws a spinner.
    expect(markup).toMatch(/<Vibe64AsyncModuleState[^>]*?:loading="envInitialLoading"/u);
    expect(markup).not.toMatch(/<v-btn[^>]*?:loading=/u);
    expect(markup).toContain('@save-record="saveRecord"');
    expect(markup).toContain('@remove-record="requestRemoveRecord"');
  });
});
