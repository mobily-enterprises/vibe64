import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeJsonFileAtomic } from "./atomicFile.js";

import {
  isMissingPathError,
  isPlainObject,
  vibe64Error
} from "./core.js";
import {
  resolveProjectRuntimeRoot
} from "./projectState.js";
import { trustedProjectRoot } from "./trustedSessionRecords.js";

// Whether Vibe64 offers a project's sessions next-message suggestions is the project owner's choice. It is kept in the
// project's private folder in the editor's private state (trustedSessionRecords.js's trustedProjectRoot), which every
// session, agent and Preview has hidden though each runs as the editor's own account, at
// editor-private/projects/<key>/settings/prompt-hints.json. Until 24 Dec 2026 it was below the state root, at
// projects/<key>/settings/prompt-hints.json, where any session's AI could change the owner's choice or make every read
// of the project's settings fail with an invalid file; 20261224-prompt-hints-private moves it, and a file left or
// planted in the old place is never read. A runtime root with no private state (not below a state root's projects
// folder: a test's) keeps it in its own settings/.
const PROJECT_PROMPT_HINTS_FILE = "prompt-hints.json";

function projectPromptHintsError(message = "Project prompt-hint settings are invalid.") {
  return vibe64Error(message, "vibe64_project_prompt_hints_invalid");
}

function normalizeProjectPromptHints(value = {}) {
  if (
    !isPlainObject(value) ||
    Object.keys(value).some((field) => field !== "promptHints") ||
    typeof value.promptHints !== "boolean"
  ) {
    throw projectPromptHintsError();
  }
  return { promptHints: value.promptHints };
}

function projectPromptHintsPath(projectRuntimeRoot = "") {
  const root = resolveProjectRuntimeRoot({ projectRuntimeRoot });
  return path.join(trustedProjectRoot(root) || root, "settings", PROJECT_PROMPT_HINTS_FILE);
}

async function readProjectPromptHints({ projectRuntimeRoot = "" } = {}) {
  const filePath = projectPromptHintsPath(projectRuntimeRoot);
  try {
    return {
      filePath,
      settings: normalizeProjectPromptHints(JSON.parse(await readFile(filePath, "utf8")))
    };
  } catch (error) {
    if (isMissingPathError(error)) {
      return {
        filePath,
        settings: { promptHints: true }
      };
    }
    if (error instanceof SyntaxError) {
      throw projectPromptHintsError("Stored project prompt-hint settings are not valid JSON.");
    }
    throw error;
  }
}

async function saveProjectPromptHints({
  projectRuntimeRoot = "",
  settings = {}
} = {}) {
  const filePath = projectPromptHintsPath(projectRuntimeRoot);
  const normalized = normalizeProjectPromptHints(settings);
  await writeJsonFileAtomic(filePath, normalized, { directoryMode: 0o700, fileMode: 0o600 });
  return { filePath, settings: normalized };
}

const __testables = Object.freeze({ normalizeProjectPromptHints, projectPromptHintsPath });

export {
  readProjectPromptHints,
  saveProjectPromptHints,
  __testables
};
