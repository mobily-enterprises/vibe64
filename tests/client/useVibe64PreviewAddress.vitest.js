import { effectScope, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useVibe64PreviewAddress } from "../../src/composables/useVibe64PreviewAddress.js";

const PREVIEW = "https://preview.example.test/orders/42";

let scope;
afterEach(() => {
  scope?.stop();
  scope = null;
  vi.unstubAllGlobals();
});

function mountAddress() {
  const frame = {
    previewBaseUrl: ref(PREVIEW),
    previewDebugLog() {},
    previewDisplayBaseUrl: ref(PREVIEW),
    previewReadyForIframe: ref(true),
    previewSuspended: ref(false),
    previewVisitedUrl: ref(""),
    requestPreviewFrame: () => true
  };
  scope = effectScope();
  return scope.run(() => useVibe64PreviewAddress({
    frame,
    projectSlug: ref("books"),
    props: { embeddedPreview: false, session: null },
    targets: { previewContextTarget: ref(null) }
  }));
}

// Copy preview URL in the Preview's address bar says whether the address reached the clipboard.
describe("Copy preview URL", () => {
  it("says the address was copied", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const address = mountAddress();
    expect(await address.copyPreviewUrl()).toBe(true);
    expect(writeText).toHaveBeenCalledWith("/orders/42");
    expect(address.previewCopyNotice.value).toEqual({ color: "success", text: "Preview URL copied." });
    expect(address.previewCopyNoticeVisible.value).toBe(true);
  });

  it("says why nothing was copied when the browser refuses, and lets the refusal go no further", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: async () => { throw new DOMException("Document is not focused.", "NotAllowedError"); } } });
    const address = mountAddress();
    expect(await address.copyPreviewUrl()).toBe(false);
    expect(address.previewCopyNotice.value).toEqual({ color: "error",
      text: "The browser would not copy the Preview URL. Select it in the address field and copy it." });
    expect(address.previewCopyNoticeVisible.value).toBe(true);
  });

  it("says why nothing was copied on a page without the clipboard (plain HTTP to another machine)", async () => {
    vi.stubGlobal("navigator", {});
    const address = mountAddress();
    expect(await address.copyPreviewUrl()).toBe(false);
    expect(address.previewCopyNotice.value.color).toBe("error");
  });
});
