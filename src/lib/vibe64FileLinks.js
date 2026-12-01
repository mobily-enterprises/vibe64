import { projectAppPath } from "@/lib/vibe64ProjectScope.js";

// A Files address names one file or folder in one area, so a link anywhere
// (a chat, a message, another page) opens it: the session's areas in Files
// (`…/dashboard/files?area=drop-zone&path=report.csv`), the project's in
// Project files (`…/dashboard/project-files?area=backups&path=…`). Files opens
// it once and then drops these fields from the address.

const SESSION_FILE_AREAS = Object.freeze(["repo", "drop-zone", "session"]);
const PROJECT_FILE_AREAS = Object.freeze(["project-drop-zone", "backups"]);
const FILE_AREA_TYPES = Object.freeze(["directory", "file", "missing"]);
const OPEN_FIELDS = Object.freeze(["area", "path", "type", "line", "column"]);

function queryText(value) {
  return typeof value === "string" ? value : "";
}

function positiveNumber(value) {
  const number = Number(queryText(value));
  return Number.isInteger(number) && number > 0 ? number : 0;
}

/**
 * The address that opens one file or folder in Files.
 * @param {object} location
 * @param {string} location.projectSlug
 * @param {string} [location.sessionId] the session on screen, kept in the address
 * @param {string} location.area
 * @param {string} [location.path] "" for the area itself
 * @param {string} [location.type] "directory", "file" or "missing", when known
 * @param {number} [location.line]
 * @param {number} [location.column]
 */
function fileAreaLocation({ projectSlug, sessionId = "", area, path = "", type = "", line = 0, column = 0 }) {
  const project = PROJECT_FILE_AREAS.includes(area);
  return {
    path: projectAppPath(projectSlug, project ? "/dashboard/project-files" : "/dashboard/files"),
    query: {
      ...(sessionId ? { session: sessionId } : {}),
      area,
      path,
      ...(FILE_AREA_TYPES.includes(type) ? { type } : {}),
      ...(line > 0 ? { line: String(line) } : {}),
      ...(column > 0 ? { column: String(column) } : {})
    }
  };
}

/**
 * The file or folder an address asks Files to open, among `areas`, or null.
 * @param {Record<string, unknown>} query the route's query
 * @param {readonly string[]} areas the areas this page shows
 * @returns {{ area: string, path: string, type: string, line: number, column: number } | null}
 */
function fileAreaOpenRequest(query = {}, areas = SESSION_FILE_AREAS) {
  const area = queryText(query.area);
  if (!areas.includes(area)) return null;
  const type = queryText(query.type);
  return {
    area,
    path: queryText(query.path).split("/").filter((part) => part && part !== ".").join("/"),
    type: FILE_AREA_TYPES.includes(type) ? type : "",
    line: positiveNumber(query.line),
    column: positiveNumber(query.column)
  };
}

/**
 * The address's query without the fields that ask Files to open something.
 * @param {Record<string, unknown>} query
 */
function withoutFileAreaOpen(query = {}) {
  return Object.fromEntries(Object.entries(query).filter(([key]) => !OPEN_FIELDS.includes(key)));
}

/**
 * The path the coding agent uses for a folder of an area, from the area's
 * own path and the folder within it.
 * @param {string} location the area's path, as the server gives it
 * @param {string} folder the open folder, relative to the area
 */
function fileAreaAiPath(location = "", folder = "") {
  const base = String(location || "").replace(/\/+$/u, "");
  const below = String(folder || "").split("/").filter(Boolean).join("/");
  return base && below ? `${base}/${below}` : base;
}

export {
  PROJECT_FILE_AREAS,
  SESSION_FILE_AREAS,
  fileAreaAiPath,
  fileAreaLocation,
  fileAreaOpenRequest,
  withoutFileAreaOpen
};
