import assert from "node:assert/strict";
import test from "node:test";

import { normalizeVibe64CommandRequest } from "../../packages/vibe64-execution/src/server/request.js";

// On a managed host no unit sees the workspace's managed services' folders (a database's administrator's password, its
// data), but an operation the editor runs for one service names that one folder, which its unit alone gets back. Only
// the daemon's own commands name one, by one plain folder name, never a person's or an application's.
test("only the daemon's own commands name a managed service's folder, by one plain folder name", () => {
  const request = (fields) => normalizeVibe64CommandRequest({ args: ["-s"], command: "bash", mode: "capture", ...fields },
    { editorEnv: {} });
  assert.equal(request({}).serviceFolder, "");
  assert.equal(request({ serviceFolder: "mariadb" }).serviceFolder, "mariadb");
  assert.equal(request({ actor: "daemon", serviceFolder: "postgresql" }).serviceFolder, "postgresql");
  for (const fields of [
    { serviceFolder: "../mariadb" },
    { serviceFolder: "a/b" },
    { serviceFolder: "." },
    { serviceFolder: 7 },
    { actor: "owner-user", serviceFolder: "mariadb" },
    { actor: "app", envPolicy: "staging", serviceFolder: "mariadb", stagingAccount: "v64s_0123456789ab" }
  ]) {
    assert.throws(() => request(fields), { code: "vibe64_command_service_folder_invalid" }, JSON.stringify(fields));
  }
});
