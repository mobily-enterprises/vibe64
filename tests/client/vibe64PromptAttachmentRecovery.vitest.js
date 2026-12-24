import { createRenderer, h, nextTick, ref, ssrContextKey } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ upload: vi.fn(), remove: vi.fn(), renew: vi.fn(), error: vi.fn() }));
vi.mock("@/composables/useVibe64AttachmentCommands.js", () => ({
  useVibe64AttachmentCommands: () => ({ uploadAttachment: mocks.upload, deleteAttachment: mocks.remove, renewAttachments: mocks.renew })
}));
vi.mock("@jskit-ai/http-web/client/composables/useUiFeedback", () => ({
  useUiFeedback: () => ({ error: mocks.error })
}));
import Prompt from "../../src/components/studio/vibe64-session/Vibe64AutopilotPromptTextarea.vue";

const savedFile = { attachmentId: "saved", fileName: "requirements.txt", sessionId: "session-1", size: 12, reference: "[File #1]" };
const TestPrompt = { ...Prompt, render: () => null };
let app;
function mount(saved = [savedFile], attachmentsOwnedByConversation = false) {
  const files = ref(saved), draft = ref("Keep [File #1]."), child = ref(null);
  app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} }).createApp({
    setup: () => () => h(TestPrompt, {
      ref: child, sessionId: "session-1", modelValue: draft.value, savedAttachments: files.value, attachmentsOwnedByConversation,
      "onUpdate:modelValue": value => { draft.value = value; },
      "onAttachments-change": value => { files.value = value; }
    })
  });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return { files, draft, child };
}
beforeEach(() => {
  mocks.upload.mockReset().mockResolvedValue({ ok: true, attachmentId: "new", fileName: "notes.txt", size: 8 });
  mocks.remove.mockReset().mockResolvedValue({ ok: true });
  mocks.renew.mockReset().mockImplementation(async (_sessionId, attachmentIds) => ({ ok: true, renewed: attachmentIds, missing: [] }));
  mocks.error.mockReset();
});
afterEach(() => { app?.unmount(); app = null; vi.useRealTimers(); });

it("shows saved uploads immediately and retains both receipts when another file is uploaded", async () => {
  const { child, files, draft } = mount();
  expect(child.value.queueItems.map(row => row.fileName)).toEqual(["requirements.txt"]);
  await child.value.attachFiles([{ name: "notes.txt", size: 8 }]);
  await nextTick();
  expect(files.value.map(file => [file.attachmentId, file.reference])).toEqual([["saved", "[File #1]"], ["new", "[File #2]"]]);
  expect(draft.value).toContain("[File #2]");
  expect(child.value.queueItems.map(row => row.receipt.reference)).toEqual(["[File #1]", "[File #2]"]);
});

it("clears only accepted attachments while preserving the newer draft upload", async () => {
  const { child, files } = mount();
  await child.value.attachFiles([{ name: "notes.txt", size: 8 }]);
  await nextTick();
  child.value.clearAttachments({ attachmentIds: ["saved"] });
  await nextTick();
  expect(files.value.map(file => file.attachmentId)).toEqual(["new"]);
  expect(child.value.queueItems.map(row => row.attachmentId)).toEqual(["new"]);
  expect(mocks.remove).not.toHaveBeenCalled();
});

it("does not delete a completed upload when its saved composer is unmounted", async () => {
  const { child, files } = mount([]);
  await child.value.attachFiles([{ name: "notes.txt", size: 8 }]);
  await nextTick();
  expect(files.value).toHaveLength(1);
  app.unmount();app = null;
  await nextTick();
  expect(mocks.remove).not.toHaveBeenCalled();
});

it("counts saved attachments towards the upload limit", async () => {
  const { child, files } = mount(Array.from({ length: 9 }, (_, index) => ({ ...savedFile, attachmentId: `saved-${index}` })));
  await child.value.attachFiles([{ name: "notes.txt", size: 8 }, { name: "overflow.txt", size: 8 }]);
  await nextTick();
  expect(mocks.upload).toHaveBeenCalledTimes(1);
  expect(files.value).toHaveLength(10);
  expect(child.value.attachmentState.atCapacity).toBe(true);
  // The file left over is refused out loud, never dropped in silence.
  expect(mocks.error).toHaveBeenCalledTimes(1);
  expect(mocks.error).toHaveBeenCalledWith("A message can keep at most 10 attachments.");
});

