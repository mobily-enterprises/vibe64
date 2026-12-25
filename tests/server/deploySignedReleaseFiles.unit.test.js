// A signed release's files are what the release's command left in V64_RELEASE_DIR, a folder in the project's own, which
// the project's commands, sessions and agents write. The engine reads manifest.json and output.tar there as the regular
// files they are named, at the build and again when the release is handed over: a link at either name (to a file of the
// editor's that it may read and the project may not), a FIFO that would hold the read forever, or a manifest far larger
// than any is refused, and the output sent is the one checked, held open (security pass, 24 Dec 2026, finding 015-1).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createMobilynetAdapter } from "../../packages/vibe64-deploy/src/adapters/mobilynet/index.js";
import { createMobilynetClient } from "../../packages/vibe64-deploy/src/adapters/mobilynet/client.js";
import { ENGINE_SCOPES } from "../../packages/vibe64-deploy/src/adapters/mobilynet/standIn.js";
import { signedRelease } from "../../packages/vibe64-deploy/src/signedRelease.js";
import { MACHINE_SCOPES, machineWorld, prebuiltRelease } from "./vibe64DeployPrebuiltHelpers.js";

const SIGNED = Object.freeze({ name: "Control plane release", argv: ["sh", "release/signed-release.sh"] });
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const GONE = "The release's files are gone from the machine that built it: build it again.";

/**
 * The stand-in's machine and release key, and a build that leaves the release by `write(dir, made, elsewhere)`:
 * `elsewhere` is a folder outside the release's, as an editor's file the project cannot read would be.
 * @param {import("node:test").TestContext} t
 */
function filesWorld(t, write) {
  const world = machineWorld();
  const { standIn, projectId, vps, key } = world;
  const fetch = async (url, init = {}) => {
    let { body } = init;
    if (typeof body?.[Symbol.asyncIterator] === "function") {
      const parts = [];
      for await (const chunk of body) parts.push(Buffer.from(chunk));
      body = Buffer.concat(parts);
    }
    return standIn.fetch(url, { ...init, body });
  };
  const token = standIn.addKey({ projectId, scopes: [...ENGINE_SCOPES, ...MACHINE_SCOPES] });
  const adapter = createMobilynetAdapter({ client: createMobilynetClient({ baseUrl: standIn.baseUrl, credential: token, fetch }), project: projectId });
  const folder = mkdtempSync(path.join(tmpdir(), "vibe64-signed-release-files-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const elsewhere = path.join(folder, "elsewhere");
  mkdirSync(elsewhere);
  const releases = [];
  const build = async ({ env }) => {
    const releaseDir = mkdtempSync(path.join(folder, "release-"));
    const made = prebuiltRelease({ key: env.V64_RELEASE_KEY, release: COMMIT });
    releases.push(made);
    write(releaseDir, made, elsewhere);
    return { releaseDir };
  };
  const kept = { record: null };
  const save = (record) => {
    kept.record = JSON.parse(JSON.stringify(record));
  };
  const parts = { adapter, release: SIGNED, save, build, report: () => {}, pause: () => standIn.advance() };
  const start = { commit: COMMIT, target: { vps, app: "shop" }, key: key.fingerprint };
  return { standIn, key, kept, releases, parts, start, elsewhere };
}

const writes = (standIn) => standIn.requests().filter((one) => one.method !== "GET");

function writeRelease(dir, made) {
  writeFileSync(path.join(dir, "output.tar"), made.output);
  writeFileSync(path.join(dir, "manifest.json"), made.manifest);
}

/** Puts `bytes` at `name` in `elsewhere` and a link to it at `name` in the release's folder. */
function linkTo(dir, elsewhere, name, bytes) {
  writeFileSync(path.join(elsewhere, name), bytes);
  symlinkSync(path.join(elsewhere, name), path.join(dir, name));
}

const LINK = (name) => new RegExp(`^The release's command left ${name.replace(".", "\\.")} in V64_RELEASE_DIR as a link or something other than a file, which is never followed\\.$`, "u");

test("a build whose manifest.json or output.tar is a link, a FIFO or a folder, or whose manifest is far larger than any, fails before signing", async (t) => {
  for (const [write, pattern] of [
    [(dir, made, elsewhere) => {
      writeFileSync(path.join(dir, "output.tar"), made.output);
      linkTo(dir, elsewhere, "manifest.json", made.manifest);
    }, LINK("manifest.json")],
    [(dir, made, elsewhere) => {
      writeFileSync(path.join(dir, "manifest.json"), made.manifest);
      linkTo(dir, elsewhere, "output.tar", made.output);
    }, LINK("output.tar")],
    [(dir, made) => {
      writeFileSync(path.join(dir, "output.tar"), made.output);
      execFileSync("mkfifo", [path.join(dir, "manifest.json")]);
    }, LINK("manifest.json")],
    [(dir, made) => {
      writeFileSync(path.join(dir, "manifest.json"), made.manifest);
      mkdirSync(path.join(dir, "output.tar"));
    }, LINK("output.tar")],
    [(dir, made) => {
      writeFileSync(path.join(dir, "output.tar"), made.output);
      writeFileSync(path.join(dir, "manifest.json"), Buffer.concat([made.manifest, Buffer.alloc(64 * 1024, " ")]));
    }, /^The release's command left a manifest\.json larger than 65536 bytes in V64_RELEASE_DIR: it is no release's manifest\.$/u]
  ]) {
    const { standIn, kept, parts, start } = filesWorld(t, write);
    const ended = await signedRelease({ ...parts, record: null, start });
    assert.equal(ended.outcome, "failed");
    assert.match(ended.message, pattern);
    assert.equal(kept.record.releases.at(-1).state, "failed");
    assert.deepEqual(writes(standIn), []);
  }
});

test("a release whose manifest.json or output.tar became a link after its build is gone at its signature: the linked file is never sent", async (t) => {
  for (const name of ["output.tar", "manifest.json"]) {
    const { standIn, key, kept, releases, parts, start, elsewhere } = filesWorld(t, writeRelease);
    await signedRelease({ ...parts, record: null, start });
    assert.equal(kept.record.releases.at(-1).state, "signature");
    // Meanwhile a session swaps the file for a link to the same bytes elsewhere: every check but the link's would pass.
    const releaseDir = kept.record.releases.at(-1).releaseDir;
    copyFileSync(path.join(releaseDir, name), path.join(elsewhere, name));
    rmSync(path.join(releaseDir, name));
    symlinkSync(path.join(elsewhere, name), path.join(releaseDir, name));
    const lost = await signedRelease({ ...parts, record: kept.record, signature: key.sign(releases[0].manifest) });
    assert.deepEqual([lost.outcome, lost.message], ["failed", GONE], name);
    assert.deepEqual(writes(standIn), [], name);
  }
});
