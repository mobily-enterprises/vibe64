import { createHash } from "node:crypto";
import path from "node:path";
import { isPlainObject, vibe64Error } from "@local/vibe64-core/server/core";
import { connectedRepositoryName } from "@local/vibe64-core/server/projectRepository";
import { writeSourceFileAtomic } from "./projectEnvironmentFiles.js";
import {
  connectedPackageTypeListText,
  connectedPackageTypeUsesScript,
  isConnectedPackageType
} from "@local/vibe64-genesis/shared/connectedPackageTypes";
import { readFileBeneath } from "@local/vibe64-execution/server/filesBeneath";
import { vibe64SharedModes } from "@local/vibe64-execution/server/hostProfile";
import { CONNECTED_PROJECTS_LIMIT } from "../shared/contracts.js";

const CONNECTED_PROJECTS_FILE = "vibe64.connections.json";
const GITHUB_REPOSITORY_URL_PREFIX = "https://github.com/";
const CONNECTED_PROJECTS_MAX_BYTES = 64 * 1024;

function invalid(message) {
  throw vibe64Error(`${CONNECTED_PROJECTS_FILE}: ${message}`, "vibe64_connections_invalid");
}

function refuseEntry(entry, index, message) {
  const name = typeof entry?.name === "string" ? entry.name.trim() : "";
  // eslint-disable-next-line no-control-regex -- A name shown in a refusal must stay on one line.
  const shown = name && name.length <= 100 && !/[\x00-\x1f\x7f]/u.test(name) ? ` (${name})` : "";
  return invalid(`Repository ${index + 1}${shown}: ${message}`);
}

function normalizeConnectedProjects(value) {
  if (!isPlainObject(value) || Object.keys(value).some((key) => key !== "repositories") ||
      !Array.isArray(value.repositories) || value.repositories.length > CONNECTED_PROJECTS_LIMIT) {
    invalid(`Expected a repositories array with at most ${CONNECTED_PROJECTS_LIMIT} entries.`);
  }
  const repositories = new Set();
  const names = new Set();
  return {
    repositories: value.repositories.map((entry, index) => {
      // A refusal names the entry it is about, so a list of many shows which row to fix.
      const refuse = (message) => refuseEntry(entry, index, message);
      if (!isPlainObject(entry) ||
        Object.keys(entry).some((key) => !["name", "repository", "relationship", "type", "script"].includes(key))) {
        refuse("Each repository must contain name, repository and relationship, with optional type and script.");
      }
      // eslint-disable-next-line no-control-regex -- Display names must stay on one line without ASCII control characters.
      if (typeof entry.name !== "string" || !entry.name.trim() || entry.name.length > 100 || /[\x00-\x1f\x7f]/u.test(entry.name)) {
        refuse("Each repository needs a name of 1–100 characters on one line.");
      }
      const match = typeof entry.repository === "string" && entry.repository.length <= 512 &&
      entry.repository.match(/^https:\/\/github\.com\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/iu);
      if (!match || [".", ".."].includes(match[2])) {
        refuse("Use a GitHub HTTPS repository URL without credentials, query or fragment.");
      }
      const repository = `${GITHUB_REPOSITORY_URL_PREFIX}${match[1]}/${match[2]}`.toLowerCase();
      if (repositories.has(repository)) refuse("A repository may appear only once, regardless of its display name.");
      repositories.add(repository);
      // Each session copies a connected repository into a folder named after it.
      const copyName = connectedRepositoryName(repository);
      if (names.has(copyName)) refuse(`Two connected repositories are both named ${copyName}. Keep only one of them.`);
      names.add(copyName);
      if (!["dependency", "composition"].includes(entry.relationship)) refuse("Relationship must be dependency or composition.");
      if (entry.type !== undefined && !isConnectedPackageType(entry.type)) {
        refuse(`Type must be ${connectedPackageTypeListText()}, or omitted to use the consuming Stack default.`);
      }
      if (entry.script !== undefined && (typeof entry.script !== "string" || !entry.script.trim() || entry.script.length > 1024 ||
        // eslint-disable-next-line no-control-regex -- Script paths must exclude ASCII control characters.
        /[\\:\x00-\x1f\x7f]/u.test(entry.script) ||
        entry.script.split("/").some(part => ["", ".", "..", ".git"].includes(part.toLowerCase())))) {
        refuse("Script must be a project-relative path outside .git, without absolute paths or traversal.");
      }
      if (entry.type !== undefined && connectedPackageTypeUsesScript(entry.type) && entry.script === undefined) {
        refuse("A custom connection requires its project-relative script.");
      }
      if (entry.type !== undefined && !connectedPackageTypeUsesScript(entry.type) && entry.script !== undefined) {
        refuse(`The ${entry.type} connection cannot have a custom script; only custom connections select a script.`);
      }
      return {
        name: entry.name.trim(),
        repository,
        relationship: entry.relationship,
        ...(entry.type === undefined ? {} : { type: entry.type }),
        ...(entry.script === undefined ? {} : { script: entry.script })
      };
    })
  };
}

