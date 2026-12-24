import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Vibe64 runs on a person's own computer. A host that provisions its own
// machines passes its values at startup; no public file names its folders.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HOST_PROFILE_FILE = "packages/vibe64-execution/src/server/hostProfile.js";
// A named folder inside a system location.
const SYSTEM_LOCATION = /(?<![\w.~$/-])\/(?:var\/lib|var\/cache|opt|etc|usr\/lib|run)\/[\w.-]+/gu;
// Locations other software owns, which local code and its tests may name.
const OTHER_SOFTWARE_LOCATIONS = new Set([
  "/etc/passwd", "/etc/nsswitch.conf", "/etc/codex", "/opt/homebrew", "/run/user", "/run/app",
  // Git's system config, and the passwd file of libnss-extrausers, the NSS module some machines keep accounts in.
  "/etc/gitconfig", "/var/lib/extrausers",
  // GitHub's runner tool cache, where CI's Node lives.
  "/opt/hostedtoolcache",
  // The OS's release file and apt's own configuration, which CI's apt sources step reads and adds the Ubuntu archive to.
  "/etc/os-release", "/etc/apt",
  // Database and Ruby packages' own install and data folders.
  "/usr/lib/postgresql", "/var/lib/postgres", "/var/lib/pgsql", "/var/lib/mysql", "/opt/mariadb", "/var/lib/gems",
  // The example application's own tool folder, which its machine setup script installs into on the machines a
  // Production build makes (docs/colleague-usage/deployment-machine-setup.md and deployMachineSetup's fixture).
  "/opt/shop-tools"
]);
// Known blocker: the privileged helper (every module of its folder), its test
// files and its real-host proofs still describe the host they run on.
// They leave this repository together in the helper extraction; until then they
// are the only exceptions.
const HELPER_FOLDER = "packages/vibe64-execution/src/host";
const ALLOWED_FILES = new Set([
  ...readdirSync(path.join(REPO_ROOT, HELPER_FOLDER)).map((name) => `${HELPER_FOLDER}/${name}`),
  "tests/server/executionBoundarySecurity.unit.test.js",
  "tests/server/vibe64ExecutionHostSettings.unit.test.js",
  "tests/server/vibe64ExecutionStagingAccess.unit.test.js",
  "tests/server/vibe64ManagedWorkflow.unit.test.js",
  // That test's real-host proof, which makes the helper's host inside its disposable VM, and
  // sessionEscapesHost.unit.test.js's, which does the same.
  "tooling/proof/systemd-workflow/run.sh",
  "tooling/proof/session-escapes/run.sh"
]);

// Every test and the import walk below read the same tree, so each read of it is made once for the run.
let trackedFilesCache;
const textCache = new Map();
const referencesCache = new Map();
const exportsCache = new Map();
const memoized = (cache, file, compute) => {
  if (!cache.has(file)) cache.set(file, compute());
  return cache.get(file);
};

function trackedFiles() {
  trackedFilesCache ??= listTrackedFiles();
  return trackedFilesCache;
}

function listTrackedFiles() {
  return execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8" })
    .split("\0")
    // Genesis cities are generated from the sources scanned here.
    .filter((file) => file && !file.startsWith(".genesis/") && file !== "package-lock.json")
    .filter((file) => existsSync(path.join(REPO_ROOT, file)) && lstatSync(path.join(REPO_ROOT, file)).isFile());
}

function readText(file) {
  return memoized(textCache, file, () => {
    const content = readFileSync(path.join(REPO_ROOT, file));
    return content.includes(0) ? "" : content.toString("utf8");
  });
}

/** The folders of its own in system locations that a line names. */
const ownSystemLocations = (line) => [...line.matchAll(SYSTEM_LOCATION)].map(([location]) => location)
  .filter((location) => !OTHER_SOFTWARE_LOCATIONS.has(location));

test("public sources name no folders of their own in system locations", () => {
  const findings = [];
  for (const file of trackedFiles()) {
    if (ALLOWED_FILES.has(file)) continue;
    readText(file).split("\n").forEach((line, index) => {
      ownSystemLocations(line).forEach(() => findings.push(`${file}:${index + 1}: ${line.trim().slice(0, 160)}`));
    });
  }
  assert.deepEqual(findings, []);
});

