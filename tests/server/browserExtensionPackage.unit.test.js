import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { EXTENSION_IDS } from "../../packages/vibe64-browser-loan/extension/protocol.js";
import * as pack from "../../packages/vibe64-browser-loan/bin/pack-extension.mjs";
import { zipEntries } from "../fixtures/zipEntries.js";
import { LOCAL_EDITOR_MATCHES } from "../fixtures/browserExtensionLocalMatches.js";

const { EXTENSION_ROOT, extensionIdFromKey, packExtension } = pack;
const PACK_EXTENSION = fileURLToPath(new URL("../../packages/vibe64-browser-loan/bin/pack-extension.mjs", import.meta.url));
const execFileAsync = promisify(execFile);

const RUNTIME_FILES = Object.freeze([
  "background.js",
  "icons/icon128.png",
  "icons/icon16.png",
  "icons/icon32.png",
  "icons/icon48.png",
  "manifest.json",
  "options.html",
  "options.js",
  "permissions.js",
  "popup.html",
  "popup.js",
  "prompt.html",
  "prompt.js",
  "protocol.js"
]);

function pngSize(png) {
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "a PNG signature");
  assert.equal(png.toString("ascii", 12, 16), "IHDR");
  return [png.readUInt32BE(16), png.readUInt32BE(20)];
}

const sourceManifest = JSON.parse(await readFile(path.join(EXTENSION_ROOT, "manifest.json"), "utf8"));

test("the store zip holds exactly the extension's runtime files, its manifest without the development key", async (t) => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-extension-pack-"));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  const { file, entries } = await packExtension({ outputDir });

  assert.equal(file, path.join(outputDir, `vibe64-browser-extension-${sourceManifest.version}.zip`));
  const zipped = zipEntries(await readFile(file));
  assert.deepEqual([...zipped.keys()].sort(), [...RUNTIME_FILES]);
  assert.deepEqual([...entries].sort(), [...RUNTIME_FILES]);
  assert.ok(![...zipped.keys()].some((name) => name.startsWith("store/")), "a host's store listing texts stay out of the zip");

  const manifest = JSON.parse(zipped.get("manifest.json").toString("utf8"));
  assert.equal(manifest.key, undefined);
  assert.equal(manifest.version, sourceManifest.version);
  for (const icons of [manifest.icons, manifest.action.default_icon]) {
    assert.deepEqual(Object.keys(icons).sort(), ["128", "16", "32", "48"]);
    for (const [size, icon] of Object.entries(icons)) {
      assert.ok(zipped.has(icon), `${icon} is in the zip`);
      assert.deepEqual(pngSize(zipped.get(icon)), [Number(size), Number(size)], `${icon} is ${size}x${size}`);
    }
  }
  const { key: _key, ...rest } = sourceManifest;
  assert.deepEqual(manifest, rest, "nothing but the key differs from the source manifest");
  // Its entries' CRC-32s are Node's own (zlib.crc32), which the packer and the icons use: it exports no CRC of its own.
  assert.equal(Object.hasOwn(pack, "crc32"), false);
});

test("the development key gives the unpacked extension the first of the editor's extension IDs", () => {
  assert.equal(typeof sourceManifest.key, "string");
  assert.match(EXTENSION_IDS[0], /^[a-p]{32}$/u);
  assert.equal(extensionIdFromKey(sourceManifest.key), EXTENSION_IDS[0]);
});

test("a pack with --editor-origin adds a host's editors to the matches once, and --keep-key keeps the key", async (t) => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-extension-pack-"));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  const editors = "https://*.example.studio/*";
  const { stdout } = await execFileAsync(process.execPath, [
    PACK_EXTENSION, "--editor-origin", editors, "--editor-origin", editors, "--editor-origin", "http://localhost/*", "--keep-key", outputDir
  ]);
  const zipName = `vibe64-browser-extension-${sourceManifest.version}.zip`;
  assert.match(stdout, new RegExp(`${zipName}: ${RUNTIME_FILES.length} files`, "u"));

  const manifest = JSON.parse(zipEntries(await readFile(path.join(outputDir, zipName))).get("manifest.json").toString("utf8"));
  assert.deepEqual(manifest.externally_connectable, { matches: [...sourceManifest.externally_connectable.matches, editors] });
  assert.equal(manifest.key, sourceManifest.key);
  const { externally_connectable: _matches, ...rest } = manifest;
  const { externally_connectable: _sourceMatches, ...sourceRest } = sourceManifest;
  assert.deepEqual(rest, sourceRest, "nothing but the matches differs from the source manifest");
});

test("the store zip with a host's editors still has no key", async (t) => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-extension-pack-"));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  const { file } = await packExtension({ outputDir, editorOrigins: ["https://*.example.studio/*"] });
  const manifest = JSON.parse(zipEntries(await readFile(file)).get("manifest.json").toString("utf8"));
  assert.equal(manifest.key, undefined);
  assert.deepEqual(manifest.externally_connectable.matches, [...LOCAL_EDITOR_MATCHES, "https://*.example.studio/*"]);
});

test("the packer refuses to run without exactly one output folder", async () => {
  await assert.rejects(execFileAsync(process.execPath, [PACK_EXTENSION, "--editor-origin", "https://*.example.studio/*"]),
    (error) => error.code === 64 && /Usage: pack-extension\.mjs/u.test(error.stderr));
});

test("the packer refuses an editor address that is not a match pattern, and writes nothing", async (t) => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "vibe64-extension-pack-"));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  for (const origin of ["https://*.example.studio", "*.example.studio", "https://*/*"]) {
    await assert.rejects(packExtension({ outputDir, editorOrigins: [origin] }), /must be match patterns/u, origin);
  }
  assert.deepEqual(await readdir(outputDir), []);
});
