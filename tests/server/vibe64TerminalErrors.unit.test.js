import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { vibe64TerminalErrorMessage } from "../../src/lib/vibe64TerminalErrors.js";

test("a terminal's GitHub refusal reads as the server's message, or says to connect GitHub", () => {
  assert.equal(
    vibe64TerminalErrorMessage({ code: "vibe64_github_reconnect_required", error: "Reconnect GitHub to continue." }),
    "Reconnect GitHub to continue."
  );
  assert.equal(
    vibe64TerminalErrorMessage({ errors: [{ code: "vibe64_user_required" }] }),
    "Connect GitHub before using this terminal."
  );
  assert.equal(vibe64TerminalErrorMessage({ code: "vibe64_request_failed" }, "Terminal failed."), "Terminal failed.");
  assert.equal(vibe64TerminalErrorMessage(new Error("Terminal stream failed.")), "Terminal stream failed.");
});

// The terminal client's recovery reacts to refusal codes. A code no server sends makes a branch that never runs, and
// its tests, written with that made-up code, pass while the server's real refusals go elsewhere: once the client
// matched six such codes (terminal owner mismatch and the rest) that nothing under packages/ had ever sent. A
// package's client code only matches codes, so it never counts as sending one.
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLIENT_REFUSAL_READERS = Object.freeze(["src/lib/vibe64TerminalErrors.js", "src/lib/vibe64StaleOperation.js"]);
const SKIPPED_FOLDERS = new Set([".git", "client", "dist", "fixtures", "node_modules", "test", "tests"]);
const SOURCE_FILE = /\.(?:c?js|mjs)$/u;

async function packageSources(folder) {
  const files = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const entryPath = path.join(folder, entry.name);
    if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) files.push(...await packageSources(entryPath));
    if (entry.isFile() && SOURCE_FILE.test(entry.name)) files.push(entryPath);
  }
  return files;
}

/** Each `reader: code` of `readers` (relative to `root`) that no source under `root`'s packages/ sends. */
async function unsentRefusalCodes(root, readers) {
  const sources = await Promise.all((await packageSources(path.join(root, "packages"))).map((file) => readFile(file, "utf8")));
  const unsent = [];
  for (const reader of readers) {
    const text = await readFile(path.join(root, reader), "utf8");
    for (const [, code] of text.matchAll(/["'](vibe64_[a-z0-9_]+)["']/gu)) {
      if (!sources.some((source) => source.includes(`"${code}"`) || source.includes(`'${code}'`))) unsent.push(`${reader}: ${code}`);
    }
  }
  return unsent;
}

test("every refusal code the terminal client reacts to is one a server package sends", async () => {
  assert.deepEqual(await unsentRefusalCodes(REPO_ROOT, CLIENT_REFUSAL_READERS), []);
});

test("a refusal code only a package's client code names counts as unsent", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-refusal-codes-"));
  try {
    for (const folder of ["src/lib", "packages/example/src/client", "packages/example/src/server"]) {
      await mkdir(path.join(root, folder), { recursive: true });
    }
    await writeFile(path.join(root, "src/lib/reader.js"), "export const codes = [\"vibe64_client_only\", \"vibe64_server_sent\"];\n");
    await writeFile(path.join(root, "packages/example/src/client/matcher.js"), "export const CODE = \"vibe64_client_only\";\n");
    await writeFile(path.join(root, "packages/example/src/server/refusal.js"), "export const CODE = \"vibe64_server_sent\";\n");
    assert.deepEqual(await unsentRefusalCodes(root, ["src/lib/reader.js"]), ["src/lib/reader.js: vibe64_client_only"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
