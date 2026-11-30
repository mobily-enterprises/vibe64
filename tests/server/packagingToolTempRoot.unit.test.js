import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { vibe64Destination } from "../../packages/vibe64-packaging/src/server/destinations/index.js";
import { __testables as androidSdk } from "../../packages/vibe64-packaging/src/server/toolchains/androidSdk.js";

// A publishing tool gets a throwaway home for its configuration, a registry token among it (twine's pypirc, npm's user
// config), and sdkmanager one for its settings. They were made in the process's TMPDIR, which on a managed host is the
// workspace's temporary folder: every session runs as the workspace's account and reads and writes it, so a session
// read the token while the tool ran, or changed what sdkmanager read. The caller names a temporary folder of its own,
// one no session reaches (tempRoot, as it already does for the credentials it stages), and the homes are made there.

async function folder(t, prefix) {
  const made = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(made, { force: true, recursive: true }));
  return made;
}

test("a publishing tool's home, with the registry token in it, is made in the caller's own temporary folder", async (t) => {
  const tempRoot = await folder(t, "vibe64-private-temp-");
  const artifacts = await folder(t, "vibe64-artifacts-");
  const token = path.join(await folder(t, "vibe64-credentials-"), "pypi-token");
  await writeFile(token, "pypi-example-token\n", { mode: 0o600 });
  // An index with nothing in it yet.
  const index = createServer((request, response) => {
    response.statusCode = 404;
    response.end();
  });
  await new Promise((resolve) => index.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => index.close(resolve)));
  const address = `http://127.0.0.1:${index.address().port}`;
  // twine stands in as a program that says where it ran and which config file it was given.
  const twine = [process.execPath, "-e",
    "const at = process.argv.indexOf('--config-file'); console.log(JSON.stringify({ home: process.env.HOME, config: process.argv[at + 1] }))",
    "--"];
  const result = await vibe64Destination("pypi").upload({
    target: { id: "pypi", destination: "pypi", settings: { repository: `${address}/legacy/`, index: `${address}/simple/`, twine } },
    version: "1.0.0",
    artifacts: {
      directory: artifacts,
      manifest: { files: ["shop-1.0.0.tar.gz", "shop-1.0.0-py3-none-any.whl"].map((name) => ({ path: name, sha256: "0".repeat(64), size: 1 })) }
    },
    credentials: { files: { "pypi-token": token } },
    baseEnvironment: { PATH: process.env.PATH },
    tempRoot
  });
  const ran = JSON.parse(result.output);
  assert.equal(path.dirname(ran.home), tempRoot);
  assert.equal(path.dirname(ran.config), ran.home);
  // And it is gone once the tool is done.
  assert.deepEqual(await readdir(tempRoot), []);
});

test("sdkmanager runs with a home in the caller's own temporary folder", async (t) => {
  const tempRoot = await folder(t, "vibe64-private-temp-");
  const ran = [];
  await androidSdk.runSdkManager({
    baseEnvironment: { PATH: "/usr/bin:/bin" },
    commandLineTools: "/opt/android/cmdline-tools/latest",
    directory: "/opt/android/sdk",
    javaHome: "/opt/jdk",
    runCommand: async (command) => {
      ran.push(command);
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    },
    tempRoot
  });
  assert.equal(ran.length, 1);
  assert.equal(path.dirname(ran[0].env.HOME), tempRoot);
  assert.equal(ran[0].cwd, ran[0].env.HOME);
  assert.equal(ran[0].env.ANDROID_USER_HOME, path.join(ran[0].env.HOME, ".android"));
  assert.deepEqual(await readdir(tempRoot), []);
});
