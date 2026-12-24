// Verified toolchain downloads: a pinned URL, a pinned checksum, a size cap, and
// an atomic rename only after the bytes match. Archives are unpacked into an
// unpacking folder that is renamed into place: tarballs with the system `tar`,
// zips here in Node, since many hosts have no `unzip`.
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { inflateRawSync } from "node:zlib";

import { writeFileAtomic } from "@local/vibe64-core/server/atomicFile";
import { publishError } from "../errors.js";
import { passthroughEnvironment, runPackagingTool } from "../stages.js";
import { archiveLimitMs } from "@local/vibe64-execution/server/archiveProgress";
import { removeTree } from "@local/vibe64-execution/server/removeTree";

async function exists(file) {
  return Boolean(await stat(file).catch(() => null));
}

/**
 * archive: { url, file, size, sha256 | sha1 }. Returns the verified local path.
 */
async function downloadVerified(archive, directory, { fetchImpl = fetch, signal } = {}) {
  const algorithm = archive.sha256 ? "sha256" : "sha1";
  const expected = archive.sha256 || archive.sha1;
  if (!/^[0-9a-f]{40,64}$/u.test(expected || "") || !archive.file || !archive.url) {
    throw publishError("VIBE64_PUBLISH_TOOLCHAIN_PIN_INVALID", "A toolchain archive needs a pinned URL, file name and checksum.");
  }
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, archive.file);
  if (await exists(target)) return target;
  let response;
  try {
    response = await fetchImpl(archive.url, { redirect: "follow", signal });
  } catch (error) {
    throw publishError(
      "VIBE64_PUBLISH_TOOLCHAIN_DOWNLOAD_UNREACHABLE",
      `Could not download ${archive.file}: ${error?.cause?.code || error?.name || "network error"}.`
    );
  }
  if (!response.ok || !response.body) {
    throw publishError("VIBE64_PUBLISH_TOOLCHAIN_DOWNLOAD_FAILED", `Downloading ${archive.file} failed with HTTP ${response.status}.`);
  }
  const hash = createHash(algorithm);
  let size = 0;
  const limit = archive.size ? archive.size : 2 * 1024 * 1024 * 1024;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > limit) {
        return callback(publishError("VIBE64_PUBLISH_TOOLCHAIN_DOWNLOAD_TOO_LARGE", `${archive.file} is larger than expected.`));
      }
      hash.update(chunk);
      return callback(null, chunk);
    }
  });
  // The archive is published only once its checksum and size match the pin.
  await writeFileAtomic(target, (temporaryPath) => pipeline(Readable.fromWeb(response.body), meter, createWriteStream(temporaryPath)), {
    beforePublish: () => {
      const actual = hash.digest("hex");
      if (actual !== expected || (archive.size && size !== archive.size)) {
        throw publishError(
          "VIBE64_PUBLISH_TOOLCHAIN_CHECKSUM_MISMATCH",
          `${archive.file} does not match its pinned checksum; nothing was installed.`,
          { expected, actual, size }
        );
      }
    },
    createDirectory: false,
    // A downloaded archive is created 0644 less the umask, as it always was.
    createMode: 0o644,
    durable: false
  });
  return target;
}

/**
 * @param {import("../stages.js").BaseEnvironment} baseEnvironment
 * @param {Record<string, string>} [extra]
 */
function toolchainEnvironment(baseEnvironment, extra = {}) {
  return { ...passthroughEnvironment(baseEnvironment), ...extra };
}

/**
 * A JVM ignores TMPDIR on Linux: its temporary files go to java.io.tmpdir, /tmp unless JAVA_TOOL_OPTIONS names another,
 * which every account on the machine shares. A Java tool's environment names its own private folder there, after any
 * JAVA_TOOL_OPTIONS the environment already holds, so a java.io.tmpdir they name never wins.
 * @param {Record<string, string>} environment the tool's environment
 * @param {string} folder the tool's own private folder
 */
function javaToolEnvironment(environment, folder) {
  return {
    ...environment,
    JAVA_TOOL_OPTIONS: [environment.JAVA_TOOL_OPTIONS, `-Djava.io.tmpdir=${folder}`].filter(Boolean).join(" ")
  };
}

/**
 * Runs `argv` and throws what it said unless it succeeded. A `timeout` (ms) bounds the run: the request carries it,
 * and it aborts the run's signal too, since runPackagingTool stops a command only through its signal.
 */
async function runOrFail(argv, { cwd, env, label, signal, timeout, runCommand = runPackagingTool }) {
  const bound = timeout ? AbortSignal.timeout(timeout) : null;
  const stop = signal && bound ? AbortSignal.any([signal, bound]) : signal || bound;
  const result = await runCommand({
    command: argv[0], args: argv.slice(1), cwd, env, ...(stop ? { signal: stop } : {}), ...(timeout ? { timeout } : {})
  });
  if (result?.ok !== true) {
    const exit = result?.exitCode == null ? "" : ` with exit code ${result.exitCode}`;
    throw publishError("VIBE64_PUBLISH_TOOLCHAIN_COMMAND_FAILED", `${label} failed${exit}.`, {
      output: `${result?.stdout || ""}${result?.stderr || ""}${result?.error || ""}`.slice(-8000)
    });
  }
  return result;
}

/**
 * Extracts a (non-zip64) zip into `directory`, keeping Unix file modes and
 * relative symlinks. Entries that would land outside `directory` are refused.
 * Paths are checked as text, which holds only while none goes through a link:
 * `directory` starts empty, so the only links are the ones this unpack made, and
 * no entry, nor any link's target, may pass through one of them. Once every
 * entry is written, each link is judged again against all of them and against
 * `kept`, the folder of `directory` that is installed (all of it when not given),
 * so no link leads out of what is kept, whatever order the archive lists them in.
 */
