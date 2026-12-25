import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { readConnectedProjects } from "../../packages/vibe64-project/src/server/connectedProjects.js";
import { sourceEditorFilePolicy } from "../../packages/vibe64-source-editor/src/server/filePolicy.js";
import { readSourceEditorFile } from "../../packages/vibe64-source-editor/src/server/sourceFiles.js";

// 24 Dec 2026, security pass: files a session can write (its source, its connection file) were read by the editor
// after their size was taken, to their end, so one the session grew in between was read whole, however large. Here the
// session grows the file just after the editor takes its size from the open file.

async function withSource(callback) {
  const base = await mkdtemp(path.join(tmpdir(), "vibe64-bounded-reads-"));
  try {
    const sourceRoot = path.join(base, "source");
    await mkdir(path.join(sourceRoot, "src"), { recursive: true });
    return await callback({ sourceRoot });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/**
 * Grows `filePath` by `growBy` bytes right after the first size taken of a regular file from an open handle, and
 * counts every byte read from an open handle. Returns the count's reader; restored when the test ends.
 */
async function growAfterSizeTaken(t, filePath, growBy) {
  const probe = await open(filePath);
  const FileHandle = Object.getPrototypeOf(probe);
  await probe.close();
  const { stat, read, readFile } = FileHandle;
  let grown = false;
  let bytesRead = 0;
  FileHandle.stat = async function statThenGrow(...args) {
    const stats = await stat.apply(this, args);
    if (!grown && stats.isFile()) {
      grown = true;
      await appendFile(filePath, " ".repeat(growBy));
    }
    return stats;
  };
  FileHandle.read = async function countedRead(...args) {
    const result = await read.apply(this, args);
    bytesRead += result.bytesRead;
    return result;
  };
  FileHandle.readFile = async function countedReadFile(...args) {
    const result = await readFile.apply(this, args);
    bytesRead += Buffer.byteLength(result);
    return result;
  };
  t.after(() => Object.assign(FileHandle, { stat, read, readFile }));
  return { bytesRead: () => bytesRead, grown: () => grown };
}

test("a source file grown past the editor's limit after its size was taken is refused, read no further than one byte past it", async (t) => {
  await withSource(async ({ sourceRoot }) => {
    const maxFileBytes = 1024;
    const filePath = path.join(sourceRoot, "src", "app.js");
    await writeFile(filePath, "export const small = true;\n");
    const growth = await growAfterSizeTaken(t, filePath, 64 * maxFileBytes);
    const context = { policy: { ...sourceEditorFilePolicy(), maxFileBytes }, sourceRoot };
    await assert.rejects(readSourceEditorFile(context, "src/app.js"), { code: "vibe64_source_editor_file_too_large" });
    assert.equal(growth.grown(), true);
    assert.ok(growth.bytesRead() <= maxFileBytes + 1, `read ${growth.bytesRead()} bytes`);
  });
});

test("a connection file grown past 64 KiB after its size was taken is refused, read no further than one byte past it", async (t) => {
  await withSource(async ({ sourceRoot }) => {
    const maxBytes = 64 * 1024;
    const filePath = path.join(sourceRoot, "vibe64.connections.json");
    await writeFile(filePath, '{"repositories":[]}');
    const growth = await growAfterSizeTaken(t, filePath, 16 * maxBytes);
    await assert.rejects(readConnectedProjects(sourceRoot), { code: "vibe64_connections_invalid", message: /no larger than 64 KiB/u });
    assert.equal(growth.grown(), true);
    assert.ok(growth.bytesRead() <= maxBytes + 1, `read ${growth.bytesRead()} bytes`);
  });
});

test("a source file and a connection file within their limits still read whole", async () => {
  await withSource(async ({ sourceRoot }) => {
    await writeFile(path.join(sourceRoot, "src", "app.js"), "x".repeat(1024));
    await writeFile(path.join(sourceRoot, "vibe64.connections.json"), '{"repositories":[]}');
    const context = { policy: { ...sourceEditorFilePolicy(), maxFileBytes: 1024 }, sourceRoot };
    assert.equal((await readSourceEditorFile(context, "src/app.js")).text, "x".repeat(1024));
    assert.deepEqual((await readConnectedProjects(sourceRoot)).repositories, []);
  });
});
