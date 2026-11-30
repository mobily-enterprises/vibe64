// A session's own copies of the repositories its connections file lists, at
// <session>/connected/<name>. Prepare makes the missing ones. Save, Update,
// update checks, conflict repair and recovery reach each copy through the same
// engine as the session's own repository: as a GitHub session of that
// repository whose source is the copy and whose branch is the repository's main.
import { lstat, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  connectedRepositoryName,
  sessionConnectedCopies,
  sessionConnectedCopyPath
} from "@local/vibe64-core/server/projectRepository";
import { sessionSourcePath } from "@local/vibe64-core/server/sessionSourcePath";
import { runVibe64Command } from "@local/vibe64-execution/server";
import { normalizeText } from "@jskit-ai/kernel/shared/support/normalize";
import { doNothing } from "@local/vibe64-core/shared/doNothing";
import {
  SESSION_BRANCH_PREFIX,
  cloneCanonicalSource,
  githubMirrorCanReference,
  removeClonedDefaultBranch,
  runGit
} from "./sessionSource.js";
import { newerSavedFromCheck, newerSavedRefusal } from "./sessionNewerSaved.js";
import { saveError } from "./sessionWorkCommands.js";
import {
  inspectSessionWork,
  prepareSessionWorkSaveMessage,
  recoverSessionWorkSave,
  retireSessionWorkSave,
  saveSessionWork
} from "./sessionWorkSave.js";
import { checkSessionUpdates, conflictMessage, updateSessionWork } from "./sessionWorkUpdate.js";
import { recoverSessionWorkUpdate } from "./sessionWorkUpdateRecovery.js";

function connectedCopyRemoteUrl(repository = "") {
  return `https://github.com/${repository}.git`;
}

function shortCommit(commit = "") {
  return normalizeText(commit).slice(0, 12);
}

/**
 * The derived artifacts one copy keeps: the given ones only when the copy is
 * itself a Genesis project, with a Blueprint. A plain repository has none, so
 * its Save and Update regenerate nothing.
 * @param {object} copy
 * @param {string[]} derivedArtifactPaths
 */
async function copyDerivedArtifactPaths(copy, derivedArtifactPaths = []) {
  if (!derivedArtifactPaths.length) return [];
  return (await lstat(path.join(copy.path, "genesis", "blueprint.md")).catch(() => null))?.isFile() ? derivedArtifactPaths : [];
}

/**
 * A copy's conflict paths as the session's source names them: the person and
 * its agents work from there, and the copy sits beside it.
 * @param {string} name
 */
function copyConflictPrefix(name) {
  return `../connected/${name}/`;
}

/**
 * The session as its Git actor sees one copy: a GitHub session of that repository.
 * @param {object} session
 * @param {{ repository: string }} copy
 */
function connectedCopyActorSession(session = {}, copy = {}) {
  return {
    ...session,
    metadata: {
      ...(session.metadata || {}),
      repository_mode: "github",
      source_remote_url: connectedCopyRemoteUrl(copy.repository)
    }
  };
}

/**
 * The session and project the Save and Update engine reads for one copy.
 * @param {object} session
 * @param {object} project the session's own project
 * @param {{ repository: string, branch: string, path: string, baseCommit: string, canonicalCommit: string }} copy
 */
function connectedCopyWork(session = {}, project = {}, copy = {}) {
  const github = { cloneUrl: connectedCopyRemoteUrl(copy.repository), fullName: copy.repository };
  return {
    project: {
      githubMirrorOptional: true,
      githubMirrorPath: "",
      githubRepository: github,
      ownerUserKey: normalizeText(project.ownerUserKey || project.githubRepository?.owner),
      repository: { defaultBranch: copy.branch, github, mode: "github" },
      repositoryMode: "github",
      slug: normalizeText(project.slug || project.projectSlug)
    },
    session: {
      metadata: {
        base_commit: copy.baseCommit,
        canonical_commit: copy.canonicalCommit,
        source_path: copy.path
      },
      sessionId: session.sessionId,
      sourcePath: copy.path
    }
  };
}

/**
 * A failure that names the repository it belongs to, keeping its code.
 * @param {string} name
 * @param {unknown} error
 */
