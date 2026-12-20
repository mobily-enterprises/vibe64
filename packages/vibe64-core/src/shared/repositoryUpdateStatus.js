import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { nonnegativeInteger, normalizeSavedBy } from "./newerSavedVersions.js";

// The session metadata entry holding its last saved-version check.
const REPOSITORY_UPDATE_CHECK_METADATA = "repository_update_check";

const REPOSITORY_UPDATE_RELATIONSHIPS = new Set([
  "ahead",
  "behind",
  "current",
  "diverged"
]);

function boundedText(value, maximum) {
  return normalizeText(value).slice(0, maximum);
}

function normalizeIncomingVersion(value = {}) {
  const commit = normalizeText(value.commit);
  if (!/^[a-f0-9]{40,64}$/u.test(commit)) {
    return null;
  }
  // Which session saved it, when Save recorded that (savedVersions.js); never read from the commit.
  const savedBy = normalizeSavedBy(value.savedBy);
  return {
    author: boundedText(value.author, 200),
    committedAt: boundedText(value.committedAt, 100),
    commit,
    isMerge: value.isMerge === true,
    message: boundedText(value.message, 1000),
    shortCommit: commit.slice(0, 8),
    ...(savedBy ? { savedBy } : {})
  };
}

function repositoryUpdateRelationship(aheadValue = 0, behindValue = 0) {
  const ahead = nonnegativeInteger(aheadValue);
  const behind = nonnegativeInteger(behindValue);
  if (ahead > 0 && behind > 0) {
    return "diverged";
  }
  if (behind > 0) {
    return "behind";
  }
  if (ahead > 0) {
    return "ahead";
  }
  return "current";
}

function repositoryUpdateStrategy(relationship = "") {
  return relationship === "behind" || relationship === "diverged"
    ? "rebase"
    : "none";
}

function normalizeRepositoryUpdateCheck(value = {}, checkedAt = new Date().toISOString()) {
  const ahead = nonnegativeInteger(value.ahead);
  const behind = nonnegativeInteger(value.behind);
  const relationship = repositoryUpdateRelationship(ahead, behind);
  const incomingVersions = Array.isArray(value.incomingVersions)
    ? value.incomingVersions.map(normalizeIncomingVersion).filter(Boolean).slice(0, 5)
    : [];
  // Each connected copy's position against its own main; one behind makes the session's Update available.
  const connected = Array.isArray(value.connected)
    ? value.connected.filter(copy => normalizeText(copy?.name)).map(copy => ({
      behind: nonnegativeInteger(copy.behind),
      canonicalCommit: normalizeText(copy.canonicalCommit),
      name: normalizeText(copy.name)
    }))
    : [];
  // How many files the newer saved versions change together, and the branch they are on, when the check read them.
  const incomingFileCount = Number(value.incomingFileCount);
  const branch = boundedText(value.branch, 256);
  // A session saving to another branch: how many commits of the project's branch it lacks.
  const mainBranch = boundedText(value.mainBehind?.branch, 256);
  const mainBehind = mainBranch ? { branch: mainBranch, behind: nonnegativeInteger(value.mainBehind.behind) } : null;
  return {
    ahead,
    behind,
    ...(branch ? { branch } : {}),
    canonicalCommit: normalizeText(value.canonicalCommit),
    checkedAt: normalizeText(checkedAt),
    ...(behind > 0 && Number.isSafeInteger(incomingFileCount) && incomingFileCount >= 0 ? { incomingFileCount } : {}),
    incomingVersions,
    ...(mainBehind ? { mainBehind } : {}),
    incomingVersionsTruncated:
      value.incomingVersionsTruncated === true || behind > incomingVersions.length,
    relationship,
    sessionHead: normalizeText(value.sessionHead),
    ...(value.historyReview ? { historyReview: value.historyReview } : {}),
    ...(connected.length ? { connected } : {}),
    updateAvailable: Boolean(value.historyReview) || behind > 0 || connected.some(copy => copy.behind > 0),
    updateStrategy: repositoryUpdateStrategy(relationship)
  };
}

export {
  REPOSITORY_UPDATE_CHECK_METADATA,
  REPOSITORY_UPDATE_RELATIONSHIPS,
  normalizeRepositoryUpdateCheck,
  repositoryUpdateRelationship,
  repositoryUpdateStrategy
};
