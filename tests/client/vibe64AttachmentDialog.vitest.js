import { createRenderer, nextTick, ssrContextKey } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ request: null }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => ({ request: mocks.request }) }));
vi.mock("@jskit-ai/shell-web/client/navigation/usePaths", () => ({ usePaths: () => ({ api: (suffix) => `/api${suffix}` }) }));
vi.mock("@jskit-ai/assistant-core/client/conversation", () => ({ AssistantAttachmentPreview: { name: "AssistantAttachmentPreview" } }));

import Vibe64AttachmentDialog from "../../src/components/studio/vibe64-session/Vibe64AttachmentDialog.vue";

let app;
async function open(answer) {
  mocks.request = vi.fn(answer);
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ ...Vibe64AttachmentDialog, render: () => null }, {
    attachment: { attachmentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", fileName: "notes.txt" },
    sessionId: "session-1"
  });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  await nextTick();
  await nextTick();
  return app._instance.setupState;
}

afterEach(() => {
  app?.unmount();
  app = null;
});

describe("attachment dialog", () => {
  it("checks the attachment with a HEAD request through the page's HTTP client", async () => {
    const state = await open(async () => ({}));
    expect(mocks.request).toHaveBeenCalledWith(state.url, expect.objectContaining({ method: "HEAD" }));
    expect([state.checking, state.unavailable]).toEqual([false, ""]);
  });

  it.each([
    [410, "This attachment is no longer retained. Chat text and the attachment description remain available."],
    [401, "Your sign-in has ended. Sign in again, then open this attachment."],
    [403, "You do not have access to this attachment."],
    [404, "This attachment is no longer available. Chat text and the attachment description remain available."],
    [500, "This attachment could not be loaded. Close this preview and try again."],
    [0, "This attachment could not be loaded. Close this preview and try again."]
  ])("explains a refused check (status %s)", async (status, message) => {
    const state = await open(async () => { throw Object.assign(new Error("Refused."), { status }); });
    expect([state.checking, state.unavailable]).toEqual([false, message]);
  });
});
