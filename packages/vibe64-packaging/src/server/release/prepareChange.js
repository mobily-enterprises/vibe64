// Preparing a release is an ordinary source change: the package's version and a
// CHANGELOG.md entry, which the person reviews and Saves like any other change.
// Releasing later only tags that saved commit. `Version from: external` packages
// (Changesets, release-please and the like) are only ever read, never written.
import path from "node:path";

import { publishError } from "../errors.js";
import { readProjectFile } from "../paths.js";
import { comparePep440, compareSemver, isSemver, pep440FromSemver } from "./version.js";

const CHANGELOG = "CHANGELOG.md";
const DATE = /^\d{4}-\d{2}-\d{2}$/u;

function packageRoot(projectRoot, entry) {
  if (typeof projectRoot !== "string" || !path.isAbsolute(projectRoot)) {
    throw publishError("VIBE64_PUBLISH_PREPARE_ROOT_INVALID", "The project root must be an absolute path.");
  }
  return path.join(projectRoot, entry?.workdir || ".");
}

function relativeTo(projectRoot, file) {
  return path.relative(projectRoot, file).split(path.sep).join("/");
}

// A session's source and a saved commit hold what the person put there, links
// among them: each file is read from inside the project only (readProjectFile).
async function readOptional(projectRoot, file) {
  try {
    return await readProjectFile(projectRoot, file, { encoding: "utf8" });
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw publishError("VIBE64_PUBLISH_PREPARE_JSON_INVALID", `${label} is not valid JSON.`);
  }
}

/**
 * The `[project]` table's static `version = "..."` line.
 */
