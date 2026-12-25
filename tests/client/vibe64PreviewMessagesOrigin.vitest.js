import { ref, shallowRef } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PREVIEW_BRIDGE_READY_MESSAGE_TYPE } from "../../packages/vibe64-terminals/src/shared/launchPreviewProtocol.js";

// The composable listens from its component's mount; here it listens as soon as it is called.
vi.mock("vue", async (importOriginal) => ({
  ...await importOriginal(),
  onBeforeMount: (callback) => callback(),
  onBeforeUnmount() {}
}));
vi.mock("../../src/composables/useVibe64LearningOrientation.js", () => ({
  isOrientationAnnouncement: () => false
}));

const { useVibe64PreviewMessages } = await import("../../src/composables/useVibe64PreviewMessages.js");

const PREVIEW = "https://v64preview-abcdef123456.preview.example";

// The editor's Preview messages, from a frame whose window posts them: what the bridge was told, if anything.
function previewMessagesHarness({ previewBaseUrl = "", previewDisplayBaseUrl = "" } = {}) {
  const listeners = [];
  vi.stubGlobal("window", { addEventListener: (type, listener) => listeners.push(listener), removeEventListener() {} });
  const frameWindow = {};
  const bridgeMessages = [];
  useVibe64PreviewMessages({
    address: { recordPreviewVisit() {} },
    frame: {
      orientation: { announce() {} },
      previewBaseUrl: ref(previewBaseUrl),
      previewBridgeRequests: { reject() {}, resolve() {} },
      previewDebugLog() {},
      previewDisplayBaseUrl: ref(previewDisplayBaseUrl),
      // A frame's window is compared by identity, so it stays the very object, as Vue leaves a real iframe's.
      previewFrame: shallowRef({ contentWindow: frameWindow }),
      previewSuspended: ref(false),
      receivePreviewBridgeMessage(event) {
        bridgeMessages.push(event.origin);
        return true;
      }
    },
    outputs: { launchActions: ref([]), publishPreviewState: async () => true },
    pick: { finishPreviewPick() {}, forwardPreviewInteraction() {}, publishPreviewRecording() {} },
    reload: { handlePreviewResourceFailure() {} }
  });
  return {
    bridgeMessages,
    post(origin) {
      for (const listener of listeners) {
        listener({ data: { type: PREVIEW_BRIDGE_READY_MESSAGE_TYPE }, origin, source: frameWindow });
      }
    }
  };
}

describe("Preview message origins", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("refuses every message from the frame while no Preview origin is known", () => {
    const page = previewMessagesHarness();
    page.post("https://attacker.example");
    page.post(PREVIEW);
    expect(page.bridgeMessages).toEqual([]);
  });

  it("takes the bridge's messages only from a known Preview origin", () => {
    const page = previewMessagesHarness({ previewBaseUrl: `${PREVIEW}/home?vibe64_preview_token=t` });
    page.post("https://attacker.example");
    page.post(PREVIEW);
    expect(page.bridgeMessages).toEqual([PREVIEW]);
  });
});