function connectionsPath(sourceRoot) {
  if (!sourceRoot || !path.isAbsolute(sourceRoot)) invalid("An absolute project source root is required.");
  return path.join(sourceRoot, CONNECTED_PROJECTS_FILE);
}

/**
 * The session can write its connection file: one that grew past 64 KiB after its size was taken is refused, read no
 * further than one byte past the limit, and a FIFO in its place is never waited on (24 Dec 2026, security pass: the
 * read went to the file's end).
 */
async function readConnectedProjects(sourceRoot) {
  connectionsPath(sourceRoot);
  try {
    const text = await readFileBeneath(sourceRoot, CONNECTED_PROJECTS_FILE, {
      links: "none",
      area: "the project source",
      encoding: "utf8",
      maxBytes: CONNECTED_PROJECTS_MAX_BYTES
    });
    const value = normalizeConnectedProjects(JSON.parse(text));
    return { ...value, exists: true, revision: createHash("sha256").update(text).digest("hex") };
  } catch (error) {
    if (error.code === "ENOENT") return { repositories: [], exists: false, revision: "" };
    if (error instanceof SyntaxError) invalid("Invalid JSON. Repair the file before saving settings.");
    if (error.code === "EFBIG" || error.code === "EISDIR") invalid("Expected an ordinary file no larger than 64 KiB.");
    if (error.code === "vibe64_path_link" || error.code === "ELOOP") invalid("The connection file must not be a symbolic link.");
    throw error;
  }
}

/**
 * The project service holds the session write lock and project source lock.
 */
async function saveConnectedProjects(sourceRoot, value, expectedRevision) {
  const normalized = normalizeConnectedProjects(value);
  const current = await readConnectedProjects(sourceRoot);
  if (typeof expectedRevision !== "string" || current.revision !== expectedRevision) {
    throw vibe64Error("Connected repositories changed. Refresh and review the current list before saving.", "vibe64_connections_changed");
  }
  // Refuse before replacing a readable file with content that this owner's reader would reject.
  const text = `${JSON.stringify(normalized, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > CONNECTED_PROJECTS_MAX_BYTES) {
    invalid("The connection list exceeds 64 KiB. Shorten its entries before saving.");
  }
  await writeSourceFileAtomic(sourceRoot, connectionsPath(sourceRoot), text, {
    directoryMode: vibe64SharedModes().inheritingDirectory,
    fileMode: vibe64SharedModes().file
  });
  return readConnectedProjects(sourceRoot);
}

/**
 * The owner/name of a normalized connected repository URL.
 */
function githubRepositoryFullName(repository) {
  return repository.slice(GITHUB_REPOSITORY_URL_PREFIX.length);
}

export {
  githubRepositoryFullName,
  normalizeConnectedProjects,
  readConnectedProjects,
  saveConnectedProjects
};
