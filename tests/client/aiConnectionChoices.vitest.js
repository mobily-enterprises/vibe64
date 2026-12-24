import { expect, it } from "vitest";
import {
  nativeAccountConfigured,
  providerUnavailableReason
} from "../../packages/vibe64-accounts/src/client/lib/aiConnectionChoices.js";

it("a catalogue provider that needs account-specific details cannot be connected with a key", () => {
  expect(providerUnavailableReason({ apiKeyCompatible: false, defaultModelId: "model" })).toBe("Requires provider-specific account details");
  expect(providerUnavailableReason({ apiKeyCompatible: false })).toBe("Requires provider-specific account details");
});

it("a catalogue provider without a usable default model cannot be connected either", () => {
  for (const defaultModelId of [undefined, "", "   "]) {
    expect(providerUnavailableReason({ apiKeyCompatible: true, defaultModelId })).toBe("No usable default model is currently available");
  }
  expect(providerUnavailableReason({})).toBe("No usable default model is currently available");
  expect(providerUnavailableReason()).toBe("No usable default model is currently available");
});

it("a key-compatible provider with a default model is offered", () => {
  expect(providerUnavailableReason({ apiKeyCompatible: true, defaultModelId: "deepseek-flash" })).toBe("");
  expect(providerUnavailableReason({ defaultModelId: "deepseek-flash" })).toBe("");
});

it("a native sign-in is managed, not offered again, once connected, linked before or reconnecting", () => {
  expect(nativeAccountConfigured({ connected: true })).toBe(true);
  expect(nativeAccountConfigured({ previouslyLinked: true })).toBe(true);
  expect(nativeAccountConfigured({ status: "reconnect_required" })).toBe(true);
  expect(nativeAccountConfigured({ status: "reconnecting" })).toBe(true);
  expect(nativeAccountConfigured({ status: "not_connected" })).toBe(false);
  expect(nativeAccountConfigured(null)).toBe(false);
});