async function extractZip(archiveFile, directory, { kept = directory } = {}) {
  const zip = await readFile(archiveFile);
  const name = path.basename(archiveFile);
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw publishError("VIBE64_PUBLISH_TOOLCHAIN_ZIP_INVALID", `${name} is not a zip archive.`);
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  const root = path.resolve(directory);
  const insideOf = (base) => (target) => target === base || target.startsWith(`${base}${path.sep}`);
  const inside = insideOf(root);
  // Each link this unpack made, by where it is, with its target.
  const links = new Map();
  // Whether the path is, or goes through, a link this unpack made.
  const throughLink = (target) => {
    for (let at = target; at !== root && inside(at); at = path.dirname(at)) if (links.has(at)) return true;
    return false;
  };
  // Whether a link at `target` would lead out of the folder `within`: its target is followed step by step from the
  // link's folder, and a step out of the folder, or past another link this unpack made, is refused.
  const linkLeaves = (target, link, within = inside) => {
    let at = path.dirname(target);
    for (const segment of link.split("/")) {
      if (links.has(at)) return true;
      at = path.resolve(at, segment);
      if (!within(at)) return true;
    }
    return false;
  };
  for (let index = 0; index < count; index += 1) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) {
      throw publishError("VIBE64_PUBLISH_TOOLCHAIN_ZIP_DAMAGED", `${name} has a damaged central directory.`);
    }
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const mode = zip.readUInt32LE(offset + 38) >>> 16;
    const localOffset = zip.readUInt32LE(offset + 42);
    const entryName = zip.toString("utf8", offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;

    const target = path.resolve(root, entryName);
    if (path.isAbsolute(entryName) || !inside(target)) {
      throw publishError("VIBE64_PUBLISH_TOOLCHAIN_ENTRY_OUTSIDE", `${name} has an entry outside its folder: ${entryName}`);
    }
    if (throughLink(target)) {
      throw publishError(
        "VIBE64_PUBLISH_TOOLCHAIN_ENTRY_OUTSIDE",
        `${name} has an entry through one of its links, which could lead outside its folder: ${entryName}`
      );
    }
    if (entryName.endsWith("/")) {
      await mkdir(target, { recursive: true });
      continue;
    }
    const start = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const stored = zip.subarray(start, start + compressedSize);
    if (method !== 0 && method !== 8) {
      throw publishError("VIBE64_PUBLISH_TOOLCHAIN_COMPRESSION_UNSUPPORTED", `${name} uses an unsupported compression for ${entryName}.`);
    }
    const bytes = method === 8 ? inflateRawSync(stored) : stored;
    await mkdir(path.dirname(target), { recursive: true });
    if ((mode & 0o170000) === 0o120000) {
      const link = bytes.toString("utf8");
      if (path.isAbsolute(link) || linkLeaves(target, link)) {
        throw publishError("VIBE64_PUBLISH_TOOLCHAIN_LINK_OUTSIDE", `${name} has a link outside its folder: ${entryName}`);
      }
      await symlink(link, target);
      links.set(target, link);
      continue;
    }
    await writeFile(target, bytes);
    if (mode & 0o777) await chmod(target, mode & 0o777);
  }
  const keptInside = insideOf(path.resolve(kept));
  for (const [target, link] of links) {
    // A link outside the kept folder is removed with the unpacking folder.
    if (keptInside(target) && linkLeaves(target, link, keptInside)) {
      throw publishError("VIBE64_PUBLISH_TOOLCHAIN_LINK_OUTSIDE", `${name} has a link outside its folder: ${path.relative(root, target)}`);
    }
  }
}

/**
 * Unpacks an archive into `<destination>` atomically; `inner` names the one top
 * folder of the archive whose contents become the destination. A tar archive is
 * unpacked by tar, with `baseEnvironment`'s PATH and locale.
 * @param {string} archiveFile
 * @param {string} destination
 * @param {{ inner: string, kind: "zip" | "tar", baseEnvironment: import("../stages.js").BaseEnvironment, runCommand?: Function }} options
 */
async function unpackInto(archiveFile, destination, options) {
  const { inner, kind, baseEnvironment, runCommand } = options;
  if (await exists(destination)) return destination;
  const unpacking = `${destination}.unpacking-${randomUUID()}`;
  await mkdir(unpacking, { recursive: true });
  try {
    if (kind === "zip") {
      await extractZip(archiveFile, unpacking, { kept: path.join(unpacking, inner) });
    } else {
      const env = toolchainEnvironment(baseEnvironment, { HOME: unpacking });
      await runOrFail(["tar", "-xzf", archiveFile, "-C", unpacking, "--no-same-owner"], {
        cwd: unpacking,
        env,
        label: `Unpacking ${path.basename(archiveFile)}`,
        // Bounded by the archive's size, like every archive read: only a hang stops it.
        timeout: archiveLimitMs((await stat(archiveFile)).size),
        runCommand
      });
    }
    const source = path.join(unpacking, inner);
    if (!await exists(source)) {
      throw publishError("VIBE64_PUBLISH_TOOLCHAIN_ARCHIVE_FOLDER_ABSENT", `${path.basename(archiveFile)} has no ${inner} folder.`);
    }
    await mkdir(path.dirname(destination), { recursive: true });
    await rename(source, destination);
    return destination;
  } finally {
    await removeTree(unpacking);
  }
}

export { downloadVerified, exists, javaToolEnvironment, runOrFail, toolchainEnvironment, unpackInto };
