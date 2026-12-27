import { readFile, rm } from "node:fs/promises";
import path from "node:path";

import { writeJsonFileAtomic } from "./atomicFile.js";
import { isMissingPathError, isPlainObject } from "./core.js";
import { createKeyedQueue } from "./keyedOperations.js";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

const PROJECT_RUNTIME_STATE_DIR = "runtime";
const PROJECT_RUNTIME_OPEN_STATE_FILE = "open.json";
// Why the project was last closed, kept until it is opened again.
const PROJECT_RUNTIME_CLOSED_STATE_FILE = "closed.json";
// One editor process writes a project runtime's open state: its opens, touches and closes run one at a time per runtime.
const openStateWrites = createKeyedQueue();

/**
 * Where a project runtime keeps the small record `fileName` of its state (its `runtime/` folder), "" without a root.
 * Each record has one owner: open.json and closed.json here, sleeping-previews.json the Preview's sleep.
 */
function projectRuntimeStatePath(projectRuntimeRoot = "", fileName = "") {
  const root = toText(projectRuntimeRoot);
  return root ? path.join(path.resolve(root), PROJECT_RUNTIME_STATE_DIR, fileName) : "";
}

function projectRuntimeOpenStatePath(projectRuntimeRoot = "") {
  return projectRuntimeStatePath(projectRuntimeRoot, PROJECT_RUNTIME_OPEN_STATE_FILE);
}

function projectRuntimeClosedStatePath(projectRuntimeRoot = "") {
  return projectRuntimeStatePath(projectRuntimeRoot, PROJECT_RUNTIME_CLOSED_STATE_FILE);
}

/**
 * The recorded reason of the last close: `closeReason` is "" when none was recorded (a project closed before reasons
 * were kept stays unknown, never guessed). An unreadable record reads as none, with a warning; it never blocks an open.
 */
async function readProjectRuntimeClose(projectRuntimeRoot = "") {
  const filePath = projectRuntimeClosedStatePath(projectRuntimeRoot);
  if (!filePath) {
    return { closeReason: "" };
  }
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    if (isPlainObject(parsed) && toText(parsed.reason)) {
      return {
        closeReason: toText(parsed.reason),
        ...(toText(parsed.closedAt) ? { closedAt: toText(parsed.closedAt) } : {})
      };
    }
    console.warn(`Vibe64 project runtime: ignored the close record ${filePath}, which names no reason.`);
  } catch (error) {
    if (!isMissingPathError(error)) {
      console.warn(`Vibe64 project runtime: could not read the close record ${filePath}: ${error?.message || error}`);
    }
  }
  return { closeReason: "" };
}

