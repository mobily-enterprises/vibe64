import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "../atomicFile.js";
import { folderEntries, planningContext, plainFolder, subfolders } from "../privateStoreEntries.js";
import { privateStatePath } from "../privateStores.js";

// 20261224-helper-owners kept the owners of a session's name, a Save's commit subject and a prompt hint left open by an
// earlier release. This release makes every other kind of tool-less helper take its native conversation and AI
// selection only from the owner its own turn kept (Terminals' helperExecutions.js, owner.json beside the helper's
// execution), never from its record: a database question's receipt (<session>/artifacts/database/assistant-tasks/),
// an OpenCode progress summary's (the session's agent-runs/opencode_server.json), a source explanation's (its cleanup
// ledger in the editor's temporary folder), a Colleague summary's (the person's or a Learn thread's Colleague history)
// and a lesson review's (the learner's review-helper.json). A record names its helper only while it is open: one whose
// close failed, retried at the next one or at its session's close. Without a kept owner its close makes no native call
// and leaves the conversation behind, so here each such helper gets its owner kept as its record names it, as the
// first upgrade did: the owner's choice of 24 Dec 2026. No record is moved or changed (each holds other state), so
// nothing is backed up; a helper whose owner is kept already is left, so a retry keeps the rest. A link, another kind
// of file, one over its size or one that does not parse is left, unread, as is a helper whose own folder is not where
// its kind keeps it. The places and names are this script's own, as published.
const RECORD_LIMIT = 1024 * 1024;
// An agent run keeps the events of its last two turns, and a Colleague history every turn of the person's chats; the
// editor reads each whole, and so does this.
const HISTORY_LIMIT = 256 * 1024 * 1024;
const LEDGER_FILE = "source-editor-explanation-cleanup.json";
const REVIEW_STORES = Object.freeze(["training", path.join("author-preview", "training")]);

/** The names of the folders directly in folder, a plain folder below the state root; [] when it is missing or a link. */
async function folders(ctx, folder) {
  return (await subfolders(ctx, path.relative(ctx.systemRoot, folder))).map((relative) => path.basename(relative));
}

/** The names of the plain .json files directly in folder, a plain folder below the state root. */
async function jsonFiles(ctx, folder) {
  if (!await plainFolder(ctx, path.relative(ctx.systemRoot, folder))) return [];
  return (await folderEntries(ctx, folder)).filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name);
}