// A host overrides local behaviour by composition, so public code never reads
// a host's own workspace variables to change what it does.
test("public sources read no private workspace variable", () => {
  const findings = [];
  for (const file of trackedFiles()) {
    if (file === "tests/server/hostNeutrality.unit.test.js") continue;
    readText(file).split("\n").forEach((line, index) => {
      if (/\bVIBE64_INSTANCE\b/u.test(line)) findings.push(`${file}:${index + 1}: ${line.trim().slice(0, 160)}`);
    });
  }
  assert.deepEqual(findings, []);
});

// Public Vibe64 is the editor every host runs, so its files speak of a machine, a workspace and a host, never of one
// hosting platform's machines, customers, repositories, accounts or pages. Each term is written here so it never matches
// itself, beside the neutral word that replaces it. The names private to a host (its people's projects, its accounts,
// its test machines, its other apps) are its own checks' to refuse: written here, even spelt so they never match
// themselves, they would be published with this file.
const PLATFORM_TERMS = [
  { term: /\bV[P]S\b/u, neutral: "machine (\"a machine restart\")" },
  { term: /\b[Tt]enants?\b/u, neutral: "workspace, or the person or team it is for" },
  { term: /\b[Ff]leet\b/u, neutral: "the machines" },
  { term: /\bO[n]line\b/u, neutral: "a host" },
  // A hosting platform's own repositories; npm's --prefer-online, systemd's network-online.target and its
  // systemd-networkd-wait-online.service are not.
  { term: /(?<!prefer|network|wait)-o[n]line\b/u, neutral: "a host's own repository" },
  { term: /\bv64d[_]/u, neutral: "the workspace's own account (DAEMON_USERNAME_PREFIX, in the helper alone)" },
  { term: /\bKeys (?:&|and) a[c]counts\b|\bkeys-(?:and)-accounts\b|\/api\/vibe64\/k[e]ys\b/u, neutral: "the host's own pages" },
  // A hosting platform's own release workflow and its canary; a fixture named "canary" is not.
  { term: /\b[Pp]latfor[m] releases?\b|\b[Cc]anar[y]'s\b/u, neutral: "a host's release (\"a host's release check\")" }
];
// Integrations keep their provider's own word for a customer (Microsoft directory IDs, Workday and Xero, multi-customer
// apps), as does the voice access token API; Genesis's Agent Skills, synced verbatim into .agents/skills, keep its
// generic guidance on another customer's ids.
const PROVIDER_VOCABULARY = {
  term: PLATFORM_TERMS[1].term,
  files: /^(?:genesis\/program\/source\/edit-and-review\.md$|packages\/vibe64-source-editor\/docs\/|tests\/e2e\/integrations\.spec\.ts$|tests\/server\/vibe64Voice\.unit\.test\.js$|\.agents\/skills\/genesis-)/u
};

/** The hosting platform's words a line uses. */
const platformTerms = (line) => PLATFORM_TERMS.filter(({ term, unless }) => term.test(line) && !unless?.test(line));
// The next line as it continues this one's text: without its indent and the comment marker it repeats.
const CONTINUATION_MARKER = /^\s*(?:#+|\/\/+|\*(?!\/)|<!--|--)?\s*/u;
/**
 * The hosting platform's words each line uses, a phrase a line wrap splits counted on the line it starts on: the
 * words this line and the next use together that neither uses alone.
 */
const platformTermsOfLines = (lines) => lines.map((line, index) => {
  const own = platformTerms(line);
  if (index + 1 >= lines.length) return own;
  const next = lines[index + 1];
  const nextOwn = platformTerms(next);
  const joined = `${line.trimEnd()} ${next.replace(CONTINUATION_MARKER, "")}`;
  const wrapped = platformTerms(joined).filter((found) => !own.includes(found) && !nextOwn.includes(found));
  return [...own, ...wrapped];
});
// The files excepted one by one name system locations, and the helper's own account prefix where they make or name its
// accounts; every other platform word stays refused in them. The helper's folder is excepted whole until it leaves.
const HELPER_ACCOUNT_TERM = PLATFORM_TERMS.find(({ neutral }) => neutral.includes("DAEMON_USERNAME_PREFIX")).term;

test("public sources use no hosting platform's words, only the neutral ones", () => {
  const findings = [];
  for (const file of trackedFiles()) {
    if (ALLOWED_FILES.has(file) && file.startsWith(`${HELPER_FOLDER}/`)) continue;
    const lines = readText(file).split("\n");
    platformTermsOfLines(lines).forEach((terms, index) => {
      const line = lines[index];
      for (const { term, neutral } of terms) {
        if (term === HELPER_ACCOUNT_TERM && ALLOWED_FILES.has(file)) continue;
        if (term === PROVIDER_VOCABULARY.term && PROVIDER_VOCABULARY.files.test(file)) continue;
        findings.push(`${file}:${index + 1}: say ${neutral}: ${line.trim().slice(0, 160)}`);
      }
    });
  }
  assert.deepEqual(findings, []);
});

test("a hosting platform's phrase is found when a line wrap splits it, in prose and in comments", () => {
  const word = "platfor" + "m";
  const wrapped = [
    [`A run on main always finishes: the ${word}`, "# release's CI gate reads it."],
    [`  // the ${word}`, "  // release reads it"],
    [`   * the ${word}`, "   * release reads it"],
    [`The ${word}`, "release reads it."],
    ["Open Keys and", "a" + "ccounts."]
  ];
  for (const lines of wrapped) assert.equal(platformTermsOfLines(lines)[0].length, 1, lines.join(" / "));
  // Words on separate lines that make no phrase together are no finding.
  assert.deepEqual(platformTermsOfLines([`the ${word}`, "# reads its release"]), [[], []]);
});

// An exception no file needs any more goes with what it let through, so that cannot come back unnoticed: each file
// named one by one still names a folder or the helper's account prefix the exception lets through. The helper's folder
// is excepted whole until it leaves.
test("the allowed exceptions still exist and are each still needed", () => {
  for (const file of ALLOWED_FILES) assert.ok(existsSync(path.join(REPO_ROOT, file)), file);
  const lines = (file) => readText(file).split("\n");
  const unneeded = [...ALLOWED_FILES]
    .filter((file) => !file.startsWith(`${HELPER_FOLDER}/`))
    .filter((file) => !lines(file).some((line) => ownSystemLocations(line).length
      || platformTerms(line).some(({ term }) => term === HELPER_ACCOUNT_TERM)));
  assert.deepEqual(unneeded, []);
});

// Static import graph that follows the named bindings a module takes from a
// package entry, approximating the code it can call rather than every module
// the package entry happens to load.
const packageEntries = new Map();
for (const file of trackedFiles().filter((entry) => /^packages\/[^/]+\/package\.json$/u.test(entry))) {
  const manifest = JSON.parse(readText(file));
  if (manifest.name?.startsWith("@local/")) packageEntries.set(manifest.name, { root: path.dirname(file), exports: manifest.exports || {} });
}

function exportTarget(target) {
  if (typeof target === "string") return target;
  return target?.import || target?.default || target?.node || "";
}

function resolveSpecifier(fromFile, specifier) {
  if (specifier.startsWith(".")) {
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
    return existsSync(path.join(REPO_ROOT, resolved)) ? resolved : "";
  }
  const match = /^(@local\/[^/]+)(\/.*)?$/u.exec(specifier);
  const entry = match && packageEntries.get(match[1]);
  const target = entry && exportTarget(entry.exports[`.${match[2] || ""}`]);
  return target ? path.posix.normalize(path.posix.join(entry.root, target)) : "";
}

const IMPORT_PATTERN = /(?:^|[;\s])(import|export)\s*(type\s+)?([\w$*{}\s,]*?)\s*from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|^\s*import\s+["']([^"']+)["']/gmu;

function bindingNames(clause, kind) {
  const braces = /\{([^}]*)\}/u.exec(clause);
  if (!braces) return clause.includes("*") || kind === "export" ? "*" : ["default"];
  const bindings = braces[1].split(",").map((part) => part.trim()).filter(Boolean).map((part) => {
    const [imported, exported] = part.split(/\s+as\s+/u);
    return { imported, exported: exported || imported };
  });
  return kind === "export" ? bindings : bindings.map((binding) => binding.imported);
}

function moduleReferences(file) {
  return memoized(referencesCache, file, () => {
    const references = [];
    for (const match of readText(file).matchAll(IMPORT_PATTERN)) {
      const target = resolveSpecifier(file, match[4] || match[5] || match[6]);
      const names = match[4] ? bindingNames(match[3], match[1]) : "*";
      references.push({ kind: match[4] ? match[1] : "import", names, target });
    }
    return references;
  });
}

function declaredExports(file) {
  return memoized(exportsCache, file, () => {
    const names = new Set();
    for (const match of readText(file).matchAll(/export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([\w$]+)/gu)) names.add(match[1]);
    for (const match of readText(file).matchAll(/export\s*\{([^}]*)\}(?!\s*from)/gu)) {
      for (const part of match[1].split(",")) names.add(part.trim().split(/\s+as\s+/u).pop());
    }
    return names;
  });
}

