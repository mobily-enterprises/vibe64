import assert from "node:assert/strict";
import test from "node:test";

import {
  conversationAttachmentContentType,
  conversationAttachmentReference,
  normalizeVibe64ConversationAttachments
} from "../../packages/vibe64-runtime/src/shared/conversationAttachments.js";

test("an over-long attachment name keeps its extension, so an image stays an image", () => {
  const fileName = `${"screenshot-".repeat(16)}end.png`;
  assert.ok(Array.from(fileName).length > 160);
  const [attachment] = normalizeVibe64ConversationAttachments([{ fileName }]);
  assert.equal(Array.from(attachment.fileName).length, 160);
  assert.ok(attachment.fileName.endsWith(".png"));
  assert.ok(fileName.startsWith(attachment.fileName.slice(0, -4)));
  assert.equal(conversationAttachmentContentType(attachment.fileName), "image/png");
  assert.equal(conversationAttachmentReference(attachment, 1), "[Image #1]");
});

test("an over-long name with no usable extension is cut at the limit, and a short name is kept whole", () => {
  const [plain] = normalizeVibe64ConversationAttachments([{ fileName: "a".repeat(200) }]);
  assert.equal(plain.fileName, "a".repeat(160));
  const [oddExtension] = normalizeVibe64ConversationAttachments([{ fileName: `${"b".repeat(190)}.${"c".repeat(30)}` }]);
  assert.equal(oddExtension.fileName, `${"b".repeat(160)}`);
  const [short] = normalizeVibe64ConversationAttachments([{ fileName: "photo.jpeg" }]);
  assert.equal(short.fileName, "photo.jpeg");
});
