import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { startFakeNpmRegistry, writePackage } from "./fakeNpmRegistry.js";

test("the fake registry names the highest version latest by version order, not by text order", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-fake-registry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = await startFakeNpmRegistry(root);
  t.after(() => registry.close());
  // Published in an order that is neither text order nor version order: as text, 9.0.0 sorts after 10.0.0 and 2.0.0.
  for (const version of ["10.0.0", "2.0.0", "9.0.0"]) {
    const dir = path.join(root, `package-${version}`);
    await writePackage(dir, { name: "ordered-package", version }, { "index.js": `export default "${version}";\n` });
    await registry.publish(dir);
  }
  // A request of its own connection, which ends with the answer so the registry can close.
  const packument = await new Promise((resolve, reject) => {
    http.get(`${registry.env.npm_config_registry}ordered-package`, { agent: false }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        text += chunk;
      });
      response.on("end", () => resolve(JSON.parse(text)));
    }).on("error", reject);
  });
  assert.deepEqual(Object.keys(packument.versions).sort(), ["10.0.0", "2.0.0", "9.0.0"]);
  assert.equal(packument["dist-tags"].latest, "10.0.0");
});
