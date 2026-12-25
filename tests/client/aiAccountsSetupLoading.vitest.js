import { createSSRApp, defineComponent, h, nextTick, ref } from "vue";
import { renderToString } from "@vue/server-renderer";
import { expect, it, vi } from "vitest";

const status = ref(null);
const isLoading = ref(false);
vi.mock("../../packages/vibe64-accounts/src/client/composables/useVibe64Accounts.js", () => ({
  useVibe64Accounts: () => ({ status, isLoading, refresh: vi.fn() })
}));
// The sign-in screen shows what rows it was given: each row's label and message, or "none".
const rows = defineComponent({
  props: { accountRows: { type: Array, default: null }, modelValue: { type: String, default: "" } },
  setup: (props) => () => h("i", {}, props.accountRows.length ? props.accountRows.map((row) => `[${row.label}: ${row.message || row.status}]`) : "none")
});
vi.mock("../../packages/vibe64-accounts/src/client/studio/NativeProviderConnections.vue", () => ({ default: {} }));
vi.mock("../../packages/vibe64-accounts/src/client/studio/ProviderAccountsSetup.vue", () => ({ default: rows }));
const { default: AIAccountsSetup } = await import("../../packages/vibe64-accounts/src/client/studio/AIAccountsSetup.vue");

const render = async () => {
  const html = await renderToString(createSSRApp(AIAccountsSetup, { providerId: "claude", embedded: true }));
  await nextTick();
  return html;
};

it("hands the sign-in no row while the first status read is on its way, so it shows its skeleton", async () => {
  status.value = null;
  isLoading.value = true;
  expect(await render()).toContain("none");
});

it("keeps the placeholder row after a read that failed, and shows the real row once status arrives", async () => {
  status.value = null;
  isLoading.value = false;
  expect(await render()).toContain("[Claude Code: Account status has not loaded yet.]");
  status.value = { accounts: [{ id: "claude", label: "Claude Code", message: "Claude Code is connected.", connected: true }] };
  expect(await render()).toContain("[Claude Code: Claude Code is connected.]");
  isLoading.value = true;
  expect(await render(), "a refresh with status in hand keeps its row").toContain("[Claude Code: Claude Code is connected.]");
});
