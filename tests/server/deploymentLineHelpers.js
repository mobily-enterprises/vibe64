import assert from "node:assert/strict";

import { parseVibe64DeploymentLines, vibe64DeploymentInspection } from "../../packages/vibe64-genesis/src/server/applicationDeployment.js";
import { preferredAlternative, resourceKindIsDatabase } from "../../packages/vibe64-project/src/server/resourceEnvironment.js";

// What the tests of a Deployment's single-line forms (`- Production: managed by ...`, `- Signed release ...`) share.

const RESOURCE_RULES = Object.freeze({ preferredAlternative, resourceKindIsDatabase });
const STEPS = Object.freeze([
  "- Runtimes: `nodejs`",
  "- Prepare `Install`: `npm` `ci`",
  "- Serve `Start`: `node` `server.js`",
  "- Ready when: `GET` `/health` returns `200`"
]);

/** The inspection of these section lines, with the Stack's resources. */
function inspect(lines, resources = []) {
  return vibe64DeploymentInspection({
    environment: { stackHash: "sha256:stack", resources },
    section: { status: "ready", stackHash: "sha256:stack", lines, components: [], source: "project" }
  });
}

/** The refusal of these section lines: its code, the line it names in the section, and its message. */
function refusedAt(lines, line, pattern) {
  assert.throws(() => parseVibe64DeploymentLines(lines), (error) => {
    assert.equal(error?.code, "VIBE64_DEPLOYMENT_INVALID", error?.message);
    assert.equal(error.details?.line, line, error.message);
    assert.match(error.message, pattern);
    return true;
  }, lines.join("\n"));
}

export { RESOURCE_RULES, STEPS, inspect, refusedAt };