// A module requested for some names reaches everything it imports, and only
// the re-exports that provide those names.
function reachableModules(entry) {
  const files = new Set();
  const seen = new Set();
  const queue = [[entry, "*"]];
  while (queue.length) {
    const [file, names] = queue.shift();
    const key = `${file}|${names === "*" ? "*" : [...names].sort().join(",")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    files.add(file);
    const local = names === "*" ? null : declaredExports(file);
    for (const reference of moduleReferences(file)) {
      if (!reference.target) continue;
      if (reference.kind === "import") {
        queue.push([reference.target, reference.names]);
      } else if (reference.names === "*") {
        const wanted = names === "*" ? "*" : names.filter((name) => !local.has(name));
        if (wanted.length) queue.push([reference.target, wanted]);
      } else {
        const wanted = reference.names
          .filter((binding) => names === "*" || names.includes(binding.exported))
          .map((binding) => binding.imported);
        if (wanted.length) queue.push([reference.target, wanted]);
      }
    }
  }
  return files;
}

// True when the offset sits inside a template literal or a one-line string,
// such as a generated wrapper script or a `node -e` program.
function insideLiteral(text, offset) {
  const before = text.slice(0, offset);
  const backticks = before.match(/(?<!\\)`/gu)?.length || 0;
  if (backticks % 2) return true;
  const line = before.slice(before.lastIndexOf("\n") + 1);
  return ["\"", "'"].some((quote) => (line.split(quote).length - 1) % 2 === 1);
}

