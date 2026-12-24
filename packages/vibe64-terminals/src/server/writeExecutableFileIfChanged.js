import { chmod, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";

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
 * Writes an executable file unless it already holds `content` with `mode`; one whose mode alone differs is given its
 * mode, its content untouched. New content replaces the file whole through Vibe64's atomic writer, a script's text as
 * much as a program (a Buffer, such as the native git client): a running program's file cannot be rewritten
 * (ETXTBSY), and a running copy, or a shell reading a script, keeps the old one. The write is not durable: each caller
 * writes its file from the editor's own code before the session uses it, so one a power cut lost is written again.
 * @param {string} filePath
 * @param {string | Buffer} content
 * @param {{ mode?: number }} [options]
 */
async function writeExecutableFileIfChanged(filePath = "", content = "", options = {}) {
  const {
    mode = 0o755
  } = options;
  const resolvedPath = path.resolve(String(filePath || ""));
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
  await writeFileAtomic(resolvedPath, bytes, {
    durable: false,
    fileMode: mode
  });
  return {
    changed: true,
    reason: current.exists ? "content" : "created"
  };
}

export {
  writeExecutableFileIfChanged
};
