#!/usr/bin/env node
// Builds a zip of the Vibe64 browser extension (this package's extension/ folder) with the editor's own zip writer
// (src/server/browserExtensionZip.js): vibe64-browser-extension-<version>.zip in <output-dir>, holding exactly the
// extension's runtime files (manifest.json, its scripts, pages and icons).
//
//   pack-extension.mjs [--editor-origin <pattern>]... [--keep-key] <output-dir>
//
// Each --editor-origin is a match pattern of a host's own editors (https://*.example.studio/*), added to the
// manifest's externally_connectable matches beside the editor on this machine, so the extension pairs with those
// pages too. Without --keep-key it is the Chrome Web Store's zip: the manifest's development `key` is left out, as the
// store refuses a key and gives the extension its own ID. With it, the key stays, so Chrome gives the unpacked
// extension the ID the editor's pairing button sends to.
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { assertEditorOrigins, browserExtensionZipName, EXTENSION_ROOT, zipExtension } from "../src/server/browserExtensionZip.js";

export { EXTENSION_ROOT };

// Chrome's ID for an extension: the first 128 bits of the SHA-256 of its DER public key, each hex digit 0-f
// written as a-p.
export function extensionIdFromKey(base64Key) {
  const hex = createHash("sha256").update(Buffer.from(base64Key, "base64")).digest("hex").slice(0, 32);
  return [...hex].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join("");
}

/**
 * @param {{ outputDir: string, editorOrigins?: string[], keepKey?: boolean }} options
 * @returns {Promise<{ file: string, entries: string[] }>}
 */
export async function packExtension({ outputDir, editorOrigins = [], keepKey = false }) {
  assertEditorOrigins(editorOrigins);
  const { zip, version, entries } = await zipExtension({ editorOrigins, keepKey });
  await mkdir(outputDir, { recursive: true });
  const file = path.join(outputDir, browserExtensionZipName(version));
  await writeFile(file, zip);
  return { file, entries };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    options: {
      "editor-origin": { type: "string", multiple: true, default: [] },
      "keep-key": { type: "boolean", default: false }
    },
    allowPositionals: true
  });
  if (positionals.length !== 1) {
    console.error("Usage: pack-extension.mjs [--editor-origin <pattern>]... [--keep-key] <output-dir>");
    process.exit(64);
  }
  const { file, entries } = await packExtension({
    outputDir: path.resolve(positionals[0]),
    editorOrigins: values["editor-origin"],
    keepKey: values["keep-key"]
  });
  process.stdout.write(`${path.relative(process.cwd(), file)}: ${entries.length} files\n`);
}
