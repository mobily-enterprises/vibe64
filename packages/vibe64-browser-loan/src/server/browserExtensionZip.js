// The Vibe64 browser extension (this package's extension/ folder) as a zip: one writer for both the Chrome Web Store's
// zip (bin/pack-extension.mjs, the manifest's development `key` left out, as the store gives the extension its own ID)
// and the editor's download of the unpacked extension, which keeps the key so Chrome gives it the ID the editor's
// pairing button sends to (extension/protocol.js's EXTENSION_IDS). Either may add a host's own editor addresses to the
// manifest's externally_connectable matches, beside the editor on this machine that the committed manifest lists:
// those are the pages the extension pairs with. It holds exactly the extension's runtime files (manifest.json, its
// scripts, pages and icons). Node built-ins only: the packer runs it from a checkout, without the composed app.
//
// The extension folder sits beside this module in the package, and a release ships it as files, never bundled
// (tooling/release/runtime-package.mjs), so the download zips it at each request.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

// The other of the two hooks a host composition may provide (the first is who may lend, lenderPolicy.js): the match
// patterns of the host's own editor addresses (https://*.example.studio/*), which the download adds to the manifest's
// externally_connectable matches so the extension pairs with them too. Without it, only the editor on this computer.
const BROWSER_EXTENSION_EDITOR_ORIGINS_TOKEN = "vibe64.browser-loan.editor-origins";
// One editor address as a Chrome match pattern: a scheme, a host (whose first label may be *), and any path.
const EDITOR_ORIGIN_PATTERN = /^https?:\/\/(?:\*\.)?[a-z0-9.-]+\/\*$/u;

/** The extension's own folder. */
const EXTENSION_ROOT = fileURLToPath(new URL("../../extension/", import.meta.url));
const RUNTIME_FILE = /^(?:[^/]+\.(?:js|html)|icons\/[^/]+\.png)$/u;

/** @param {string} version the manifest's */
function browserExtensionZipName(version) {
  return `vibe64-browser-extension-${version}.zip`;
}

async function runtimeFiles(extensionRoot) {
  const names = (await readdir(extensionRoot, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(extensionRoot, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"));
  return names.filter((name) => RUNTIME_FILE.test(name)).sort();
}

// A zip of deflated entries with a fixed date (1 Jan 1980), so the same files always make the same zip.
function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBytes = Buffer.from(name, "utf8");
    const compressed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, compressed);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/**
 * The extension as a zip of its runtime files, its manifest's externally_connectable matches being the committed ones
 * and `editorOrigins`, each once.
 * @param {{ extensionRoot?: string, editorOrigins?: string[], keepKey?: boolean }} [options] editorOrigins are match
 *   patterns of a host's own editors (https://*.example.studio/*); keepKey keeps the manifest's development key (the
 *   unpacked download), which the store's zip leaves out
 * @returns {Promise<{ zip: Buffer, version: string, entries: string[] }>}
 */
async function zipExtension({ extensionRoot = EXTENSION_ROOT, editorOrigins = [], keepKey = false } = {}) {
  const manifest = JSON.parse(await readFile(path.join(extensionRoot, "manifest.json"), "utf8"));
  if (!keepKey) delete manifest.key;
  const matches = [...(manifest.externally_connectable?.matches ?? []), ...editorOrigins.map(String)];
  manifest.externally_connectable = { ...manifest.externally_connectable, matches: [...new Set(matches)] };
  const files = [{ name: "manifest.json", data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8") }];
  for (const name of await runtimeFiles(extensionRoot)) {
    files.push({ name, data: await readFile(path.join(extensionRoot, name)) });
  }
  return { zip: zip(files), version: String(manifest.version), entries: files.map(({ name }) => name) };
}

/**
 * Refuses a host's editor addresses that are not an array of match patterns. A missing one is null.
 * @param {ReadonlyArray<string> | null} editorOrigins
 */
function assertEditorOrigins(editorOrigins) {
  if (editorOrigins && !(Array.isArray(editorOrigins) && editorOrigins.every((origin) => EDITOR_ORIGIN_PATTERN.test(String(origin))))) {
    throw new TypeError("Vibe64 browser extension editor origins must be match patterns such as https://*.example.studio/*.");
  }
}

/**
 * The editor's download of the unpacked extension: the extension zipped at each request with the host's editor
 * addresses, keeping the development key.
 * @param {{ editorOrigins?: string[] }} [options]
 */
function createBrowserExtensionDownload({ editorOrigins = [] } = {}) {
  /** @returns {Promise<{ fileName: string, zip: Buffer }>} */
  async function read() {
    const { zip: bytes, version } = await zipExtension({ editorOrigins, keepKey: true });
    return { fileName: browserExtensionZipName(version), zip: bytes };
  }

  return Object.freeze({ read });
}

export {
  assertEditorOrigins,
  BROWSER_EXTENSION_EDITOR_ORIGINS_TOKEN,
  browserExtensionZipName,
  createBrowserExtensionDownload,
  EXTENSION_ROOT,
  zipExtension
};
