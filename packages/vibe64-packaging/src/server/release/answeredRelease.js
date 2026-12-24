// Publish the packages by the person's own typed yes in the chat (the owner, 22 Dec 2026): the AI asks
// `[1] Publish the packages? <each package and its version>`, and the yes confirms the release as the person, with every
// check the Packages page's Publish makes. A yes confirms only what the page would ask nothing more of: a release that
// something stops, or whose preflight needs the person's acknowledgement (a tick on the page), stays the page's, and so
// does a yes to versions other than the plan's. Both publishing experiences (an editor's own Packages page and a host's)
// check an answered release here. The question names only the plan's versions: a package's version beside another one
// for it ("sdk 1.2.0, then sdk 2.0.0"), or a full version without its package ("sdk 1.2.0 or 2.0.0"), is refused too:
// the yes would otherwise be to words that named a version the release doesn't publish.
import { publishError } from "../errors.js";

const named = (checks) => checks.map(({ label, message }) => `${label}: ${message}`).join(" ");

/** Each package the plan publishes with a version, as `<id> <version>`. @param {{ packages: object[] }} plan */
const versionsOf = (plan) => plan.packages.filter((entry) => entry.version).map(({ id, version }) => `${id} ${version}`);

/** A text as a regular expression matches it literally. @param {string} text */
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Every version-like number the AI's words name, whole (`1.2.0`, `v1.2.0`, `1.2.0-beta.1`, `1.2.0rc1`, `1.5`): digits,
 * a dot, then what a version goes on with, ending on a letter or digit, so a full stop after it isn't part of it.
 */
const VERSION_LIKE = /(?<![\w.+-])v?(\d+\.[\d.a-z+-]*[\da-z])(?![.+-]?\w)/giu;

/** A full version: three numbers or more (`1.2.0`), unlike a price, size or share (`$1.50`, `1.5 MB`, `99.9%`). */
const FULL_VERSION = /^\d+(?:\.\d+){2}/u;

/**
 * Each version-like number of the AI's words, with the package whose id comes right before it (`sdk 1.2.0`,
 * `sdk@1.2.0`, `sdk: v1.2.0`, `sdk (1.2.0)`), or none.
 * @param {string} asked
 * @param {object[]} packages the plan's packages that publish a version
 * @returns {{ version: string, entry: object | null }[]}
 */
function namedVersions(asked, packages) {
  const owners = packages.map((entry) => ({ entry, before: new RegExp(`(?:^|[^\\w-])${escaped(entry.id)}[\\s:@=(]{1,3}$`, "iu") }));
  return [...asked.matchAll(VERSION_LIKE)].map((match) => {
    const before = asked.slice(0, match.index);
    return { version: match[1], entry: owners.find((owner) => owner.before.test(before))?.entry || null };
  });
}

/** Whether a version named for a package is its plan version. */
const isPlanVersion = ({ version, entry }) => version.toLowerCase() === entry.version.toLowerCase();

/**
 * Refuses a question that names a version the person's yes can't confirm: the first one named for a package that
 * isn't its plan version, or the first full version named without its package (the words can't tell `Node 22.1.0`
 * from `or 2.0.0`). A number that is no full version and follows no package (a price, a size, a share) doesn't matter.
 * Then every package that publishes a version must be named with it.
 * @param {{ packages: object[] }} plan
 * @param {string} asked
 */
function assertNamesOnlyPlanVersions(plan, asked) {
  const versions = versionsOf(plan);
  const askAgain = `Nothing was published: ask again naming each package with only its version: ${versions.join(", ")}.`;
  const packages = plan.packages.filter((entry) => entry.version);
  const mentions = namedVersions(String(asked || ""), packages);
  const other = mentions.find((mention) => mention.entry ? !isPlanVersion(mention) : FULL_VERSION.test(mention.version));
  if (other?.entry) {
    const wrong = `${other.entry.id} ${other.version}`;
    throw publishError(
      "VIBE64_PUBLISH_ANSWER_VERSIONS",
      `The question named ${wrong}, but this release publishes ${other.entry.id} ${other.entry.version}. ${askAgain}`,
      { versions, named: wrong },
      { messageCode: "VIBE64_PUBLISH_ANSWER_VERSIONS_OTHER" }
    );
  }
  if (other) {
    throw publishError(
      "VIBE64_PUBLISH_ANSWER_VERSIONS",
      `The question named the version ${other.version} without its package right before it. ${askAgain}`,
      { versions, named: other.version },
      { messageCode: "VIBE64_PUBLISH_ANSWER_VERSIONS_UNATTACHED" }
    );
  }
  if (packages.some((entry) => !mentions.some((mention) => mention.entry === entry))) {
    throw publishError(
      "VIBE64_PUBLISH_ANSWER_VERSIONS",
      `The question didn't name each package with the version this release publishes: ${versions.join(", ")}. `
        + "Nothing was published: ask again naming each.",
      { versions },
      { messageCode: "VIBE64_PUBLISH_ANSWER_VERSIONS_UNNAMED" }
    );
  }
}

/**
 * Refuses an answered release the person's yes can't confirm, naming why: what stops it, what needs their
 * acknowledgement on the Packages page, or the plan's versions where the question named others.
 * @param {{ plan: { packages: object[] }, preflight: { blocked: boolean, checks: object[], acknowledgementsNeeded: string[] } }} current
 * @param {string} asked the AI's words after the question's opening
 * @param {string} page the Packages page's name
 */
function assertAnswerAllowsRelease(current, asked, page) {
  const { preflight, plan } = current;
  const stops = preflight.checks.filter((check) => !check.ok && check.severity === "block");
  if (stops.length) {
    throw publishError(
      "VIBE64_PUBLISH_PREFLIGHT_BLOCKED",
      `Preflight stops this release: ${named(stops)} Fix it first; the ${page} page shows each check.`,
      { checks: stops.map(({ id }) => id) }
    );
  }
  const unacknowledged = preflight.checks.filter((check) => preflight.acknowledgementsNeeded.includes(check.id));
  if (unacknowledged.length) {
    throw publishError(
      "VIBE64_PUBLISH_PREFLIGHT_UNACKNOWLEDGED",
      `This release needs the person's acknowledgement, which only the ${page} page takes: ${named(unacknowledged)} `
        + `Open ${page}, acknowledge it there and press Publish.`,
      { checks: unacknowledged.map(({ id }) => id) }
    );
  }
  assertNamesOnlyPlanVersions(plan, asked);
}

/**
 * What an answered release that started tells the AI: each package and version, where they go and the saved commit.
 * @param {{ plan: { packages: object[], targets: { id: string }[], savedCommit: string } }} current
 * @param {string} page the Packages page's name
 */
function answeredReleaseMessage({ plan }, page) {
  const versions = versionsOf(plan);
  return `Publish the packages started: ${versions.length ? versions.join(", ") : plan.packages.map(({ id }) => id).join(", ")}, `
    + `to ${plan.targets.map(({ id }) => id).join(", ")}, from the saved commit ${plan.savedCommit.slice(0, 7)}. The ${page} page follows it.`;
}

export { answeredReleaseMessage, assertAnswerAllowsRelease };