it("removes a restored file and renumbers the surviving upload in the draft", async () => {
  const { child, files, draft } = mount();
  await child.value.attachFiles([{ name: "notes.txt", size: 8 }]);
  await nextTick();
  child.value.$.setupState.removeUploadedAttachment(child.value.queueItems[0]);
  await nextTick();
  expect(mocks.remove).toHaveBeenCalledWith("session-1", "saved");
  expect(files.value.map(file => [file.attachmentId, file.reference])).toEqual([["new", "[File #1]"]]);
  expect(draft.value).not.toContain("[File #2]");
  expect(draft.value.match(/\[File #1\]/g)).toHaveLength(1);
});

it("drops the prior viewer's local queue when the parent restores a different draft", async () => {
  const { child, files } = mount([]);
  await child.value.attachFiles([{ name: "notes.txt", size: 8 }]);
  await nextTick();
  files.value = [savedFile];
  await nextTick();
  expect(child.value.queueItems.map(row => row.attachmentId)).toEqual(["saved"]);
  expect(mocks.remove).not.toHaveBeenCalled();
});

it("still cleans up an unfinished upload that finishes after unmount", async () => {
  const deferred = Promise.withResolvers();
  mocks.upload.mockReturnValueOnce(deferred.promise);
  const { child } = mount([]);
  const uploading = child.value.attachFiles([{ name: "notes.txt", size: 8 }]);
  app.unmount();app = null;
  deferred.resolve({ ok: true, attachmentId: "late", fileName: "notes.txt", size: 8 });
  await uploading;
  await vi.waitFor(() => expect(mocks.remove).toHaveBeenCalledWith("session-1", "late"));
});


it("removes a temporary draft reference while leaving its conversation-owned file for Close", async () => {
  const { child, files } = mount([savedFile], true);
  child.value.$.setupState.removeUploadedAttachment(child.value.queueItems[0]);
  await nextTick();
  expect(files.value).toEqual([]);
  expect(child.value.queueItems).toEqual([]);
  expect(mocks.remove).not.toHaveBeenCalled();
});

it("marks a restored draft file the server no longer has, so Send cannot carry it as ready", async () => {
  mocks.renew.mockResolvedValue({ ok: true, renewed: [], missing: ["saved"] });
  const { child } = mount();
  await vi.waitFor(() => expect(child.value.queueItems[0].phase).toBe("failed"));
  expect(mocks.renew).toHaveBeenCalledWith("session-1", ["saved"]);
  // The queue holds files and images alike: a text file is called a file.
  expect(child.value.queueItems[0].error).toBe("This file is no longer available: remove it and attach it again.");
  expect(child.value.attachmentsCanSubmit()).toBe(false);
  expect(child.value.attachmentState.canSubmit).toBe(false);
  child.value.$.setupState.removeUploadedAttachment(child.value.queueItems[0]);
  await nextTick();
  expect(child.value.attachmentsCanSubmit()).toBe(true);
});

it("calls a restored image the server no longer has an image", async () => {
  mocks.renew.mockResolvedValue({ ok: true, renewed: [], missing: ["shot"] });
  const { child } = mount([{ attachmentId: "shot", fileName: "preview.png", sessionId: "session-1", size: 512, reference: "[Image #1]" }]);
  await vi.waitFor(() => expect(child.value.queueItems[0].phase).toBe("failed"));
  expect(child.value.queueItems[0].error).toBe("This image is no longer available: remove it and attach it again.");
});

it("renews a held upload every ten minutes and stops once none are held", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { child } = mount([]);
  await child.value.attachFiles([{ name: "notes.txt", size: 8 }]);
  await nextTick();
  expect(mocks.renew).not.toHaveBeenCalled();
  vi.advanceTimersByTime(10 * 60_000);
  expect(mocks.renew).toHaveBeenCalledTimes(1);
  expect(mocks.renew).toHaveBeenLastCalledWith("session-1", ["new"]);
  vi.advanceTimersByTime(10 * 60_000);
  expect(mocks.renew).toHaveBeenCalledTimes(2);
  child.value.$.setupState.removeUploadedAttachment(child.value.queueItems[0]);
  await nextTick();
  vi.advanceTimersByTime(30 * 60_000);
  expect(mocks.renew).toHaveBeenCalledTimes(2);
});
