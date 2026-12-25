import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { DAEMON_USERNAME_PREFIX, workspaceTempRoot } from "../../packages/vibe64-execution/src/host/hostAccounts.js";
import { editorPrivateStateLines, editorPrivateStateRoot } from "../../packages/vibe64-execution/src/host/editorPrivateState.js";
import {
  OWNER_CREDENTIALS_FOLDER,
  ownerCredentialLines,
  ownerCredentialsFolder,
  ownerCredentialsView,
  sessionSecretsFolder
} from "../../packages/vibe64-execution/src/host/sessionSecrets.js";

// The workspace owner's credentials (security pass, 24 Dec 2026, 004-1): what a host's tools keep of the owner's own
// sign-ins, which reach the machine as root, were in the daemon's home, which every session reads, a member's too. They
// are kept in the editor's private state, which every unit has hidden, and bound only into a unit of a session the
// workspace owner started, at owner-credentials in the sessions' secrets folder; any other unit gets no line, and so
// sees nothing there (its sessions' secrets folder holds its own person's sessions alone). The managed host's own
// mounts are proved on a VM by the helper's host proofs.
const owner = Object.freeze({ home: `/home/${DAEMON_USERNAME_PREFIX}acme`, username: `${DAEMON_USERNAME_PREFIX}acme`, uid: 1234 });

test("a unit of the owner's session gets the owner's credentials, bound from the editor's private state", () => {
  const folder = ownerCredentialsFolder(owner);
  assert.equal(folder, path.join(editorPrivateStateRoot(owner), OWNER_CREDENTIALS_FOLDER));
  const sessionsValues = path.dirname(sessionSecretsFolder(path.join(workspaceTempRoot(owner.username), "v64s-0123456789ab")));
  assert.equal(ownerCredentialsView(owner), path.join(sessionsValues, OWNER_CREDENTIALS_FOLDER));
  assert.deepEqual(ownerCredentialLines(owner, { ownerSession: true }), [`BindPaths=${folder}:${ownerCredentialsView(owner)}`]);
  // Kept below the private state, which every unit hides whole: no unit reaches it by its own path.
  assert.ok(folder.startsWith(`${editorPrivateStateRoot(owner)}/`));
  assert.ok(editorPrivateStateLines(owner).includes(`InaccessiblePaths=-${editorPrivateStateRoot(owner)}`));
  // Seen where no session's own folder of values could be: a session's is named v64s-<12 hex>.
  assert.doesNotMatch(path.basename(ownerCredentialsView(owner)), /^v64s-[0-9a-f]{12}$/u);
});

test("a unit of anyone else's session, or one nothing says is the owner's, gets none: fail closed", () => {
  for (const unit of [{ ownerSession: false }, {}, undefined, { ownerSession: "true" }, { ownerSession: 1 }, { ownerSession: null }]) {
    assert.deepEqual(ownerCredentialLines(owner, unit), [], JSON.stringify(unit));
  }
});