function connectedCopyError(name, error) {
  const message = normalizeText(error?.message) || "It could not be read.";
  return Object.assign(new Error(`Connected repository ${name}: ${message}`), {
    code: normalizeText(error?.code) || "vibe64_connected_copy_failed",
    details: error?.details || {},
    ...(error?.messageCode ? { messageCode: error.messageCode, messageParams: error.messageParams } : {}),
    ...(error?.status ? { status: error.status } : {})
  });
}

async function readDefaultBranch(remoteUrl, cwd, commandOptions) {
  const listing = await runGit(cwd, ["ls-remote", "--symref", remoteUrl, "HEAD"], [cwd], commandOptions);
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/mu.exec(listing)?.[1];
  if (!branch) {
    throw saveError("Its repository has no default branch to copy.", "vibe64_connected_copy_branch_missing");
  }
  return branch;
}

async function cloneConnectedCopy({ commandOptions, mirror, repository, runCommand, sessionId, sourcePath }) {
  const name = connectedRepositoryName(repository);
  const copyPath = sessionConnectedCopyPath(sourcePath, name);
  const parent = path.dirname(copyPath);
  await mkdir(parent, { recursive: true });
  if (await lstat(copyPath).catch(() => null)) {
    throw saveError(
      `A folder this session did not record is already at ${copyPath}. Move it away, then prepare the workspace again.`,
      "vibe64_connected_copy_path_exists"
    );
  }
  const remoteUrl = connectedCopyRemoteUrl(repository);
  const branch = await readDefaultBranch(remoteUrl, parent, commandOptions);
  const referenceRoot = mirror?.mirrorPath && await githubMirrorCanReference({
    mirrorPath: mirror.mirrorPath,
    remoteUrl: mirror.remoteUrl,
    runCommand
  }) ? mirror.mirrorPath : "";
  const cloned = await cloneCanonicalSource({
    branch,
    commandOptions,
    referenceRoot,
    source: remoteUrl,
    sourceParent: parent,
    sourcePath: copyPath
  });
  const sessionBranch = `${SESSION_BRANCH_PREFIX}${sessionId}`;
  const roots = [parent, copyPath];
  await runGit(copyPath, ["checkout", "-B", sessionBranch, cloned.commit], roots, { runCommand });
  await removeClonedDefaultBranch({
    allowedRoots: roots,
    baselineCommit: cloned.commit,
    clonedBranch: branch,
    commandOptions: { runCommand },
    sessionBranch,
    sourcePath: copyPath
  });
  return { name, repository, branch, path: copyPath, baseCommit: cloned.commit, canonicalCommit: cloned.commit };
}

