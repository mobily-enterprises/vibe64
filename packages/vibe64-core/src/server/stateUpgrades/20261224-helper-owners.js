import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../atomicFile.js";
import { privateStatePath } from "../privateStores.js";

// Until this release a short tool-less helper (a session's name, a Save's commit subject, a prompt hint) kept its
// native conversation and its AI selection only in its record, in the session's own folder below the state root
// (background-tasks/session-name.json and save-work.json, artifacts/assistant/prompt-hint-tasks/<key>.json), which
// every session's AI writes as the editor's own account; the record's cleanup deleted the conversation it named, with
// the AI it named. This release keeps them in the project's private folder beside the helper's execution
// (editor-private/projects/<key>/assistant-helpers/<helper id>/owner.json, Terminals' helperExecutions.js), and the
// cleanup reads them there alone. A record names one only while its helper is open: one whose cleanup failed, and is
// retried when its session next starts one or closes. Here each such helper of an open or closing session gets its
// owner kept as its record names it, so its cleanup closes it as before: the owner's choice of 24 Dec 2026. No record
// can be moved whole (it holds the task's other state) or is changed, so nothing is backed up; a helper whose owner
// is kept already is left, so a retry keeps the rest. The places and names are this script's own, as published.
const HELPER_ID = /^[a-z][a-z0-9]{0,31}_[a-f0-9-]+$/u;
const TASK_RECORDS = Object.freeze(["session-name.json", "save-work.json"]);
const PROMPT_HINT_RECORDS = path.join("artifacts", "assistant", "prompt-hint-tasks");
const OWNER = (key, id) => path.join("projects", key, "assistant-helpers", id, "owner.json");

async function entries(folder) {
  try {
    const info = await lstat(folder);
    if (!info.isDirectory()) return [];
    return await readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  }
}

/** A small plain JSON record, never through a link; null for none, a link, another kind or one that does not parse. */
async function readRecord(file) {
  let handle;
  try {
    handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 1024 * 1024) return null;
    return JSON.parse(await handle.readFile("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  } finally {
    await handle.close();
  }
}

/** The helper a record names, as cleanupAssistantHelper reads it: a background task's assistantHelper, or the record. */
function namedHelper(record, inTask) {
  const helper = inTask ? record?.assistantHelper : record;
  const id = typeof helper?.scope?.id === "string" ? helper.scope.id : "";
  return HELPER_ID.test(id) ? { id, helper } : null;
}

export default {
  id: "20261224-helper-owners",
  async run({ systemRoot, apply, report }) {
    const projects = path.join(systemRoot, "projects");
    const owners = [];
    for (const project of await entries(projects)) {
      if (!project.isDirectory()) continue;
      for (const group of ["active", "closing"]) {
        for (const session of await entries(path.join(projects, project.name, "sessions", group))) {
          if (!session.isDirectory()) continue;
          const root = path.join(projects, project.name, "sessions", group, session.name);
          const files = [
            ...TASK_RECORDS.map(name => ({ file: path.join(root, "background-tasks", name), inTask: true })),
            ...(await entries(path.join(root, PROMPT_HINT_RECORDS)))
              .filter(entry => entry.isFile() && entry.name.endsWith(".json"))
              .map(entry => ({ file: path.join(root, PROMPT_HINT_RECORDS, entry.name), inTask: false }))
          ];
          for (const { file, inTask } of files) {
            const named = namedHelper(await readRecord(file), inTask);
            if (!named) continue;
            const to = privateStatePath(systemRoot, OWNER(project.name, named.id));
            if (await lstat(to).then(() => true, () => false)) continue;
            owners.push({ to, helper: named.helper });
          }
        }
      }
    }
    report("info", `${owners.length} open helper(s) to keep the owner of in the editor's private state.`);
    if (!apply) return;
    for (const { to, helper } of owners) {
      const owner = {
        conversationId: typeof helper.conversationId === "string" ? helper.conversationId : "",
        selection: helper.selection ?? null,
        executionProfile: helper.executionProfile ?? null
      };
      await writeFileAtomic(to, `${JSON.stringify(owner)}\n`, { directoryMode: 0o700, fileMode: 0o600 });
    }
    report("info", `Kept the owner of ${owners.length} open helper(s); no record was changed.`);
  }
};
