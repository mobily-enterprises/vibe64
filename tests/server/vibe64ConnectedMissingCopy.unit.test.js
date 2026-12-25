import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { runConnectedAdapterStep } from "../../packages/vibe64-project/src/server/connectedAdapters/index.js";

// A connected copy that is not there (removed, or a preparation that stopped before making it) is refused by name,
// with what to do, by every adapter: never as the bare "ENOENT: no such file or directory, realpath '...'".

const SESSION_FILES = {
  npm: { "package.json": "{\"name\":\"app\",\"version\":\"1.0.0\"}\n" },
  gomod: { "go.mod": "module example.com/app\n\ngo 1.22\n" },
  nuget: { "app.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\"></Project>\n" },
  gradle: { "build.gradle": "\n" },
  maven: { "pom.xml": "<project></project>\n" }
};

for (const [type, files] of Object.entries(SESSION_FILES)) {
  test(`the ${type} adapter names a connected copy that is missing and says to prepare the workspace again`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "vibe64-connected-missing-copy-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = path.join(root, "session", "source");
    await mkdir(source, { recursive: true });
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(source, name), text);
    const connection = {
      name: "Library",
      repository: "https://github.com/example/library",
      relationship: "dependency",
      type,
      sourceRoot: path.join(root, "session", "connected", "library")
    };
    const result = await runConnectedAdapterStep({
      action: "apply",
      repository: connection.repository,
      repositories: [connection],
      sessionSourceRoot: source,
      runCommand: async () => ({ ok: false, stdout: "", stderr: "", error: "not run" })
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error, `Connected Library: its connected copy ${connection.sourceRoot} is missing; prepare the workspace again.`);
    assert.equal(result.code, `vibe64_connected_${type}_copy_missing`);
  });
}