function counted(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

const UNFINISHED_GIT_OPERATIONS = Object.freeze([
  ["rebase-merge", "a rebase in progress"],
  ["rebase-apply", "a rebase in progress"],
  ["MERGE_HEAD", "a merge in progress"],
  ["CHERRY_PICK_HEAD", "a cherry-pick in progress"],
  ["REVERT_HEAD", "a revert in progress"]
]);

/**
 * The work in one copy that its repository does not hold, read without the
 * network, as a person reads it: uncommitted files, stashes, commits on HEAD
 * or any branch that its main (as recorded, fetched or observed) lacks, and an
 * unfinished rebase, merge, cherry-pick or revert. Files Git ignores are not
 * work. A copy whose folder is gone holds none; one that cannot be read
 * counts as holding work, so nothing treats it as safe to lose.
 * @returns {Promise<string>} empty when it holds no work
 */
async function copyWork(copy, runCommand) {
  if (!(await lstat(copy.path).catch(() => null))?.isDirectory()) return "";
  const git = (args) => runGit(copy.path, args, [path.dirname(copy.path), copy.path], { runCommand });
  try {
    const count = (output) => output.split("\n").filter(Boolean).length;
    const [status, stashes, commits, gitDir] = await Promise.all([
      git(["status", "--porcelain=v1", "--untracked-files=all"]),
      git(["stash", "list"]),
      git(["rev-list", "--count", "HEAD", "--branches", "--not", copy.canonicalCommit, "--remotes", "--glob=refs/vibe64/canonical/*"]),
      git(["rev-parse", "--absolute-git-dir"])
    ]);
    const work = [];
    if (count(status)) work.push(counted(count(status), "uncommitted file", "uncommitted files"));
    if (count(stashes)) work.push(counted(count(stashes), "stash", "stashes"));
    if (Number(commits)) work.push(counted(Number(commits), "commit its main lacks", "commits its main lacks"));
    for (const [marker, description] of UNFINISHED_GIT_OPERATIONS) {
      if (!work.includes(description) && await lstat(path.join(gitDir, marker)).catch(() => null)) work.push(description);
    }
    return work.length < 2 ? work.join("") : `${work.slice(0, -1).join(", ")} and ${work.at(-1)}`;
  } catch (error) {
    return `work that could not be checked (${normalizeText(error?.message) || "Git could not read it"})`;
  }
}

/**
 * Prepare never replaces a copy: a recorded copy whose folder the list now
 * gives to another repository of the same name refuses it before anything
 * changes. Such a copy whose folder is gone holds nothing, so its record goes.
 * @returns {Promise<object[]>} the recorded copies Prepare keeps working with
 */
async function refuseChangedRepositories({ connections, recorded, runCommand }) {
  const kept = [];
  for (const copy of recorded) {
    const replacement = connections.find(({ fullName }) =>
      fullName !== copy.repository && connectedRepositoryName(fullName) === copy.name)?.fullName;
    if (!replacement) {
      kept.push(copy);
    } else if ((await lstat(copy.path).catch(() => null))?.isDirectory()) {
      const work = await copyWork(copy, runCommand);
      throw saveError(
        `Connected repository ${copy.name} now names ${replacement}, but this session's copy at ${copy.path} is a clone of ` +
        `${copy.repository}${work ? ` and holds ${work}` : ""}. Nothing was changed. Save any work in it, move the folder away, then prepare again.`,
        "vibe64_connected_copy_repository_changed",
        { connectedRepository: copy.name, repository: copy.repository, replacement }
      );
    }
  }
  return kept;
}

/**
 * Prepare's part: a copy for every listed repository that has none, from its
 * default branch, through a local GitHub mirror of it when one exists and then
 * dissociated from it. An existing copy is never fetched, reset or replaced
 * (`refuseChangedRepositories`). A copy whose repository is no longer listed is
 * removed only when it holds no work (`copyWork`). Each new copy is recorded as
 * soon as it exists.
 * @param {object} input
 * @param {object} input.commandOptions the clones' GitHub credentials, with their runCommand
 * @param {Array<{ fullName: string }>} input.connections the listed repositories, in order
 * @param {(fullName: string) => Promise<{ mirrorPath: string, remoteUrl: string } | null>} input.mirrorFor
 * @param {string} input.ownRepository this project's own GitHub owner/name, lowercased, if any
 * @param {typeof runVibe64Command} [input.runCommand]
 * @param {object} input.session
 * @param {(copies: object[]) => Promise<void>} input.writeCopies
 */
async function prepareConnectedCopies({
  commandOptions = {},
  connections = [],
  mirrorFor = async () => null,
  ownRepository = "",
  runCommand = runVibe64Command,
  session,
  writeCopies
}) {
  const sourcePath = sessionSourcePath(session);
  if (!sourcePath) {
    throw saveError("This session has no source checkout to keep connected repositories beside.", "vibe64_connected_copy_source_missing");
  }
  const recorded = await refuseChangedRepositories({ connections, recorded: sessionConnectedCopies(session), runCommand });
  const copies = [];
  const lines = [];
  const unlisted = () => recorded.filter(copy => !connections.some(({ fullName }) => fullName === copy.repository));
  for (const { fullName: repository } of connections) {
    const name = connectedRepositoryName(repository);
    try {
      if (repository === ownRepository) {
        throw saveError(
          "It is this project's own repository. Remove it from vibe64.connections.json.",
          "vibe64_connected_source_self_reference"
        );
      }
      const existing = recorded.find(copy => copy.repository === repository);
      if (existing) {
        if (!(await lstat(existing.path).catch(() => null))?.isDirectory()) {
          throw saveError(`This session's copy is missing from ${existing.path}.`, "vibe64_connected_copy_missing");
        }
        copies.push(existing);
        lines.push(`[Connected] ${name} ready at ${shortCommit(existing.baseCommit)}.`);
        continue;
      }
      const copy = await cloneConnectedCopy({
        commandOptions,
        mirror: await mirrorFor(repository),
        repository,
        runCommand,
        sessionId: session.sessionId,
        sourcePath
      });
      copies.push(copy);
      await writeCopies([...copies, ...recorded.filter(item => !copies.some(made => made.repository === item.repository))]);
      lines.push(`[Connected] ${name} copied at ${shortCommit(copy.baseCommit)}.`);
    } catch (error) {
      throw connectedCopyError(name, error);
    }
  }
  for (const copy of unlisted()) {
    const work = await copyWork(copy, runCommand);
    if (!work) {
      await rm(copy.path, { force: true, recursive: true });
      lines.push(`[Connected] ${copy.name} removed; it is no longer listed.`);
    } else {
      copies.push(copy);
      lines.push(`[Connected] ${copy.name} kept: it is no longer listed but holds ${work}. Save it or move it away, then prepare again.`);
    }
  }
  await writeCopies(copies);
  return { copies, lines };
}

/**
 * Each copy's work as the session's own inspection reads it, without the
 * network. A copy that cannot be read counts as unsaved, so nothing treats
 * its work as safe to lose.
 * @param {object} input
 * @param {object[]} input.copies
 * @param {string[]} input.derivedArtifactPaths
 * @param {object} input.project
 * @param {typeof runVibe64Command} [input.runCommand]
 * @param {object} input.session
 */
function inspectConnectedCopies({ copies = [], derivedArtifactPaths = [], project = {}, runCommand, session = {} }) {
  return Promise.all(copies.map(async (copy) => {
    const work = connectedCopyWork(session, project, copy);
    const listed = { name: copy.name, path: copy.path, repository: copy.repository };
    try {
      const inspected = await inspectSessionWork({
        derivedArtifactPaths: await copyDerivedArtifactPaths(copy, derivedArtifactPaths),
        project: work.project,
        ...(runCommand ? { runCommand } : {}),
        session: work.session
      });
      return {
        ...listed,
        // The main commit (and base) this read measured the copy against, as the session records them: a page tells
        // by them whether an update check it holds found what this answer shows.
        baseCommit: normalizeText(copy.baseCommit),
        behind: Number(inspected.behind || 0),
        canonicalCommit: normalizeText(copy.canonicalCommit),
        changedPathCount: inspected.changedPaths?.length || 0,
        status: "ready",
        unsaved: inspected.unsaved === true
      };
    } catch (error) {
      return { ...listed, behind: 0, changedPathCount: 0, error: normalizeText(error?.message), status: "unavailable", unsaved: true };
    }
  }));
}

// The values of work started together once all of it has ended, or else its first failure in the given order, as the
// same work run one after another would have stopped on it.
async function settledInOrder(work) {
  const outcomes = await Promise.allSettled(work);
  const failed = outcomes.find((outcome) => outcome.status === "rejected");
  if (failed) throw failed.reason;
  return outcomes.map((outcome) => outcome.value);
}

/**
 * Each copy against its main, as the session's own update check: whether it
 * is behind and the main commit it saw. The copies are separate repositories,
 * so they are checked at the same time; with no `runProjectSourceExclusive`
 * the caller already holds the project source lock for all of them.
 * @param {object} input
 * @param {object[]} input.copies
 * @param {(copy: object) => Promise<{ commandOptions: object, runCommand: Function }>} input.executionFor
 * @param {string} input.operationId
 * @param {object} input.project
 * @param {Function} [input.runProjectSourceExclusive]
 * @param {object} input.session
 */
async function checkConnectedCopies({ copies = [], executionFor, operationId, project, runProjectSourceExclusive, session }) {
  return settledInOrder(copies.map(async (copy) => {
    const work = connectedCopyWork(session, project, copy);
    try {
      const execution = await executionFor(copy);
      const check = await checkSessionUpdates({
        commandOptions: execution.commandOptions,
        operationId,
        project: work.project,
        runCommand: execution.runCommand,
        runProjectSourceExclusive,
        session: work.session
      });
      return {
        ahead: check.ahead,
        behind: check.behind,
        canonicalCommit: check.canonicalCommit,
        name: copy.name,
        reconciled: check.reconciled === true,
        repository: copy.repository,
        sessionCurrent: check.sessionCurrent === true,
        updateAvailable: check.updateAvailable === true
      };
    } catch (error) {
      throw connectedCopyError(copy.name, error);
    }
  }));
}

/**
 * Save's refusal while a copy's main has newer saved versions: what its check or Save's own refusal read of them,
 * named for the copy.
 * @param {string} name
 * @param {object} [newerSaved]
 */
function updateFirstError(name, newerSaved = {}) {
  return newerSavedRefusal(
    { ...newerSaved, repository: name },
    { connectedRepository: name },
    { messageCode: "vibe64_session_save_branch_changed" }
  );
}

/**
 * Save's part for the copies. It first proves that no copy is behind its main
 * and then runs `beforePush` (the session's own check), so a behind
 * repository refuses Save before anything is pushed. It then saves each copy
 * that has work, in order, and records its new commit before the next one; a
 * refusal stops there. The caller saves the session's own repository last.
 * @param {object} input
 * @param {(ready: Array<object>) => Promise<void>} [input.beforePush] given the copies about to push
 * @param {object[]} input.copies
 * @param {string[]} input.derivedArtifactPaths
 * @param {(copy: object) => Promise<{ commandOptions: object, runCommand: Function }>} input.executionFor
 * @param {(prepared: { changes: object, checkpoint: object }, copy: object) => Promise<string>} input.nameSave
 * @param {(cacheMaintenance: object) => void} [input.onCacheMaintenance]
 * @param {(progress: object) => Promise<void>} [input.onProgress]
 * @param {string} input.operationId
 * @param {object} input.project
 * @param {(commits: object) => Promise<void>} input.recordCommits
 * @param {Function} [input.runProjectSourceExclusive]
 * @param {object} input.session
 * @returns {Promise<Array<{ changedPaths: string[], name: string, saveCommit: string }>>} the copies saved, with the
 * files each saved as the session's source names them
 */
async function saveConnectedCopies({
  beforePush = doNothing,
  copies = [],
  derivedArtifactPaths = [],
  executionFor,
  nameSave,
  onCacheMaintenance = doNothing,
  onProgress = doNothing,
  operationId,
  project,
  recordCommits,
  runProjectSourceExclusive,
  session
}) {
  const ready = [];
  for (const copy of copies) {
    const work = connectedCopyWork(session, project, copy);
    let options;
    let unsaved;
    try {
      const execution = await executionFor(copy);
      options = {
        commandOptions: execution.commandOptions,
        derivedArtifactPaths: await copyDerivedArtifactPaths(copy, derivedArtifactPaths),
        project: work.project,
        runCommand: execution.runCommand,
        session: work.session
      };
      const check = await checkSessionUpdates({ ...options, operationId, runProjectSourceExclusive });
      if (check.updateAvailable === true) throw updateFirstError(copy.name, newerSavedFromCheck(check));
      unsaved = (await inspectSessionWork(options)).unsaved === true;
    } catch (error) {
      if (error?.code === "vibe64_session_save_update_required") throw error;
      throw connectedCopyError(copy.name, error);
    }
    if (unsaved) ready.push({ copy, options });
  }
  // The copies about to push, so the caller can refuse first what this Save would then need.
  await beforePush(ready.map(({ copy }) => copy));
  const saved = [];
  for (const { copy, options } of ready) {
    let result;
    try {
      await onProgress({ kind: "connected", message: `Saving ${copy.name}.`, stage: "connected-saving" });
      const prepared = await prepareSessionWorkSaveMessage({ ...options, operationId });
      result = await saveSessionWork({
        ...options,
        checkpoint: prepared.checkpoint,
        message: await nameSave(prepared, copy),
        onCacheMaintenance,
        operationId,
        runProjectSourceExclusive
      });
    } catch (error) {
      if (error?.code === "vibe64_session_save_update_required") throw updateFirstError(copy.name, error.details?.newerSaved);
      throw connectedCopyError(copy.name, error);
    }
    await recordCommits({
      [copy.name]: { canonicalCommit: result.saveCommit, ...(result.reconciled === true ? { baseCommit: result.saveCommit } : {}) }
    });
    await retireSessionWorkSave({ ...options, operationId });
    saved.push({
      changedPaths: (result.changedPaths || []).map(entry => `${copyConflictPrefix(copy.name)}${entry}`),
      name: copy.name,
      saveCommit: result.saveCommit
    });
    await onProgress({
      kind: "connected",
      message: `[Connected] ${copy.name} saved at ${shortCommit(result.saveCommit)}.`,
      stage: "connected-saved"
    });
  }
  return saved;
}

/**
 * Update's part for the copies: each is rebased onto its main as the
 * session's own repository is. A copy that cannot be updated (a conflict)
 * stays exactly as it was and the others still update. Each result has the
 * line Update reports for it; a conflict's result also has the recovery that
 * its review resumes, with paths from the session's source and the name of its
 * repository (`connectedRepository`). Passing that recovery back with its
 * `reviewedConflictId` resumes the review in that copy only, as the session's
 * own Update does. Each copy's prepared update is reported as
 * `connectedUpdate` progress until it is recorded, so an interrupted Update
 * can recover it (`recoverConnectedCopyUpdate`).
 * @param {object} input
 * @param {() => Promise<void>} [input.beforeSourceChange]
 * @param {object | null} [input.conflictRecovery] a copy conflict's recovery, as a result gave it
 * @param {object[]} input.copies
 * @param {string[]} input.derivedArtifactPaths
 * @param {(copy: object) => Promise<{ commandOptions: object, runCommand: Function }>} input.executionFor
 * @param {(progress: object) => Promise<void>} [input.onProgress]
 * @param {string} input.operationId
 * @param {object} input.project
 * @param {(commits: object) => Promise<void>} input.recordCommits
 * @param {string} [input.reviewedConflictId]
 * @param {Function} [input.runProjectSourceExclusive]
 * @param {object} input.session
 * @param {AbortSignal | null} [input.signal]
 */
async function updateConnectedCopies({
  beforeSourceChange = doNothing,
  conflictRecovery = null,
  copies = [],
  derivedArtifactPaths = [],
  executionFor,
  onProgress = doNothing,
  operationId,
  project,
  recordCommits,
  reviewedConflictId = "",
  runProjectSourceExclusive,
  session,
  signal = null
}) {
  const results = [];
  for (const copy of copies) {
    const work = connectedCopyWork(session, project, copy);
    const prefix = copyConflictPrefix(copy.name);
    const review = conflictRecovery?.connectedRepository === copy.name
      ? {
          conflictRecovery: {
            ...conflictRecovery,
            conflictPaths: (conflictRecovery.conflictPaths || [])
              .map(entry => entry.startsWith(prefix) ? entry.slice(prefix.length) : entry)
          },
          reviewedConflictId
        }
      : {};
    try {
      const execution = await executionFor(copy);
      const result = await updateSessionWork({
        ...review,
        beforeSourceChange,
        commandOptions: execution.commandOptions,
        derivedArtifactPaths: await copyDerivedArtifactPaths(copy, derivedArtifactPaths),
        async onProgress(progress) {
          if (progress.stage !== "prepared") return;
          await onProgress({
            connectedUpdate: { ...progress, name: copy.name, operationId },
            kind: "connected",
            message: `Applying the update to ${copy.name}.`,
            stage: "connected-prepared"
          });
        },
        operationId,
        project: work.project,
        runCommand: execution.runCommand,
        runProjectSourceExclusive,
        session: work.session,
        signal
      });
      await recordCommits({
        [copy.name]: {
          canonicalCommit: result.canonicalCommit,
          ...(result.reconciled === true ? { baseCommit: result.canonicalCommit } : {})
        }
      });
      const line = result.status === "already_current"
        ? `[Connected] ${copy.name} was already current.`
        : `[Connected] ${copy.name} updated to ${shortCommit(result.canonicalCommit)}.`;
      await onProgress({ connectedUpdate: null, kind: "connected", message: line, stage: "connected-updated" });
      results.push({
        canonicalCommit: result.canonicalCommit,
        line,
        name: copy.name,
        status: result.status,
        updatedPathCount: result.updatedPathCount || 0,
        updatedPaths: (result.updatedPaths || []).map(entry => `${prefix}${entry}`)
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      const recovery = error?.code === "vibe64_session_update_conflict" ? error.details?.conflictRecovery || null : null;
      const conflictPaths = (recovery?.conflictPaths || error?.details?.conflictPaths || []).map(entry => `${prefix}${entry}`);
      const message = recovery
        ? conflictMessage(conflictPaths, copy.name)
        : normalizeText(error?.message) || "It could not be updated.";
      // A copy Update could not put back (`undone: false`) says itself how it was left.
      const undone = error?.details?.undone !== false;
      const line = undone ? `[Connected] ${copy.name} was not updated and is unchanged: ${message}` : `[Connected] ${copy.name}: ${message}`;
      await onProgress({ connectedUpdate: null, kind: "connected", message: line, stage: "connected-failed" });
      results.push({
        code: normalizeText(error?.code),
        conflictPaths,
        conflictRecovery: recovery ? { ...recovery, conflictPaths, connectedRepository: copy.name } : null,
        error: message,
        line,
        name: copy.name,
        status: "failed",
        undone
      });
    }
  }
  return results;
}

/**
 * Recovers the copy an interrupted Update was applying, from the prepared
 * update it reported (`connectedUpdate`), exactly as the session's own
 * interrupted Update recovers, and records the copy's new commit. A copy no
 * longer recorded is left alone.
 * @param {object} input
 * @param {() => Promise<void>} [input.beforeSourceChange]
 * @param {object} input.connectedUpdate
 * @param {object[]} input.copies
 * @param {(copy: object) => Promise<{ commandOptions: object, runCommand: Function }>} input.executionFor
 * @param {object} input.project
 * @param {(commits: object) => Promise<void>} input.recordCommits
 * @param {Function} [input.runProjectSourceExclusive]
 * @param {object} input.session
 * @returns {Promise<{ canonicalCommit: string, line: string, name: string } | null>}
 */
async function recoverConnectedCopyUpdate({
  beforeSourceChange = doNothing,
  connectedUpdate = {},
  copies = [],
  executionFor,
  project,
  recordCommits,
  runProjectSourceExclusive,
  session
}) {
  const copy = copies.find(entry => entry.name === normalizeText(connectedUpdate.name));
  if (!copy) return null;
  const work = connectedCopyWork(session, project, copy);
  try {
    const execution = await executionFor(copy);
    const result = await recoverSessionWorkUpdate({
      beforeSourceChange,
      commandOptions: execution.commandOptions,
      project: work.project,
      recovery: connectedUpdate,
      runCommand: execution.runCommand,
      runProjectSourceExclusive,
      session: work.session
    });
    await recordCommits({ [copy.name]: { baseCommit: result.canonicalCommit, canonicalCommit: result.canonicalCommit } });
    return {
      canonicalCommit: result.canonicalCommit,
      line: `[Connected] ${copy.name} updated to ${shortCommit(result.canonicalCommit)}.`,
      name: copy.name
    };
  } catch (error) {
    throw connectedCopyError(copy.name, error);
  }
}

/**
 * Recovers the copies an interrupted Save had pushed but not yet recorded,
 * from the evidence each copy's own repository keeps for that operation. A
 * copy that the Save never pushed, or already recorded, is left as it is.
 * @param {object} input
 * @param {object[]} input.copies
 * @param {(copy: object) => Promise<{ commandOptions: object, runCommand: Function }>} input.executionFor
 * @param {string} input.operationId
 * @param {object} input.project
 * @param {(commits: object) => Promise<void>} input.recordCommits
 * @param {Function} [input.runProjectSourceExclusive]
 * @param {object} input.session
 */
async function recoverConnectedCopySaves({
  copies = [], executionFor, operationId, project, recordCommits, runProjectSourceExclusive, session
}) {
  const recovered = [];
  if (!normalizeText(operationId)) return recovered;
  for (const copy of copies) {
    const work = connectedCopyWork(session, project, copy);
    try {
      const execution = await executionFor(copy);
      const options = {
        commandOptions: execution.commandOptions, project: work.project, runCommand: execution.runCommand, session: work.session
      };
      const result = await recoverSessionWorkSave({ ...options, recovery: { operationId }, runProjectSourceExclusive });
      await recordCommits({
        [copy.name]: { canonicalCommit: result.saveCommit, ...(result.reconciled === true ? { baseCommit: result.saveCommit } : {}) }
      });
      await retireSessionWorkSave({ ...options, operationId });
      recovered.push({ name: copy.name, saveCommit: result.saveCommit });
    } catch (error) {
      if (error?.code === "vibe64_session_save_interrupted_retryable") continue;
      throw connectedCopyError(copy.name, error);
    }
  }
  return recovered;
}

export {
  checkConnectedCopies,
  connectedCopyActorSession,
  connectedCopyError,
  connectedCopyRemoteUrl,
  connectedCopyWork,
  inspectConnectedCopies,
  prepareConnectedCopies,
  recoverConnectedCopySaves,
  recoverConnectedCopyUpdate,
  saveConnectedCopies,
  settledInOrder,
  shortCommit,
  updateConnectedCopies
};