/** A plain JSON record, never through a link; null for none, a link, another kind, one over limit or one that does not parse. */
async function readRecord(file, limit = RECORD_LIMIT) {
  let handle;
  try {
    handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) return null;
    return JSON.parse(await handle.readFile("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  } finally {
    await handle.close();
  }
}

/**
 * The open helper a record names, when it is of its kind (prefix) and its own folder is where its kind keeps it
 * (helpersRoot/<id>), as each kind's close checks before it acts; null for any other.
 */
function namedHelper(helper, prefix, helpersRoot) {
  const id = typeof helper?.scope?.id === "string" ? helper.scope.id : "";
  if (!new RegExp(`^${prefix}_[a-f0-9-]+$`, "u").test(id)) return null;
  const root = path.join(helpersRoot, id);
  return helper.scope.workdir === path.join(root, "workdir") && helper.scope.runtimeRoot === path.join(root, "runtime")
    ? { id, helper } : null;
}

/** A project session's database questions' receipts, its progress summary's record and its source explanations' ledger. */
async function sessionHelpers(ctx, key, sessionId, sessionRoot) {
  const { systemRoot } = ctx;
  const helpersRoot = path.join(systemRoot, "projects", key, "assistant-helpers");
  const found = [];
  const receipts = path.join(sessionRoot, "artifacts", "database", "assistant-tasks");
  for (const name of await jsonFiles(ctx, receipts)) {
    found.push(namedHelper(await readRecord(path.join(receipts, name)), "database", helpersRoot));
  }
  const run = await readRecord(path.join(sessionRoot, "agent-runs", "opencode_server.json"), HISTORY_LIMIT);
  found.push(namedHelper(run?.reasoningSummaryHelper, "reasoning", helpersRoot));
  // The ledger is in the editor's temporary folder, the upgrade command's own (the host runs it with the editor's).
  const ledgerKey = createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
  const ledger = await readRecord(path.join(os.tmpdir(), "vibe64-source-editor", ledgerKey, LEDGER_FILE));
  for (const record of Array.isArray(ledger?.records) ? ledger.records : []) {
    if (record?.sessionId === sessionId) found.push(namedHelper(record.helper, "source", helpersRoot));
  }
  const keptRoot = privateStatePath(systemRoot, "projects", key, "assistant-helpers");
  return found.filter(Boolean).map((named) => ({ ...named, keptRoot }));
}

/** The summary Helper of each person's Colleague history and of each Learn thread's, kept beside its history. */
async function colleagueHelpers(ctx) {
  const { systemRoot } = ctx;
  const found = [];
  const histories = privateStatePath(systemRoot, "colleague");
  for (const person of await folders(ctx, histories)) {
    const develop = await readRecord(path.join(histories, person, "conversation.json"), HISTORY_LIMIT);
    const named = namedHelper(develop?.summaryHelper, "summary", path.join(systemRoot, "colleague", person, "summaries"));
    if (named) found.push({ ...named, keptRoot: path.join(histories, person, "conversation-summaries") });
    const learn = path.join(histories, person, "learn");
    for (const file of await jsonFiles(ctx, learn)) {
      const name = file.slice(0, -".json".length);
      const thread = await readRecord(path.join(learn, file), HISTORY_LIMIT);
      const helpersRoot = path.join(systemRoot, "colleague", person, "learn", name, "summaries");
      const learnNamed = namedHelper(thread?.summaryHelper, "summary", helpersRoot);
      if (learnNamed) found.push({ ...learnNamed, keptRoot: path.join(learn, `${name}-summaries`) });
    }
  }
  return found;
}

/** Each learner's lesson review Helper, in the normal and the author-preview learner stores. */
async function reviewHelpers(ctx) {
  const { systemRoot } = ctx;
  const found = [];
  for (const store of REVIEW_STORES) {
    for (const learner of await folders(ctx, privateStatePath(systemRoot, store, "learners"))) {
      const receipt = await readRecord(privateStatePath(systemRoot, store, "learners", learner, "review-helper.json"));
      const named = namedHelper(receipt?.helper, "review", path.join(systemRoot, store, "users", learner, "review-helpers"));
      if (named) found.push({ ...named, keptRoot: privateStatePath(systemRoot, store, "users", learner, "review-helpers") });
    }
  }
  return found;
}

async function openHelpers(systemRoot) {
  const ctx = planningContext(systemRoot);
  const found = [];
  const projects = path.join(systemRoot, "projects");
  for (const key of await folders(ctx, projects)) {
    for (const group of ["active", "closing"]) {
      const sessions = path.join(projects, key, "sessions", group);
      for (const sessionId of await folders(ctx, sessions)) {
        found.push(...await sessionHelpers(ctx, key, sessionId, path.join(sessions, sessionId)));
      }
    }
  }
  return [...found, ...await colleagueHelpers(ctx), ...await reviewHelpers(ctx)];
}

export default {
  id: "20261225-helper-owners-other-kinds",
  async run({ systemRoot, apply, report }) {
    const owners = [];
    for (const { id, helper, keptRoot } of await openHelpers(systemRoot)) {
      const to = path.join(keptRoot, id, "owner.json");
      if (await lstat(to).then(() => true, () => false)) continue;
      owners.push({ to, helper });
    }
    report("info", `${owners.length} other open helper(s) to keep the owner of where no session writes.`);
    if (!apply) return;
    for (const { to, helper } of owners) {
      const owner = {
        conversationId: typeof helper.conversationId === "string" ? helper.conversationId : "",
        selection: helper.selection ?? null,
        executionProfile: helper.executionProfile ?? null
      };
      await writeFileAtomic(to, `${JSON.stringify(owner)}\n`, { directoryMode: 0o700, fileMode: 0o600 });
    }
    report("info", `Kept the owner of ${owners.length} other open helper(s); no record was changed.`);
  }
};
