import { normalizeObject, normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import {
  vibe64SessionPullRequest,
  shortVibe64SessionId
} from "@/lib/vibe64SessionViewModel.js";

function safeRepositoryRemote(value = "") {
  const remote = normalizeText(value);
  if (!remote || /[\r\n\0]/u.test(remote)) {
    return "";
  }
  try {
    const url = new URL(remote);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    // Git's common SCP-style remotes have no URL credential/query surface.
    return /^git@[^\s/:]+:[^\s]+$/u.test(remote) ? remote : "";
  }
}

const CREATED_AT_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** A creation time as the app writes times, such as "Dec 12, 2026, 7:11 AM"; text that is no time stays as it is. */
function createdAtText(value = "") {
  const time = Date.parse(value);
  return Number.isNaN(time) ? value : CREATED_AT_FORMAT.format(time);
}

function githubRepositoryName(project = {}) {
  const github = normalizeObject(project.githubRepository || project.repository?.github);
  return normalizeText(github.fullName || github.repository || github.name);
}

function repositoryFact(session = {}, project = {}) {
  const metadata = normalizeObject(session.metadata);
  const fullName = githubRepositoryName(project);
  const remote = safeRepositoryRemote(
    metadata.source_remote_url ||
    project.repository?.github?.cloneUrl ||
    project.githubRepository?.cloneUrl ||
    project.repository?.remoteUrl
  );
  if (!fullName && !remote) {
    return null;
  }
  const href = remote.startsWith("https://") || remote.startsWith("http://")
    ? remote.replace(/\.git$/u, "")
    : "";
  return {
    copyValue: remote || fullName,
    detail: remote && fullName ? remote : "Canonical Git remote",
    href,
    icon: "$github",
    key: "repository",
    label: "Repository",
    value: fullName || remote
  };
}

function vibe64SessionInfoFacts(session = null, project = {}) {
  if (!session || typeof session !== "object" || Array.isArray(session)) {
    return [];
  }
  const metadata = normalizeObject(session.metadata);
  const agentSession = normalizeObject(session.agentSession);
  const agentThread = normalizeObject(agentSession.thread);
  const agentTurn = normalizeObject(agentSession.turn);
  const sessionId = normalizeText(session.sessionId);
  const sessionRoot = normalizeText(session.sessionRoot);
  const sourcePath = normalizeText(session.sourcePath);
  const projectSource = normalizeText(project.sourceRoot);
  const branch = normalizeText(metadata.branch || session.branch);
  const baseBranch = normalizeText(metadata.base_branch || metadata.source_default_branch);
  const baseCommit = normalizeText(metadata.base_commit);
  const threadId = normalizeText(agentThread.id || agentTurn.threadId);
  const turnId = normalizeText(agentTurn.id || agentTurn.turnId);
  const createdAt = normalizeText(session.manifest?.createdAt || session.createdAt);
  const repository = repositoryFact(session, project);
  const pullRequest = vibe64SessionPullRequest(session);

  return [
    ...(pullRequest ? [{
      key: "pull-request", label: pullRequest.number ? `PR #${pullRequest.number}` : "Pull request branch",
      value: pullRequest.title || pullRequest.headBranch, href: pullRequest.url, icon: "$github",
      detail: `Save to ${pullRequest.headRepository}:${pullRequest.headBranch}`
    }, {
      key: "save-destination", label: "Save destination", value: `${pullRequest.headRepository}:${pullRequest.headBranch}`,
      icon: "$forkRight", detail: "Save updates this pull request branch"
    }] : []),
    {
      copyValue: sessionId,
      detail: "Vibe64 session identifier",
      icon: "$badge",
      key: "session",
      label: "Session",
      value: shortVibe64SessionId(sessionId),
      visible: Boolean(sessionId)
    },
    {
      copyValue: sourcePath,
      detail: session.sourceReady === false ? "Session source is not ready" : "Session source",
      icon: "$folder",
      key: "source",
      label: "Source",
      value: sourcePath,
      visible: Boolean(sourcePath)
    },
    {
      copyValue: projectSource,
      detail: "Project checkout used as the session baseline",
      icon: "$folderSpecial",
      key: "project-source",
      label: "Project baseline",
      value: projectSource,
      visible: Boolean(projectSource && projectSource !== sourcePath)
    },
    {
      copyValue: sessionRoot,
      detail: "Vibe64 conversation and runtime state",
      icon: "$folder",
      key: "session-state",
      label: "Session state",
      value: sessionRoot,
      visible: Boolean(sessionRoot)
    },
    {
      copyValue: branch,
      detail: "Session branch remains recoverable in Git",
      icon: "$forkRight",
      key: "branch",
      label: "Session branch",
      value: branch,
      visible: Boolean(branch)
    },
    {
      copyValue: baseBranch,
      detail: baseCommit ? `Based on ${baseCommit.slice(0, 12)}` : "Project branch cloned for this session",
      icon: "$forkRight",
      key: "base-branch",
      label: "Base branch",
      value: baseBranch,
      visible: Boolean(baseBranch)
    },
    {
      copyValue: baseCommit,
      detail: "Exact project baseline commit",
      icon: "$commit",
      key: "base-commit",
      label: "Base commit",
      value: baseCommit.slice(0, 12),
      visible: Boolean(baseCommit)
    },
    repository,
    {
      copyValue: threadId,
      detail: "Provider thread used to continue this conversation",
      icon: "$smartToy",
      key: "agent-thread",
      label: "Agent thread",
      value: threadId,
      visible: Boolean(threadId)
    },
    {
      copyValue: turnId,
      detail: "Most recently observed provider turn",
      icon: "$smartToy",
      key: "agent-turn",
      label: "Agent turn",
      value: turnId,
      visible: Boolean(turnId)
    },
    {
      copyValue: createdAt,
      detail: "Session creation time",
      icon: "$calendarClock",
      key: "created-at",
      label: "Created",
      value: createdAtText(createdAt),
      visible: Boolean(createdAt)
    }
  ].filter((fact) => fact?.visible !== false && fact?.value);
}

function vibe64SessionInfoText(facts = [], { status = "" } = {}) {
  const lines = (Array.isArray(facts) ? facts : [])
    .map((fact) => {
      const value = normalizeText(fact?.copyValue || fact?.value);
      return value ? { key: fact?.key, text: `${normalizeText(fact?.label) || "Value"}: ${value}` } : null;
    })
    .filter(Boolean);
  const normalizedStatus = normalizeText(status);
  if (normalizedStatus) {
    // Status follows the Session line, which a pull request session's lines come before; first without one.
    lines.splice(lines.findIndex((line) => line.key === "session") + 1, 0, {
      text: `Status: ${normalizedStatus.replaceAll("_", " ")}`
    });
  }
  return lines.map((line) => line.text).join("\n");
}

export {
  safeRepositoryRemote,
  vibe64SessionInfoFacts,
  vibe64SessionInfoText
};
