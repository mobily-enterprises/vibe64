import { createRenderer, nextTick, ref, ssrContextKey } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@local/vibe64-ai-tasks/client", () => ({ Vibe64AiTaskButton: {} }));

import PreviewIdentityMenu from "../../src/components/studio/Vibe64PreviewIdentityMenu.vue";

// The Preview identity menu offers "Fix preview sign-in with the AI" after selecting a configured identity fails,
// with that identity, every time it fails: a retry clears the error while its request is out, and fails again.

const admin = { name: "admin", type: "email", value: "admin@example.com" };
let app = null;
let error;
let surface;

function mount() {
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ ...PreviewIdentityMenu, render: () => null }, { previewIdentityFixAllowed: true, surface });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app._instance.setupState;
}

// The real selection clears the error, waits for the network, then fails or succeeds.
const selection = (outcome) => async () => {
  error.value = "";
  await new Promise((resolve) => setImmediate(resolve));
  if (outcome === "fails") error.value = "The app refused the preview identity admin.";
  return outcome !== "fails";
};

beforeEach(() => {
  error = ref("");
  surface = {
    previewIdentityAvailable: ref(true),
    previewIdentityBusy: ref(false),
    previewIdentityConfigured: ref([admin]),
    previewIdentityCurrent: ref(null),
    previewIdentityError: error,
    previewIdentityLabel: ref("Guest"),
    previewIdentitySelectionDisabled: ref(false),
    previewIdentityTitle: ref("Application preview identity"),
    previewIdentityTypeLabel: (type) => type,
    selectPreviewConfiguredIdentity: vi.fn(selection("fails")),
    selectPreviewGuest: vi.fn(selection("succeeds"))
  };
});
afterEach(() => {
  app?.unmount();
  app = null;
});

it("offers the AI fix with the identity after each failed selection, the retry's included", async () => {
  const menu = mount();
  for (const attempt of [1, 2, 3]) {
    expect(await menu.selectPreviewIdentityFromMenu(admin)).toBe(false);
    await nextTick();
    expect(menu.previewIdentityFixAvailable, `attempt ${attempt}`).toBe(true);
    expect(menu.previewIdentityFailedSelection, `attempt ${attempt}`).toEqual(admin);
  }
  expect(surface.selectPreviewConfiguredIdentity).toHaveBeenCalledTimes(3);
});

it("drops the fix once a selection succeeds, or once the error clears for another reason", async () => {
  const menu = mount();
  await menu.selectPreviewIdentityFromMenu(admin);
  await nextTick();
  expect(menu.previewIdentityFixAvailable).toBe(true);
  surface.selectPreviewConfiguredIdentity.mockImplementation(selection("succeeds"));
  expect(await menu.selectPreviewIdentityFromMenu(admin)).toBe(true);
  await nextTick();
  expect(menu.previewIdentityFixAvailable).toBe(false);
  expect(menu.previewIdentityFailedSelection).toBeNull();

  surface.selectPreviewConfiguredIdentity.mockImplementation(selection("fails"));
  await menu.selectPreviewIdentityFromMenu(admin);
  await nextTick();
  expect(menu.previewIdentityFixAvailable).toBe(true);
  await surface.selectPreviewGuest();
  await nextTick();
  expect(menu.previewIdentityFixAvailable).toBe(false);
  expect(menu.previewIdentityFailedSelection).toBeNull();
});