async function readProjectRuntimeOpenState({
  projectRuntimeRoot = ""
} = {}) {
  const filePath = projectRuntimeOpenStatePath(projectRuntimeRoot);
  if (!filePath) {
    return closedProjectRuntimeOpenState("");
  }
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    if (isPlainObject(parsed) && parsed.open === true) {
      return publicProjectRuntimeOpenState({
        ...parsed,
        filePath,
        open: true
      });
    }
  } catch (error) {
    if (!isMissingPathError(error) && !(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return {
    ...closedProjectRuntimeOpenState(filePath),
    ...await readProjectRuntimeClose(projectRuntimeRoot)
  };
}

async function writeProjectRuntimeOpenState({
  projectRuntimeRoot = "",
  projectSlug = "",
  reason = "project-open"
} = {}) {
  const filePath = projectRuntimeOpenStatePath(projectRuntimeRoot);
  if (!filePath) {
    throw new Error("writeProjectRuntimeOpenState requires projectRuntimeRoot.");
  }
  return openStateWrites.run(filePath, async () => {
    const now = new Date().toISOString();
    const state = {
      open: true,
      openedAt: now,
      projectSlug: toText(projectSlug),
      reason: toText(reason) || "project-open",
      updatedAt: now
    };
    // Readers never see a partial file, which they would read as a closed project.
    await writeJsonFileAtomic(filePath, state);
    // Opening forgets why the project was last closed.
    await rm(projectRuntimeClosedStatePath(projectRuntimeRoot), { force: true });
    return publicProjectRuntimeOpenState(state);
  });
}

/**
 * Records activity in an open project runtime: only its updatedAt changes.
 * A closed runtime stays closed: the touch reads and writes in the runtime's
 * write queue, so a Close (which runs outside the project's open queue when
 * someone asks for it) never has its removed marker written back.
 */
async function touchProjectRuntimeOpenState({
  projectRuntimeRoot = ""
} = {}) {
  const filePath = projectRuntimeOpenStatePath(projectRuntimeRoot);
  if (!filePath) {
    return publicProjectRuntimeOpenState(closedProjectRuntimeOpenState(""));
  }
  return openStateWrites.run(filePath, async () => {
    const current = await readProjectRuntimeOpenState({ projectRuntimeRoot });
    if (current.open !== true) {
      return publicProjectRuntimeOpenState(current);
    }
    const state = { ...current, updatedAt: new Date().toISOString() };
    await writeJsonFileAtomic(filePath, state);
    return state;
  });
}

/**
 * Closes the project runtime and records why (`reason`, such as idle-timeout or user-close-project) until it is opened
 * again. `keepRecordedReason`: a close that only found the project already closed keeps the reason recorded then.
 */
async function clearProjectRuntimeOpenState({
  keepRecordedReason = false,
  projectRuntimeRoot = "",
  reason = ""
} = {}) {
  const filePath = projectRuntimeOpenStatePath(projectRuntimeRoot);
  if (!filePath) {
    return publicProjectRuntimeOpenState(closedProjectRuntimeOpenState(""));
  }
  return openStateWrites.run(filePath, async () => {
    // The reason is recorded before the open marker goes, so no read in between sees the project closed without one;
    // readers ignore it while the marker remains.
    const state = await recordProjectRuntimeClose(projectRuntimeRoot, { keepRecordedReason, reason });
    await rm(filePath, {
      force: true
    });
    return publicProjectRuntimeOpenState(state);
  });
}

async function recordProjectRuntimeClose(projectRuntimeRoot, { keepRecordedReason, reason }) {
  if (keepRecordedReason || !toText(reason)) {
    const recorded = await readProjectRuntimeClose(projectRuntimeRoot);
    if (recorded.closeReason || !toText(reason)) {
      return { open: false, ...recorded };
    }
  }
  const closed = { closedAt: new Date().toISOString(), reason: toText(reason) };
  try {
    await writeJsonFileAtomic(projectRuntimeClosedStatePath(projectRuntimeRoot), closed);
  } catch (error) {
    // The project is closed all the same; only its reason is unknown.
    console.warn(`Vibe64 project runtime: could not record why ${projectRuntimeRoot} closed: ${error?.message || error}`);
    return { open: false };
  }
  return { open: false, closeReason: closed.reason, closedAt: closed.closedAt };
}

function publicProjectRuntimeOpenState(state) {
  const open = state?.open === true;
  if (!open) {
    return {
      open,
      closeReason: toText(state?.closeReason),
      ...(toText(state?.closedAt) ? { closedAt: toText(state.closedAt) } : {})
    };
  }
  return {
    open,
    ...(toText(state.openedAt) ? { openedAt: toText(state.openedAt) } : {}),
    ...(toText(state.projectSlug) ? { projectSlug: toText(state.projectSlug) } : {}),
    ...(toText(state.reason) ? { reason: toText(state.reason) } : {}),
    ...(toText(state.updatedAt) ? { updatedAt: toText(state.updatedAt) } : {})
  };
}

function closedProjectRuntimeOpenState(filePath = "") {
  return {
    filePath,
    open: false
  };
}

const __testables = Object.freeze({ projectRuntimeOpenStatePath });

export {
  clearProjectRuntimeOpenState,
  projectRuntimeStatePath,
  publicProjectRuntimeOpenState,
  readProjectRuntimeOpenState,
  touchProjectRuntimeOpenState,
  writeProjectRuntimeOpenState,
  __testables
};
