import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";

const SCRIPT_START = Buffer.from("#!");

async function executableFileState(filePath = "", options = {}) {
  const {
    mode = 0o755
  } = options;
  try {
    const [content, stats] = await Promise.all([
      readFile(filePath),
      stat(filePath)
    ]);
    return {
      content,
      executableModeMatches: (stats.mode & 0o777) === mode,
      exists: true
    };
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return {
        content: Buffer.alloc(0),
        executableModeMatches: false,
        exists: false
      };
    }
    throw error;
  }
}

/**
 * Writes an executable file unless it already holds `content` with `mode`. A script's text is rewritten in place; a
 * program (a Buffer, such as the native git client) replaces the file under a new name, as does anything replacing a
 * program: a running program's file cannot be rewritten (ETXTBSY), and its running copy keeps the old one.
 * @param {string} filePath
 * @param {string | Buffer} content
 * @param {{ mode?: number }} [options]
 */
async function writeExecutableFileIfChanged(filePath = "", content = "", options = {}) {
  const {
    mode = 0o755
  } = options;
  const resolvedPath = path.resolve(String(filePath || ""));
  await mkdir(path.dirname(resolvedPath), {
    recursive: true
  });
  const current = await executableFileState(resolvedPath, {
    mode
  });
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
  if (current.exists && current.content.equals(bytes)) {
    if (!current.executableModeMatches) {
      await chmod(resolvedPath, mode);
      return {
        changed: true,
        reason: "mode"
      };
    }
    return {
      changed: false,
      reason: "unchanged"
    };
  }
  const replacesProgram = Buffer.isBuffer(content)
    || (current.exists && !current.content.subarray(0, SCRIPT_START.length).equals(SCRIPT_START));
  if (replacesProgram) {
    // Through the one atomic writer (23 Dec 2026: this was a hand-written temporary file and rename, which
    // tests/server/handWrittenAtomicWrites.unit.test.js refused in Verify on b677d2c), with the mode applied exactly.
    await writeFileAtomic(resolvedPath, bytes, { createDirectory: false, fileMode: mode });
  } else {
    await writeFile(resolvedPath, bytes, {
      mode
    });
    await chmod(resolvedPath, mode);
  }
  return {
    changed: true,
    reason: current.exists ? "content" : "created"
  };
}

export {
  writeExecutableFileIfChanged
};
