import assert from "node:assert/strict";
import test from "node:test";

import { normalizeVibe64CommandRequest } from "../../packages/vibe64-execution/src/server/request.js";

// A build of what the owner approves (a Production's signed release) names its folder of the workspace's private
// builds, which on a managed host its unit alone sees (the helper's privateBuilds.js, privateBuilds.unit.test.js). Only
// the editor's own finite jobs, the daemon's or an application's, name one, as an absolute folder; a session's command,
// a person's, a Staging account's, a service or a terminal never does.
test("only the editor's own finite jobs name a private build folder, as an absolute folder", () => {
  const folder = "/home/v64d_shop/.local/state/vibe64/editor-private/builds/shop.20261201000000-0a1b2c3d";
  const request = (fields) => normalizeVibe64CommandRequest({
    args: ["build"], command: "make", mode: "capture", execution: { kind: "job" }, ...fields
  });
  assert.equal(request({}).buildFolder, "");
  assert.equal(request({ buildFolder: folder }).buildFolder, folder);
  assert.equal(request({ actor: "app", buildFolder: folder }).buildFolder, folder);
  for (const fields of [
    { buildFolder: "builds/shop.1" },
    { buildFolder: `${folder}/../other` },
    { buildFolder: `${folder}/` },
    { buildFolder: 7 },
    { buildFolder: folder, execution: { kind: "terminal" } },
    { buildFolder: folder, actor: "owner-user" },
    { buildFolder: folder, mode: "pty", execution: { kind: "job", lifecycle: "interactive" } },
    { buildFolder: folder, actor: "app", envPolicy: "staging", stagingAccount: "v64s_0123456789ab" }
  ]) {
    assert.throws(() => request(fields), { code: "vibe64_command_build_folder_invalid" }, JSON.stringify(fields));
  }
});
