// Release versions are semantic versions everywhere; PyPI receives the PEP 440
// spelling of the same version (1.5.0-rc.1 -> 1.5.0rc1).
import { publishError } from "../errors.js";

// major.minor.patch with an optional prerelease; a semantic version may add
// build metadata (+build.1), which a release version (and its tag) never has.
const RELEASE_CORE = String.raw`(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?`;
const SEMVER = new RegExp(`^${RELEASE_CORE}(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`, "u");
const RELEASE_VERSION = new RegExp(`^${RELEASE_CORE}$`, "u");
// `v1.5.0`, or `<package>@1.5.0` when packages version independently.
const RELEASE_TAG = new RegExp(`^(?:v|[a-z0-9]+(?:-[a-z0-9]+)*@)${RELEASE_CORE}$`, "u");
const PEP440_PRE = Object.freeze({
  alpha: "a",
  a: "a",
  beta: "b",
  b: "b",
  rc: "rc",
  dev: ".dev",
  post: ".post"
});

function parseSemver(version) {
  const match = SEMVER.exec(version || "");
  if (!match) {
    throw publishError("VIBE64_PUBLISH_VERSION_INVALID", `Version ${version} is not a semantic version such as 1.5.0.`);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : []
  };
}

function isSemver(version) {
  return SEMVER.test(version || "");
}

function isReleaseVersion(version) {
  return RELEASE_VERSION.test(version || "");
}

function compareIdentifiers(left, right) {
  const leftNumeric = /^\d+$/u.test(left);
  const rightNumeric = /^\d+$/u.test(right);
  if (leftNumeric && rightNumeric) return Math.sign(Number(left) - Number(right));
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Semantic Versioning 2.0.0 precedence; build metadata is ignored.
 */
function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  for (const part of ["major", "minor", "patch"]) {
    if (a[part] !== b[part]) return Math.sign(a[part] - b[part]);
  }
  if (!a.prerelease.length || !b.prerelease.length) return Math.sign(b.prerelease.length - a.prerelease.length);
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    if (a.prerelease[index] === undefined) return -1;
    if (b.prerelease[index] === undefined) return 1;
    const order = compareIdentifiers(a.prerelease[index], b.prerelease[index]);
    if (order) return order;
  }
  return 0;
}

// A PEP 440 public version in any spelling PEP 440 normalises (1.5.0rc1, 1.5.0-rc.1, 1.5.0.post1, 1.5.0-1, 1.5.0.dev2):
// epoch, release numbers, pre-release, post-release and dev release.
const PEP440 = /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|b|c|rc|alpha|beta|pre|preview)[-_.]?(\d+)?)?(?:-(\d+)|[-_.]?(post|rev|r)[-_.]?(\d+)?)?(?:[-_.]?(dev)[-_.]?(\d+)?)?$/iu;
const PEP440_PRE_ORDER = Object.freeze({ a: 0, alpha: 0, b: 1, beta: 1, c: 2, rc: 2, pre: 2, preview: 2 });

/** PEP 440's sort key of a version, as `packaging` builds it, or null for one it cannot read. */
function pep440Key(version) {
  const match = PEP440.exec(String(version || "").trim());
  if (!match) return null;
  const [, epoch, release, preLabel, preNumber, postImplicit, postLabel, postNumber, devLabel, devNumber] = match;
  const parts = release.split(".").map(Number);
  while (parts.length > 1 && parts.at(-1) === 0) parts.pop();
  const post = postImplicit !== undefined ? Number(postImplicit) : postLabel ? Number(postNumber || 0) : null;
  const dev = devLabel ? Number(devNumber || 0) : null;
  // A dev release of a final release comes before its pre-releases, and the final release after them.
  const pre = preLabel
    ? [PEP440_PRE_ORDER[preLabel.toLowerCase()], Number(preNumber || 0)]
    : [post === null && dev !== null ? -Infinity : Infinity, 0];
  return [Number(epoch || 0), parts, pre, [post ?? -Infinity], [dev ?? Infinity]];
}

function compareNumbers(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const order = Math.sign((left[index] ?? 0) - (right[index] ?? 0));
    if (order) return order;
  }
  return 0;
}

/**
 * PEP 440's order of two versions, the one PyPI keeps; null when either is no PEP 440 version.
 */
function comparePep440(left, right) {
  const [a, b] = [pep440Key(left), pep440Key(right)];
  if (!a || !b) return null;
  if (a[0] !== b[0]) return Math.sign(a[0] - b[0]);
  for (let index = 1; index < a.length; index += 1) {
    const order = compareNumbers(a[index], b[index]);
    if (order) return order;
  }
  return 0;
}

/**
 * Only prereleases PEP 440 can express: alpha|a, beta|b, rc, dev, post with one number.
 */
function pep440FromSemver(version) {
  const parsed = parseSemver(version);
  if (/\+/u.test(version)) {
    throw publishError("VIBE64_PUBLISH_VERSION_PYPI_METADATA", `Version ${version} has build metadata, which PyPI does not accept.`);
  }
  const release = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  if (!parsed.prerelease.length) return release;
  const [label, number = "0", ...rest] = parsed.prerelease;
  const suffix = PEP440_PRE[label.toLowerCase()];
  if (!suffix || rest.length || !/^\d+$/u.test(number)) {
    throw publishError(
      "VIBE64_PUBLISH_VERSION_PYPI_PRERELEASE",
      `Version ${version} has no PyPI spelling; use a prerelease such as -alpha.1, -beta.1, -rc.1 or -dev.1.`
    );
  }
  return `${release}${suffix}${Number(number)}`;
}

export { RELEASE_TAG, comparePep440, compareSemver, isReleaseVersion, isSemver, pep440FromSemver };
