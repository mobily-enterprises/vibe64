import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../atomicFile.js";
import { folderEntries, planningContext, plainFolder } from "../privateStoreEntries.js";
import { privateStatePath } from "../privateStores.js";

// Until 24 Dec 2026 a renewal's successor never got its predecessor's trusted created_by, the person who made the
// session, whose sessions alone its units see and which alone, when it is the workspace owner, takes the owner's own
// credentials (Terminals' sessionViewResolver.js). Renewal now carries it; here each open or closing session with no
// created_by gets the one of the session it was renewed from, as the editor's own records prove it: the project's
// renewal records (editor-private/projects/<key>/session-renewals/<predecessor>.json, each naming its successor), and
// the predecessor's trusted record (editor-private/projects/<key>/sessions/<predecessor>/created_by), which an
// archived session keeps. A predecessor with none is followed to the session it was renewed from in turn. Nothing of a
// session's own folder is read (its renewed_from or created_by there are the session's AI's to write), and a session
// nothing proves stays without one (it is placed with the owner's sessions but takes no owner's credentials). Only new
// files are written, so nothing is backed up; a session that has a created_by is left, so a retry writes the rest.
// The places and names are this script's own, as published.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const RECORD_LIMIT = 1024 * 1024;
const CREATED_BY_LIMIT = 4096;

/** The folders and plain files in folder, a plain folder; [] when it is missing or a link (privateStoreEntries.js). */
async function entries(ctx, folder) {
  return await plainFolder(ctx, path.relative(ctx.systemRoot, folder)) ? folderEntries(ctx, folder) : [];
}

/** A small plain file's text, never through a link; null for none, a link, another kind or one too large. */
async function readSmall(file, limit) {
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
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

async function hasEntry(file) {
  return lstat(file).then(() => true, (error) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  });
}

/**
 * Each successor a project's renewal records name, with the session it was renewed from; a successor two records name
 * is left out (nothing proves which), as is a record that does not parse or names another session than its file.
 */
async function renewalPredecessors(ctx, renewalsRoot, report) {
  const named = new Map();
  for (const entry of await entries(ctx, renewalsRoot)) {
    const id = entry.name.endsWith(".json") ? entry.name.slice(0, -".json".length) : "";
    if (!entry.isFile() || !SESSION_ID.test(id)) continue;
    const file = path.join(renewalsRoot, entry.name);
    let record = null;
    try {
      record = JSON.parse(await readSmall(file, RECORD_LIMIT) ?? "null");
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const successor = typeof record?.successor?.sessionId === "string" ? record.successor.sessionId : "";
    if (record?.sessionId !== id) {
      report("warning", `Renewal record ${file} does not name its own session; it proves no session's creator.`);
      continue;
    }
    if (!SESSION_ID.test(successor) || successor === id) continue;
    named.set(successor, named.has(successor) ? "" : id);
  }
  return named;
}

export default {
  id: "20261224-session-creators",
  async run({ systemRoot, apply, report }) {
    const ctx = planningContext(systemRoot);
    const projects = path.join(systemRoot, "projects");
    const fills = [];
    let unproved = 0;
    for (const project of await entries(ctx, projects)) {
      if (!project.isDirectory()) continue;
      const records = (id) => privateStatePath(systemRoot, "projects", project.name, "sessions", id, "created_by");
      const missing = [];
      for (const group of ["active", "closing"]) {
        for (const session of await entries(ctx, path.join(projects, project.name, "sessions", group))) {
          if (session.isDirectory() && SESSION_ID.test(session.name) && !await hasEntry(records(session.name))) {
            missing.push(session.name);
          }
        }
      }
      if (missing.length === 0) continue;
      // Read only where a session has no creator: the renewal records, once per project.
      const predecessors = await renewalPredecessors(ctx, privateStatePath(systemRoot, "projects", project.name, "session-renewals"), report);
      for (const sessionId of missing) {
        let person = "";
        const seen = new Set([sessionId]);
        for (let current = predecessors.get(sessionId); current && !seen.has(current); current = predecessors.get(current)) {
          seen.add(current);
          person = String(await readSmall(records(current), CREATED_BY_LIMIT) ?? "").trim();
          if (person) break;
        }
        if (person && !/[\r\n]/u.test(person)) fills.push({ to: records(sessionId), person, project: project.name, sessionId });
        else unproved += 1;
      }
    }
    for (const skipped of ctx.skipped) report("warning", `${skipped} is a link or another kind of file; left unread.`);
    report("info", `${fills.length} renewed session(s) to give their predecessor's creator (created_by); ` +
      `${unproved} session(s) with no creator nothing proves, left without one (placed with the owner's sessions, ` +
      "never given the owner's credentials).");
    if (!apply) return;
    for (const { to, person } of fills) {
      await writeFileAtomic(to, `${person}\n`, { directoryMode: 0o700, fileMode: 0o600 });
    }
    report("info", `Gave ${fills.length} renewed session(s) their predecessor's creator; no other record was changed.`);
  }
};
