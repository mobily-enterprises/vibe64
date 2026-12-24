import assert from "node:assert/strict";
import test from "node:test";
import {
  GITHUB_COMMAND_FAILED_CODE,
  githubCliFailureDetails,
  redactGithubCliOutput
} from "../../packages/vibe64-accounts/src/server/githubCliAuth.js";

// Every shape of GitHub secret that can reach a command's output, each built here so no token text sits in the file.
const CLASSIC_TOKEN = `ghp_${"a1B2".repeat(6)}`;
const OAUTH_TOKEN = `gho_${"c3D4".repeat(6)}`;
const FINE_GRAINED_TOKEN = `github_pat_${"e5F6_".repeat(6)}`;
const SECRETS = [CLASSIC_TOKEN, OAUTH_TOKEN, FINE_GRAINED_TOKEN, "bearer-secret-value", "token-secret-value", "env-secret-value"];

const LEAKY_OUTPUT = [
  `Authorization: Bearer bearer-secret-value`,
  `authorization: token token-secret-value`,
  `GH_TOKEN=env-secret-value GITHUB_TOKEN=env-secret-value`,
  `clone failed for ${FINE_GRAINED_TOKEN}`,
  `push used ${CLASSIC_TOKEN} and ${OAUTH_TOKEN}`
].join("\n");

test("redactGithubCliOutput masks authorization headers, environment tokens and every GitHub token shape", () => {
  const redacted = redactGithubCliOutput(LEAKY_OUTPUT);
  for (const secret of SECRETS) assert.equal(redacted.includes(secret), false, `${secret.slice(0, 8)} is gone`);
  assert.equal(redacted, [
    "Authorization: Bearer [REDACTED]",
    "authorization: token [REDACTED]",
    "GH_TOKEN=[REDACTED] GITHUB_TOKEN=[REDACTED]",
    "clone failed for [REDACTED]",
    "push used [REDACTED] and [REDACTED]"
  ].join("\n"));
  assert.equal(redactGithubCliOutput("nothing secret ghp_short"), "nothing secret ghp_short");
  assert.equal(redactGithubCliOutput(undefined), "");
});

test("githubCliFailureDetails shows the redacted output of the first stream that has any, never a token", () => {
  for (const stream of ["output", "stderr", "stdout"]) {
    const failure = githubCliFailureDetails({ [stream]: `failed with ${FINE_GRAINED_TOKEN}` });
    assert.equal(failure.code, GITHUB_COMMAND_FAILED_CODE, stream);
    assert.equal(failure.message, "failed with [REDACTED]", stream);
    assert.equal(failure.output, "failed with [REDACTED]", stream);
    assert.equal(failure.reconnectRequired, false, stream);
  }
  const several = githubCliFailureDetails({ output: "from output", stderr: "from stderr", stdout: "from stdout" });
  assert.equal(several.output, "from output", "output wins over stderr and stdout");
  assert.equal(githubCliFailureDetails({ stderr: "from stderr", stdout: "from stdout" }).output, "from stderr");
  const empty = githubCliFailureDetails({}, { fallbackMessage: "GitHub said nothing.", fallbackStatusCode: 500 });
  assert.deepEqual([empty.message, empty.output, empty.statusCode], ["GitHub said nothing.", "", 500]);
});
