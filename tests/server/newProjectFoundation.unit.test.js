import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// npm run smoke:new-project (tooling/verify-new-project-foundation.mjs) is an operator's proof run by hand: it makes a
// project from the official JSKIT public starter, installs it from the registry, verifies and starts it, which no check
// can do offline. This keeps it from rotting unseen: it still loads, every module it imports resolving, and loading it
// runs nothing.
test("npm run smoke:new-project's proof loads, every import resolving, and runs only when started", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.scripts["smoke:new-project"], "node ./tooling/verify-new-project-foundation.mjs");
  const proof = await import("../../tooling/verify-new-project-foundation.mjs");
  assert.equal(typeof proof.verifyNewProjectFoundation, "function");
});
