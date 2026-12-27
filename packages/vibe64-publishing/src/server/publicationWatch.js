import { PACKAGES_PAGE } from "@local/vibe64-core/shared/pageNames";
import { PUBLISHING_ACTIONS } from "./publishingActions.js";

/** @typedef {import("@jskit-ai/kernel/server/types").ActionCatalogue} ActionCatalogue */

function releaseName(release) {
  return release.tags?.[0] || Object.values(release.versions || {})[0] || "The latest release";
}

function summary(release) {
  if (!release) return "Nothing has been released from this project yet.";
  const name = releaseName(release);
  if (release.status === "running") return `${name} is being released.`;
  if (release.status === "succeeded") return `${name} is published on every target.`;
  if (release.status === "partial") return `${name} reached only some of its targets.`;
  if (release.status === "interrupted") return `${name} stopped before it finished.`;
  return `${name} failed.`;
}

/**
 * Colleague's `publication` watch source: the project's latest release, read
 * through the publication history action under the watcher's own project access
 * (and Learn/Develop rule), never from files directly. It asks for that one
 * release: the whole state reads Git and the saved project on every tick, and
 * its newest 30 records can all be dry runs made after the release.
 * @param {object} dependencies
 * @param {ActionCatalogue} dependencies.actionCatalogue
 */
function publicationWatchSource({ actionCatalogue }) {
  async function read({ projectSlug }, context) {
    const latest = await actionCatalogue.execute({
      actionId: PUBLISHING_ACTIONS.HISTORY_LIST,
      input: { kind: "release", limit: 1 },
      context: { ...context, projectSlug }
    });
    // Colleague reports a refused reading (ok false) with its own reason.
    if (latest?.ok === false) return latest;
    const release = latest.releases?.[0] || null;
    return {
      fingerprint: JSON.stringify([release?.id || "", release?.status || ""]),
      summary: summary(release),
      conditionsMet: release?.status === "succeeded" ? ["live"]
        : ["failed", "partial", "interrupted"].includes(release?.status) ? ["failed"] : []
    };
  }

  return Object.freeze({
    id: "publication",
    label: "Publication",
    description: `A project's latest release from its ${PACKAGES_PAGE} page: whether it is published on every target, still running, or failed.`,
    input: { projectSlug: "The exact project slug." },
    conditions: {
      live: "The latest release is published on every target (reported at once if it already is).",
      failed: "The latest release failed, reached only some targets, or stopped before it finished.",
      changed: "Anything about the latest release changed: a release started, finished or failed."
    },
    read
  });
}

export { publicationWatchSource };
