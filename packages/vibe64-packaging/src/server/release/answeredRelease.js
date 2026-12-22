// Publish the packages by the person's own typed yes in the chat (the owner, 22 Dec 2026): the AI asks
// `[1] Publish the packages? <each package and its version>`, and the yes confirms the release as the person, with every
// check the Packages page's Publish makes. A yes confirms only what the page would ask nothing more of: a release that
// something stops, or whose preflight needs the person's acknowledgement (a tick on the page), stays the page's, and so
// does a yes to versions other than the plan's. Both publishing experiences (an editor's own Packages page and a host's)
// check an answered release here.
import { publishError } from "../errors.js";

const named = (checks) => checks.map(({ label, message }) => `${label}: ${message}`).join(" ");

/** Each package the plan publishes with a version, as `<id> <version>`. @param {{ packages: object[] }} plan */
const versionsOf = (plan) => plan.packages.filter((entry) => entry.version).map(({ id, version }) => `${id} ${version}`);

/** A text as a regular expression matches it literally. @param {string} text */
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Whether the AI's words name this package at this version: its id, then the version (`sdk 1.2.0`, `sdk@1.2.0`,
 * `sdk: v1.2.0`), the version a whole one (not `1.2.0-beta`), so another package's version never counts for it.
 */
function namesVersion(asked, { id, version }) {
  const pattern = new RegExp(`(?:^|[^\\w-])${escaped(id)}[\\s:@=(]{1,3}v?${escaped(version)}(?![.+-]?\\w)`, "iu");
  return pattern.test(String(asked || ""));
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
  const unnamed = plan.packages.filter((entry) => entry.version && !namesVersion(asked, entry));
  if (unnamed.length) {
    throw publishError(
      "VIBE64_PUBLISH_ANSWER_VERSIONS",
      `The question didn't name each package with the version this release publishes: ${versionsOf(plan).join(", ")}. `
        + "Nothing was published: ask again naming each.",
      { versions: versionsOf(plan) }
    );
  }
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
