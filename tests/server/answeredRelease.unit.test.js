// The person's typed yes to `[1] Publish the packages? <each package and its version>` publishes exactly the versions
// the question named (answeredRelease.js). A question that names a package's plan version beside another version, or a
// version without its package, publishes nothing: the person said yes to words that weren't only the plan's.
import assert from "node:assert/strict";
import test from "node:test";

import { assertAnswerAllowsRelease } from "../../packages/vibe64-packaging/src/server/release/answeredRelease.js";

const PAGE = "Packages";

const current = () => ({
  plan: {
    packages: [{ id: "sdk", version: "1.2.0" }, { id: "py", version: "1.2.0" }, { id: "app", version: null }],
    targets: [{ id: "sdk-npm" }, { id: "py-pypi" }],
    savedCommit: "c".repeat(40)
  },
  preflight: { blocked: false, checks: [], acknowledgementsNeeded: [] }
});

/** The questions of a list that the check let through. */
function allowed(questions) {
  return questions.filter((asked) => {
    try {
      assertAnswerAllowsRelease(current(), asked, PAGE);
      return true;
    } catch (error) {
      assert.equal(error.code, "VIBE64_PUBLISH_ANSWER_VERSIONS", `${asked}: ${error.message}`);
      return false;
    }
  });
}

test("a question naming each package with its plan version, in any of its forms, is allowed", () => {
  const questions = [
    "sdk 1.2.0 and py 1.2.0, to npm, GitHub Releases and PyPI.",
    "sdk@1.2.0, py: v1.2.0.",
    "sdk (1.2.0) and py=1.2.0",
    "SDK 1.2.0 and py 1.2.0; sdk 1.2.0 goes to npm and GitHub Releases."
  ];
  assert.deepEqual(questions.filter((asked) => !allowed([asked]).length), []);
});

test("a question that names another version for a package, or a version without its package, publishes nothing", () => {
  const questions = [
    "sdk 1.2.0, then sdk 2.0.0, and py 1.2.0.",
    "sdk 2.0.0 and sdk 1.2.0 and py 1.2.0.",
    "sdk 1.2.0 and py 1.2.0 (py 1.3.0 next).",
    "sdk 1.2.0-beta.1, sdk 1.2.0 and py 1.2.0.",
    "sdk 1.2.0 and py 1.2.0; sdk 1.3 later.",
    "sdk v1.2.0 and py 1.2.0, sdk v2.0.0 on npm.",
    "sdk 1.2.0 or 2.0.0, and py 1.2.0.",
    "sdk 1.2.0 → 2.0.0, and py 1.2.0.",
    "sdk 1.2.0/2.0.0 and py 1.2.0.",
    "sdk 1.2.0 and py 1.2.0, then 1.3.0."
  ];
  assert.deepEqual(allowed(questions), []);
});

test("the refusal names the other version and the plan's, and how to ask again", () => {
  assert.throws(() => assertAnswerAllowsRelease(current(), "sdk 1.2.0, then sdk 2.0.0, and py 1.2.0.", PAGE), (error) => {
    assert.equal(error.code, "VIBE64_PUBLISH_ANSWER_VERSIONS");
    assert.match(error.message, /sdk 2\.0\.0/u);
    assert.match(error.message, /this release publishes sdk 1\.2\.0/u);
    assert.match(error.message, /Nothing was published: ask again naming each package with only its version: sdk 1\.2\.0, py 1\.2\.0\./u);
    assert.deepEqual(error.details, { versions: ["sdk 1.2.0", "py 1.2.0"], named: "sdk 2.0.0" });
    return true;
  });
  assert.throws(() => assertAnswerAllowsRelease(current(), "sdk 1.2.0 or 2.0.0, and py 1.2.0.", PAGE), (error) => {
    assert.equal(error.code, "VIBE64_PUBLISH_ANSWER_VERSIONS");
    assert.match(error.message, /2\.0\.0 without its package/u);
    assert.match(error.message, /ask again naming each package with only its version: sdk 1\.2\.0, py 1\.2\.0\./u);
    assert.deepEqual(error.details, { versions: ["sdk 1.2.0", "py 1.2.0"], named: "2.0.0" });
    return true;
  });
  // A package left out is still refused, naming every version the plan publishes.
  assert.throws(() => assertAnswerAllowsRelease(current(), "sdk 1.2.0, to npm.", PAGE),
    { code: "VIBE64_PUBLISH_ANSWER_VERSIONS", message: /sdk 1\.2\.0, py 1\.2\.0/u });
});

test("numbers that aren't versions don't matter; a full version after another name does", () => {
  // A size, a price, a share, a date and a time: one dot at most, or none, so never a version.
  assert.deepEqual(allowed(["sdk 1.2.0 and py 1.2.0, to npm and PyPI: about 1.5 MB, $0.00, 99.9% built, on 2026-12-24 at 10:30."]),
    ["sdk 1.2.0 and py 1.2.0, to npm and PyPI: about 1.5 MB, $0.00, 99.9% built, on 2026-12-24 at 10:30."]);
  // The words can't tell "Node 22.1.0" from "or 2.0.0", so a full version must follow its own package.
  assert.deepEqual(allowed(["sdk 1.2.0 and py 1.2.0, built with Node 22.1.0."]), []);
});