function pyprojectVersionLine(text) {
  const lines = text.split("\n");
  let inProject = false;
  for (let index = 0; index < lines.length; index += 1) {
    // A file saved with Windows line endings: each line is read without its carriage return, which stays where it is.
    const ending = lines[index].endsWith("\r") ? "\r" : "";
    const line = ending ? lines[index].slice(0, -1) : lines[index];
    const table = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/u.exec(line);
    if (table) {
      inProject = table[1].trim() === "project";
      continue;
    }
    if (!inProject) continue;
    const match = /^(\s*version\s*=\s*)(["'])([^"']+)\2(.*)$/u.exec(line);
    if (match) return { index, prefix: match[1], quote: match[2], version: match[3], rest: `${match[4]}${ending}`, lines };
    if (/^\s*dynamic\s*=.*["']version["']/u.test(line)) {
      throw publishError(
        "VIBE64_PUBLISH_PREPARE_VERSION_DYNAMIC",
        "pyproject.toml computes its version dynamically; declare `Version from: external` for this package."
      );
    }
  }
  throw publishError("VIBE64_PUBLISH_PREPARE_PYPROJECT_VERSION_ABSENT", "pyproject.toml has no static version in its [project] table.");
}

const SOURCES = Object.freeze({
  "package.json": Object.freeze({
    file: "package.json",
    read(text) {
      const manifest = parseJson(text, "package.json");
      if (typeof manifest.version !== "string") {
        throw publishError("VIBE64_PUBLISH_PREPARE_PACKAGE_VERSION_ABSENT", "package.json has no version.");
      }
      return manifest.version;
    },
    spell: (version) => version,
    // Semantic Versioning's order, npm's; null for a current version that is none.
    compare: (next, current) => (isSemver(current) ? compareSemver(next, current) : null),
    write(text, from, to) {
      const pattern = new RegExp(`("version"\\s*:\\s*")${from.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(")`, "u");
      const next = text.replace(pattern, `$1${to}$2`);
      const before = parseJson(text, "package.json");
      const after = parseJson(next, "package.json");
      if (after.version !== to || JSON.stringify({ ...after, version: from }) !== JSON.stringify(before)) {
        throw publishError(
          "VIBE64_PUBLISH_PREPARE_PACKAGE_VERSION_UNCHANGEABLE",
          "package.json's version could not be changed on its own."
        );
      }
      return next;
    }
  }),
  "pyproject.toml": Object.freeze({
    file: "pyproject.toml",
    read: (text) => pyprojectVersionLine(text).version,
    spell: pep440FromSemver,
    // PEP 440's order, PyPI's, of the spellings: it differs from Semantic Versioning's for dev and post releases.
    compare: comparePep440,
    write(text, from, to) {
      const found = pyprojectVersionLine(text);
      if (found.version !== from) {
        throw publishError("VIBE64_PUBLISH_PREPARE_PYPROJECT_CHANGED", "pyproject.toml changed while the release was prepared.");
      }
      found.lines[found.index] = `${found.prefix}${found.quote}${to}${found.quote}${found.rest}`;
      return found.lines.join("\n");
    }
  })
});

function versionSource(entry) {
  const source = entry?.versionFrom;
  if (source === "external") return null;
  if (!SOURCES[source]) {
    throw publishError("VIBE64_PUBLISH_PREPARE_VERSION_SOURCE_UNKNOWN", `Package ${entry?.id} has no version source Vibe64 can read.`);
  }
  return SOURCES[source];
}

/**
 * The version a package declares in its source right now, as written there
 * (PEP 440 for pyproject.toml). External packages are read from the packer's
 * own manifest.
 */
async function readSourceVersion({ projectRoot, entry }) {
  const root = packageRoot(projectRoot, entry);
  const source = versionSource(entry) || SOURCES[entry.packer === "python-dist" ? "pyproject.toml" : "package.json"];
  const text = await readOptional(projectRoot, path.join(root, source.file));
  if (text === null) {
    throw publishError(
      "VIBE64_PUBLISH_PREPARE_VERSION_FILE_ABSENT",
      `Package ${entry.id} has no ${source.file} in ${entry.workdir || "."}.`
    );
  }
  return source.read(text);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function changelogHeading(version, date) {
  return `## ${version} - ${date}`;
}

/** Refuses a CHANGELOG.md (null when there is none) that already has an entry for this version. */
function assertNoChangelogEntry(text, version) {
  if (text !== null && new RegExp(`^##\\s+\\[?${escapeRegExp(version)}\\]?(?:\\s|$)`, "mu").test(text)) {
    throw publishError("VIBE64_PUBLISH_PREPARE_CHANGELOG_ENTRY_EXISTS", `CHANGELOG.md already has an entry for ${version}.`);
  }
}

/**
 * Inserts the new entry above the newest released entry (below an "Unreleased"
 * section and the title), or creates the file.
 */
function nextChangelog(text, { version, date, notes }) {
  const entry = `${changelogHeading(version, date)}\n\n${notes}\n`;
  if (text === null || !text.trim()) return `# Changelog\n\n${entry}`;
  assertNoChangelogEntry(text, version);
  const lines = text.split("\n");
  const firstRelease = lines.findIndex((line) => /^##\s+\[?\d/u.test(line));
  if (firstRelease === -1) return `${text.replace(/\n*$/u, "")}\n\n${entry}`;
  return [...lines.slice(0, firstRelease), ...entry.split("\n"), ...lines.slice(firstRelease)].join("\n");
}

function lockfileWithVersion(text, version) {
  const lock = parseJson(text, "package-lock.json");
  lock.version = version;
  if (lock.packages?.[""]) lock.packages[""].version = version;
  const indent = /^\{\n(\s+)"/u.exec(text)?.[1] || "  ";
  return `${JSON.stringify(lock, null, indent)}\n`;
}

function cleanNotes(notes) {
  if (typeof notes !== "string" || !notes.trim()) {
    throw publishError("VIBE64_PUBLISH_PREPARE_NOTES_REQUIRED", "Release notes are needed for the changelog.");
  }
  if (/^#{1,2}\s/mu.test(notes)) {
    throw publishError("VIBE64_PUBLISH_PREPARE_NOTES_HEADINGS", "Release notes use ### headings or lists, not # or ## headings.");
  }
  return notes.replace(/\r\n?/gu, "\n").trim();
}

/**
 * What every release change refuses before it computes any file: an external
 * package, a missing version file, and a version that is not newer than the
 * package's current one. Returns what the change is built from.
 */
async function releaseChangeBase({ projectRoot, entry, version }) {
  if (!entry?.id) throw publishError("VIBE64_PUBLISH_PREPARE_PACKAGE_REQUIRED", "A release change needs the Packaging package.");
  if (!isSemver(version)) {
    throw publishError("VIBE64_PUBLISH_PREPARE_VERSION_INVALID", `Version ${version} is not a semantic version such as 1.5.0.`);
  }
  const source = versionSource(entry);
  if (!source) {
    throw publishError(
      "VIBE64_PUBLISH_VERSION_EXTERNAL",
      `Package ${entry.id} takes its version from its own release tool; Vibe64 only reads it.`
    );
  }
  const root = packageRoot(projectRoot, entry);
  const manifestPath = path.join(root, source.file);
  const manifest = await readOptional(projectRoot, manifestPath);
  if (manifest === null) {
    throw publishError(
      "VIBE64_PUBLISH_PREPARE_VERSION_FILE_ABSENT",
      `Package ${entry.id} has no ${source.file} in ${entry.workdir || "."}.`
    );
  }
  const current = source.read(manifest);
  const spelled = source.spell(version);
  const order = source.compare(spelled, current);
  if (order !== null && order <= 0) {
    throw publishError("VIBE64_PUBLISH_PREPARE_VERSION_NOT_NEWER", `Version ${version} must be newer than the current ${current}.`);
  }
  if (order === null && current === spelled) {
    throw publishError("VIBE64_PUBLISH_PREPARE_VERSION_CURRENT", `Version ${spelled} is already the current version.`);
  }
  return { source, root, manifestPath, manifest, current, spelled };
}

/**
 * Checks several packages' changes before any is written, so a refused one
 * leaves the source as it was: each package's own refusals, the notes, two
 * packages giving one CHANGELOG.md the same version's entry, and two packages
 * reading one version file (an npm package and a phone app over one
 * package.json), which hold one version: the second, written after the first,
 * would be refused or would overwrite it.
 * @param {{ projectRoot: string, packages: { entry: object, version: string }[], notes: string }} input
 */
async function checkReleaseChanges({ projectRoot, packages, notes }) {
  cleanNotes(notes);
  const entries = new Map(); // CHANGELOG.md path -> versions it gets
  const versionFiles = new Map(); // version file path -> the package that writes it
  for (const { entry, version } of packages) {
    const { root, manifestPath } = await releaseChangeBase({ projectRoot, entry, version });
    const changelogPath = path.join(root, CHANGELOG);
    assertNoChangelogEntry(await readOptional(projectRoot, changelogPath), version);
    const versions = entries.get(changelogPath) || new Set();
    if (versions.has(version)) {
      throw publishError(
        "VIBE64_PUBLISH_PREPARE_CHANGELOG_ENTRY_EXISTS",
        `${relativeTo(projectRoot, changelogPath)} would get two entries for ${version}.`
      );
    }
    versions.add(version);
    entries.set(changelogPath, versions);
    const sharing = versionFiles.get(manifestPath);
    if (sharing) {
      throw publishError(
        "VIBE64_PUBLISH_PREPARE_VERSION_FILE_SHARED",
        `${sharing} and ${entry.id} share ${relativeTo(projectRoot, manifestPath)}, so they have one version: choose a version for one of them.`
      );
    }
    versionFiles.set(manifestPath, entry.id);
  }
}

/**
 * Computes the exact change without writing it: each file's current and next text.
 */
async function prepareReleaseChange({ projectRoot, entry, version, notes, date = new Date().toISOString().slice(0, 10) } = {}) {
  if (!DATE.test(date)) throw publishError("VIBE64_PUBLISH_PREPARE_DATE_INVALID", "The release date must be YYYY-MM-DD.");
  const { source, root, manifestPath, manifest, current, spelled } = await releaseChangeBase({ projectRoot, entry, version });
  const files = [{ path: relativeTo(projectRoot, manifestPath), before: manifest, after: source.write(manifest, current, spelled) }];
  if (entry.versionFrom === "package.json") {
    const lockPath = path.join(root, "package-lock.json");
    const lock = await readOptional(projectRoot, lockPath);
    if (lock !== null) files.push({ path: relativeTo(projectRoot, lockPath), before: lock, after: lockfileWithVersion(lock, spelled) });
  }
  const changelogPath = path.join(root, CHANGELOG);
  const changelog = await readOptional(projectRoot, changelogPath);
  files.push({
    path: relativeTo(projectRoot, changelogPath),
    before: changelog,
    after: nextChangelog(changelog, { version, date, notes: cleanNotes(notes) })
  });
  return { package: entry.id, previousVersion: current, version, sourceVersion: spelled, date, files };
}

const __testables = Object.freeze({ nextChangelog });

export { checkReleaseChanges, prepareReleaseChange, readSourceVersion, __testables };
