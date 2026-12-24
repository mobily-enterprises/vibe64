import { effectScope, ref } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const status = ref(null);
vi.mock("../../packages/vibe64-accounts/src/client/composables/useVibe64Accounts.js", () => ({
  useVibe64Accounts: () => ({ status, refresh: async () => ({ data: status.value }) })
}));
const { useAccountsSetup } = await import("../../packages/vibe64-accounts/src/client/composables/useAccountsSetup.js");

let scope;
function setup(props) {
  const emit = vi.fn();
  scope = effectScope();
  const state = scope.run(() => useAccountsSetup({ accountsClient: {}, providerIds: ["github"], ...props }, emit));
  return { emit, state };
}
const connectedGithub = () => ({ accounts: [{ id: "github", label: "GitHub", connected: true, username: "ana" }] });

beforeEach(() => {
  status.value = connectedGithub();
});
afterEach(() => scope?.stop());

// A host acts on each connected account (one may sync the GitHub identity); a failed act must not pass for done.
it("does not continue past an account the host failed to act on, says why, and tries again on the next status", async () => {
  const onAccountConnected = vi.fn()
    .mockRejectedValueOnce(new Error("GitHub identity could not be synced."))
    .mockResolvedValue(null);
  const { emit, state } = setup({ autoContinueWhenReady: true, onAccountConnected });

  await vi.waitFor(() => expect(state.connectError.value).not.toBe(""));
  expect(state.connectError.value).toBe(
    "GitHub is connected, but Vibe64 could not finish setting it up: GitHub identity could not be synced. Refresh to try again.");
  expect(emit).not.toHaveBeenCalledWith("continue");

  status.value = connectedGithub();
  await vi.waitFor(() => expect(emit).toHaveBeenCalledWith("continue"));
  expect(onAccountConnected).toHaveBeenCalledTimes(2);
  expect(state.connectError.value).toBe("");
});

it("without auto-continue it also says why the host could not act, and tries again on the next status", async () => {
  const onAccountConnected = vi.fn().mockRejectedValueOnce(new Error("Sync refused.")).mockResolvedValue(null);
  const { state } = setup({ onAccountConnected });

  await vi.waitFor(() => expect(state.connectError.value).toMatch(/Sync refused\./u));
  status.value = connectedGithub();
  await vi.waitFor(() => expect(onAccountConnected).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(state.connectError.value).toBe(""));
});