function readsOwnArguments(text) {
  return [...text.matchAll(/process\.argv\[1\]|process\.argv\.slice\(2\)/gu)]
    .some((match) => !insideLiteral(text, match.index));
}

function childEntryPoints() {
  const sources = trackedFiles().filter((file) => file.startsWith("packages/"));
  const entries = new Set(sources.filter((file) => /^packages\/[^/]+\/bin\//u.test(file)));
  for (const file of sources.filter((entry) => /\.m?js$/u.test(entry))) {
    const text = readText(file);
    if (readsOwnArguments(text)) entries.add(file);
    for (const match of text.matchAll(/new URL\(\s*["'](\.\.?\/[^"']+\.m?js)["']\s*,\s*import\.meta\.url\s*\)/gu)) {
      const target = resolveSpecifier(file, match[1]);
      if (target) entries.add(target);
    }
  }
  return [...entries].sort();
}

test("processes started from a file never read the in-process host profile", () => {
  // A child process starts without the profile its parent was configured
  // with, so it would silently fall back to a person's own computer.
  assert.ok(existsSync(path.join(REPO_ROOT, HOST_PROFILE_FILE)), HOST_PROFILE_FILE);
  const entries = childEntryPoints();
  assert.ok(entries.includes("packages/vibe64-execution/src/server/engines/stdioBridge.js"));
  assert.ok(entries.includes("packages/vibe64-runtime/src/server/codexAppServerProcess.js"));
  assert.ok(entries.includes("packages/vibe64-terminals/src/server/sessionWorkOperationCommand.js"));
  assert.ok(!entries.includes("packages/vibe64-terminals/src/server/launchTargetTerminal.js"));
  // An entry that reads the profile must receive it from its parent first.
  const offenders = entries
    .filter((entry) => reachableModules(entry).has(HOST_PROFILE_FILE))
    .filter((entry) => !/configureVibe64Host\(/u.test(readText(entry)))
    .filter((entry) => !ALLOWED_FILES.has(entry));
  assert.deepEqual(offenders, []);
});

