// What the maven adapter reads from pom.xml files as text, without Maven: a project's own
// coordinates and modules, and the version a consumer's pom names for one dependency, with the
// exact edit that moves it. A property a module takes from a parent among the project's own poms is
// that parent's; a version Maven would compute otherwise (a published parent's, a profile's, an
// expression it cannot follow here) reads as null, never as a guess.
import path from "node:path";

const NESTED = ["profiles", "build", "reporting", "dependencyManagement", "dependencies", "modules", "properties", "repositories",
  "pluginRepositories", "distributionManagement", "parent"];
const MODULE_DEPTH = 3;

function withoutComments(xml) {
  return xml.replace(/<!--[\s\S]*?-->/gu, "");
}

/** Comments blanked in place, so a position in the result is the same position in `text`. */
function maskComments(text) {
  return text.replace(/<!--[\s\S]*?-->/gu, comment => comment.replace(/[^\n]/gu, " "));
}

function element(xml, name) {
  const match = new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`, "u").exec(xml);
  return match ? match[1] : null;
}

function block(xml, name) {
  return new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "u").exec(xml)?.[1] || "";
}

function properties(xml) {
  const values = {};
  for (const match of block(xml, "properties").matchAll(/<([A-Za-z0-9_.-]+)>\s*([^<]*?)\s*<\/\1>/gu)) values[match[1]] = match[2];
  return values;
}

/** A literal version, or one property of the same pom; anything else is null. */
function resolved(version, values) {
  if (!version) return null;
  const property = /^\$\{([A-Za-z0-9_.-]+)\}$/u.exec(version);
  if (!property) return version.includes("$") ? null : version;
  const value = values[property[1]];
  return value && !value.includes("$") ? value : null;
}

/** A pom's own groupId:artifactId and version (the parent's when it names none), and its modules. */
function pomCoordinates(text) {
  const xml = withoutComments(text);
  const parent = block(xml, "parent");
  const own = NESTED.reduce((rest, name) => rest.replace(new RegExp(`<${name}>[\\s\\S]*?</${name}>`, "gu"), ""), xml);
  const values = properties(xml);
  const groupId = element(own, "groupId") || element(parent, "groupId");
  return {
    groupId,
    artifactId: element(own, "artifactId"),
    version: resolved(element(own, "version") || element(parent, "version"), values),
    modules: [...block(xml, "modules").matchAll(/<module>\s*([^<]+?)\s*<\/module>/gu)].map(match => match[1])
  };
}

/**
 * The properties each of a project's poms (as projectPoms reads them) takes from its parents among them, the nearest
 * parent's first, each with the pom that sets it: Maven's inheritance, which follows `<parent>`, never `<modules>`. A
 * parent outside them (a published one) gives none.
 * @param {Array<{ file: string, text: string }>} poms
 * @returns {Map<string, Record<string, { value: string, file: string }>>} by pom file
 */
function inheritedProperties(poms) {
  const byCoordinates = new Map();
  for (const pom of poms) {
    const { groupId, artifactId } = pomCoordinates(pom.text);
    if (groupId && artifactId) byCoordinates.set(`${groupId}:${artifactId}`, pom);
  }
  const parentOf = (pom) => {
    const parent = block(withoutComments(pom.text), "parent");
    return byCoordinates.get(`${element(parent, "groupId")}:${element(parent, "artifactId")}`);
  };
  const inherited = new Map();
  for (const pom of poms) {
    const values = {};
    const seen = new Set([pom.file]);
    for (let parent = parentOf(pom); parent && !seen.has(parent.file); parent = parentOf(parent)) {
      seen.add(parent.file);
      for (const [name, value] of Object.entries(properties(withoutComments(parent.text)))) values[name] ??= { value, file: parent.file };
    }
    inherited.set(pom.file, values);
  }
  return inherited;
}

/** `text` with the one property `name` that reads `from` set to `to`, or null when no single element does. */
function propertyEdit(text, name, from, to) {
  const matches = [...maskComments(text).matchAll(/<([A-Za-z0-9_.-]+)>(\s*)([^<]*?)\s*<\/\1>/gu)]
    .filter(match => match[1] === name && match[3] === from);
  if (matches.length !== 1) return null;
  const at = matches[0].index + name.length + 2 + matches[0][2].length;
  return `${text.slice(0, at)}${to}${text.slice(at + from.length)}`;
}

/**
 * A project's pom.xml and its modules' (a few levels down), each with its path relative to the project, read by `read`
 * (relative path to text, or null when there is none): the folder a module names stays inside the project.
 * @param {(relative: string) => Promise<string | null>} read
 * @returns {Promise<Array<{ file: string, dir: string, text: string }>>}
 */
async function projectPoms(read, dir = "", depth = 0) {
  const file = path.join(dir, "pom.xml");
  const text = await read(file);
  if (text === null) return [];
  const poms = [{ file, dir, text }];
  if (depth >= MODULE_DEPTH) return poms;
  for (const module of pomCoordinates(text).modules) {
    if (module.split(/[\\/]/u).includes("..") || path.isAbsolute(module)) continue;
    poms.push(...await projectPoms(read, path.join(dir, module), depth + 1));
  }
  return poms;
}

/** The artifacts a connected checkout builds, its pom's and its modules', read by `read` as for projectPoms. */
async function connectedArtifacts(read) {
  const artifacts = [];
  for (const { text } of await projectPoms(read)) {
    const own = pomCoordinates(text);
    if (own.groupId && own.artifactId) artifacts.push({ package: `${own.groupId}:${own.artifactId}`, version: own.version });
  }
  return artifacts;
}

/**
 * The version a consumer's pom names for one dependency, and the edit to move it: `found` is
 * false when the pom does not name it; `version` is null when its version comes from elsewhere
 * (a published parent, a BOM, two different values). `inherited` holds the properties it takes
 * from its parents among the project's poms (inheritedProperties).
 * @param {string} text
 * @param {string} packageName
 * @param {Record<string, { value: string, file: string }>} [inherited]
 */
function dependencyVersion(text, packageName, inherited = {}) {
  const [groupId, artifactId] = packageName.split(":");
  // Comments blanked in place, so a position in `masked` is the same position in `text`.
  const masked = maskComments(text);
  const own = properties(masked);
  const values = { ...Object.fromEntries(Object.entries(inherited).map(([name, { value }]) => [name, value])), ...own };
  const named = [...masked.matchAll(/<dependency>[\s\S]*?<\/dependency>/gu)]
    .filter(match => element(match[0], "groupId") === groupId && element(match[0], "artifactId") === artifactId)
    .map(match => ({
      start: match.index,
      end: match.index + match[0].length,
      written: element(match[0], "version")
    }));
  const versioned = named.filter(entry => entry.written);
  const versions = [...new Set(versioned.map(entry => resolved(entry.written, values)))];
  const version = versions.length === 1 ? versions[0] : null;
  const property = versioned.length === 1 ? /^\$\{([A-Za-z0-9_.-]+)\}$/u.exec(versioned[0].written)?.[1] || "" : "";
  return {
    found: named.length > 0,
    // Whether the pom writes a version for it itself (a module whose version comes from its parent writes none).
    written: versioned.length > 0,
    version,
    // The one property its version reads (`${library.version}`), if any, and the parent pom that sets it when this pom
    // does not: the edit that moves it belongs there (propertyEdit).
    property,
    inheritedFrom: property && !Object.hasOwn(own, property) ? inherited[property]?.file || "" : "",
    /** The pom with that version moved to `to`, or null when no single exact edit of this pom does it. */
    edit(to) {
      if (!version || versioned.length !== 1) return null;
      const [{ start, end }] = versioned;
      if (property) return propertyEdit(text, property, version, to);
      const inner = /<version>(\s*)([^<]*?)\s*<\/version>/u.exec(masked.slice(start, end));
      const at = start + inner.index + "<version>".length + inner[1].length;
      return `${text.slice(0, at)}${to}${text.slice(at + inner[2].length)}`;
    }
  };
}

export { connectedArtifacts, dependencyVersion, inheritedProperties, pomCoordinates, projectPoms, propertyEdit };
