import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createClaudeConversationStorage } from "../../packages/vibe64-terminals/src/server/claudeConversationStorage.js";
import { claudeConversationError } from "../../packages/vibe64-terminals/src/server/terminalShared.js";

async function savedReceipt(t, contents) {
  const runtimeRoot = await mkdtemp(path.join(os.tmpdir(), "claude-receipt-read-"));
  t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
  const sessionId = "session-1";
  const id = "conversation-1";
  const file = path.join(runtimeRoot, "claude-conversations", sessionId, `${id}.json`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, contents);
  return { ctx: { assistantScope: { runtimeRoot }, sessionId }, id, file };
}

test("a retained Claude conversation whose saved record is damaged is refused in words that say what to do, and is left as it was", async (t) => {
  const storage = createClaudeConversationStorage({ createError: claudeConversationError });
  for (const contents of ["{\"schemaVersion\": 1, \"sent\":", "", "null", "[]", "\"text\""]) {
    const { ctx, id, file } = await savedReceipt(t, contents);
    await assert.rejects(storage.read(ctx, id), (error) => {
      assert.equal(error.status, 409, `status for ${JSON.stringify(contents)}`);
      assert.equal(error.code, "vibe64_claude_conversation_unreadable");
      assert.equal(error.message,
        "This saved Claude conversation is damaged and cannot be read. Restore its saved state, or start a new conversation.");
      assert.doesNotMatch(error.message, /JSON|Unexpected|position|claude-conversations/u);
      return true;
    });
    assert.equal(await readFile(file, "utf8"), contents, "the damaged record is kept for repair");
  }
});

test("a retained Claude conversation saved by another release still asks for a compatible release, and a readable one is returned", async (t) => {
  const storage = createClaudeConversationStorage({ createError: claudeConversationError });
  const newer = await savedReceipt(t, JSON.stringify({ schemaVersion: 2 }));
  await assert.rejects(storage.read(newer.ctx, newer.id), { code: "vibe64_claude_conversation_release_required" });
  const saved = JSON.stringify({ schemaVersion: 1, sent: true });
  const current = await savedReceipt(t, saved);
  assert.equal(await storage.read(current.ctx, current.id), saved);
});
