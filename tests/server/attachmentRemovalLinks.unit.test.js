import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { Readable } from "node:stream";
import test from "node:test";

import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";

import { cleanupCodexAttachments, storeCodexAttachment } from "../../packages/vibe64-terminals/src/server/codexAttachments.js";
import { VIBE64_CODEX_ATTACHMENTS_ROOT_ENV } from "../../packages/vibe64-runtime/src/server/codexAttachmentPaths.js";
import { swapFolderBeforeOpening } from "./swapBeforeOpening.js";

configureStudioProjectContext({ env: process.env });

// An attachment's folder is the session's to change, and removing an expired
// or deleted one empties everything in it. A folder inside it swapped for a
// link while it is being emptied must have the link removed, never what the
// link leads to (the editor's own files). The only test in its file: Node's
// recursive fs.rm takes the fs functions it uses when first used in a process,
// so the swap has to be in place before then.
test("a folder in a removed attachment swapped for a link while it is emptied removes nothing the link leads to", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-attachment-removal-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const env = { [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: path.join(root, "uploads") };
  const outside = path.join(root, "editor-private");
  await mkdir(outside);
  await writeFile(path.join(outside, "editor.key"), "SECRET");
  const stored = await storeCodexAttachment({
    env, executionRoot: "/source/project", input: { fileName: "notes.txt", stream: Readable.from(["notes"]) }, sessionId: "removal"
  });
  assert.equal(stored.ok, true);
  const kept = path.join(path.dirname(stored.path), "kept");
  await mkdir(kept);
  await writeFile(path.join(kept, "mine.txt"), "mine");
  // The folder is listed by the name it has once moved aside for removal, whatever that is.
  const swapped = swapFolderBeforeOpening(t, { name: "kept", folder: (file) => file, target: outside, aside: path.join(root, "kept-aside") });
  await cleanupCodexAttachments("/source/project", "removal", stored.attachmentId, { env }).catch(() => null);
  assert.equal(swapped(), true);
  assert.deepEqual(await readdir(outside), ["editor.key"]);
});
