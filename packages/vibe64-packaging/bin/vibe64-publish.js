#!/usr/bin/env node
// Rebuilds and publishes a project's declared packages outside the editor, from
// the same Packaging section and building blocks Vibe64 uses, so the same saved
// commit gives the same files here as in Vibe64.
import { execFileSync } from "node:child_process";
import { access, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline/promises";
import { configureVibe64Host } from "@local/vibe64-execution/server/hostProfile";

// The person runs this on their own computer, never as a child of a host that
// provisions its machines, so it uses the own-computer host profile.
configureVibe64Host(null);

const USAGE = `Usage: vibe64-publish <command> [options]

Commands:
  plan               Print the exact publish plan and its hash.
  build <package>    Build one package from the saved commit, without credentials,
                     and print its files and checksums.
  publish            Build every planned package once, then check (--dry-run) or
                     upload each target and read it back. A real publish asks you
                     to type the plan id in this terminal; nothing else confirms it.
                     It creates no tag: tag the saved commit with each release tag
                     of the plan (such as v1.5.0) and push it first; publish
                     refuses a plan whose tags are missing or on another commit.
  keygen <package>   Create the app's sideload distribution key (for
                     "install on my phone") in --out, readable only by you.
                     Keep a copy: phones accept updates only with this key.

Options:
  --project <path>              Project root (default: the current directory).
  --commit <revision>           Saved commit to release (default: HEAD).
  --target <id>=<destination>:<package>[:<channel>]
  --version <package>=<x.y.z>   Release version of a package.
  --build-number <package>=<n>  Android build number (versionCode) of an app
                                package; always higher than the last one.
  --setting <target>.<name>=<value>
                                Target setting, such as sdk.registry=https://...
  --credential <id>=<file>      Read credential <id> (such as npm-userconfig,
                                pypi-token, github-token) from a private file.
  --result-store <path>         Where built files are kept
                                (default: ~/.cache/vibe64/publish-results).
  --cache <path>                Build caches such as Gradle's
                                (default: ~/.cache/vibe64/publish-cache).
  --java-home <path>            JDK 21 for app builds (default: JAVA_HOME).
  --android-home <path>         Android SDK for app builds (default: ANDROID_HOME).
  --out <path>                  Folder for keygen's key files.
  --dry-run                     Check every target without publishing.
  --json                        Print machine-readable JSON.
  -h, --help                    Show this help.
`;

function fail(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exitCode = code;
}

// The lines of a failed tool's output a person reads under the message; the whole output stays in --json.
const OUTPUT_LINES = 20;

// A refusal's message, then the tail of what the failing tool said (publishError keeps it in `details.output`), or
// with --json one object that keeps the code and the details too.
function failureText(error, json) {
  const message = error?.message || String(error);
  if (json) return JSON.stringify({ error: { code: error?.code ?? null, message, details: error?.details ?? null } });
  const output = typeof error?.details?.output === "string" ? error.details.output.trim() : "";
  if (!output) return message;
  const lines = output.split("\n");
  return [message, ...(lines.length > OUTPUT_LINES ? ["..."] : []), ...lines.slice(-OUTPUT_LINES)].join("\n");
}

function parseArguments(argv, env) {
  const options = {
    project: process.cwd(),
    commit: "HEAD",
    targets: [],
    versions: {},
    buildNumbers: {},
    settings: {},
    credentials: {},
    resultStore: path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "vibe64", "publish-results"),
    cache: path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "vibe64", "publish-cache"),
    javaHome: env.JAVA_HOME ? path.resolve(env.JAVA_HOME) : null,
    androidHome: env.ANDROID_HOME ? path.resolve(env.ANDROID_HOME) : null,
    // The tools this command runs get this terminal's PATH and locale.
    baseEnvironment: env,
    out: null,
    positional: []
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${argument} needs a value.`);
      index += 1;
      return next;
    };
    if (argument === "--project") options.project = path.resolve(value());
    else if (argument === "--commit") options.commit = value();
    else if (argument === "--result-store") options.resultStore = path.resolve(value());
    else if (argument === "--cache") options.cache = path.resolve(value());
    else if (argument === "--java-home") options.javaHome = path.resolve(value());
    else if (argument === "--android-home") options.androidHome = path.resolve(value());
    else if (argument === "--out") options.out = path.resolve(value());
    else if (argument === "--build-number") {
      const match = /^([^=]+)=(\d+)$/u.exec(value());
      if (!match) throw new Error("--build-number takes <package>=<whole number>.");
      options.buildNumbers[match[1]] = Number(match[2]);
    }
    else if (argument === "--target") {
      const match = /^([^=]+)=([^:]+):([^:]+)(?::(.+))?$/u.exec(value());
      if (!match) throw new Error("--target takes <id>=<destination>:<package>[:<channel>].");
      options.targets.push({ id: match[1], destination: match[2], package: match[3], channel: match[4] || null });
    } else if (argument === "--version") {
      const match = /^([^=]+)=(.+)$/u.exec(value());
      if (!match) throw new Error("--version takes <package>=<x.y.z>.");
      options.versions[match[1]] = match[2];
    } else if (argument === "--setting") {
      const match = /^([^.=]+)\.([^=]+)=(.*)$/u.exec(value());
      if (!match) throw new Error("--setting takes <target>.<name>=<value>.");
      options.settings[match[1]] = { ...options.settings[match[1]], [match[2]]: match[3] };
    } else if (argument === "--credential") {
      const match = /^([^=]+)=(.+)$/u.exec(value());
      if (!match) throw new Error("--credential takes <id>=<file>.");
      options.credentials[match[1]] = path.resolve(match[2]);
    } else if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--json") options.json = true;
    else if (argument === "-h" || argument === "--help") options.help = true;
    else if (argument.startsWith("-")) throw new Error(`Unknown option ${argument}.`);
    else options.positional.push(argument);
  }
  return options;
}

// Git's own words, never the command line node reports: "<project> is not a Git repository" or git's last stderr line.
function git(project, args) {
  try {
    return execFileSync("git", ["-C", project, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    const said = String(error?.stderr || "").trim().split("\n").filter(Boolean).pop() || "";
    if (/not a git repository/iu.test(said)) throw new Error(`${project} is not a Git repository. Run this inside the project, or pass --project <path>.`);
    throw new Error(said.replace(/^(?:fatal|error): /u, "") || `Git could not read ${project}.`);
  }
}

// Packaging is read from the project folder, so its genesis/ folder must be
// exactly the released commit's.
async function loadProject(options) {
  const { inspectVibe64Packaging } = await import("@local/vibe64-genesis/server");
  // A folder that is no repository says so; a repository without that commit names it.
  git(options.project, ["rev-parse", "--git-dir"]);
  let commit;
  try {
    commit = git(options.project, ["rev-parse", "--verify", `${options.commit}^{commit}`]);
  } catch {
    throw new Error(`There is no saved commit named ${options.commit} in ${options.project}. Save the project first, or pass --commit <revision>.`);
  }
  if (git(options.project, ["status", "--porcelain", "--", "genesis"]) || git(options.project, ["diff", "--name-only", commit, "--", "genesis"])) {
    throw new Error(`genesis/ differs from ${commit.slice(0, 7)}; save it or release the commit you have checked out.`);
  }
  const packaging = await inspectVibe64Packaging({ projectRoot: options.project });
  if (packaging.status !== "ready") {
    throw new Error(`Packaging is ${packaging.status}${packaging.diagnostics?.length ? `: ${packaging.diagnostics.map((item) => item.message).join(" ")}` : "."}`);
  }
  return { commit, packaging };
}

// What the command is doing, on stderr, so a long build or upload does not look stuck and stdout stays the result.
function progress(line) {
  process.stderr.write(`${line}\n`);
}

function print(options, value, text) {
  process.stdout.write(options.json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
}

function planInput(options, commit, packaging) {
  return {
    savedCommit: commit,
    packaging,
    versions: options.versions,
    buildNumbers: options.buildNumbers,
    targets: options.targets.map((target) => ({ ...target, settings: options.settings[target.id] }))
  };
}

async function plan(options) {
  const { createPublishPlan } = await import("../src/server/plan.js");
  const { commit, packaging } = await loadProject(options);
  const result = createPublishPlan(planInput(options, commit, packaging));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function filesText(artifacts) {
  return artifacts.manifest.files.map((file) => `  ${file.sha256}  ${file.path} (${file.size} bytes)`).join("\n");
}

async function build(options, packageId) {
  const { buildPackage } = await import("../src/server/release/buildPackage.js");
  const { commit, packaging } = await loadProject(options);
  progress(`Building ${packageId}...`);
  const result = await buildPackage({
    projectRoot: options.project,
    commit,
    packaging,
    packageId,
    version: options.versions[packageId] || null,
    versionCode: options.buildNumbers[packageId] ?? null,
    resultStore: options.resultStore,
    cacheDirectory: options.cache,
    baseEnvironment: options.baseEnvironment,
    toolchains: toolchains(options)
  });
  print(options, {
    package: packageId,
    commit,
    key: result.planHash,
    reused: result.artifacts.reused,
    directory: result.artifacts.directory,
    digest: result.artifacts.digest,
    files: result.artifacts.manifest.files
  }, `Built ${packageId} from ${commit.slice(0, 7)}${result.artifacts.reused ? " (already built)" : ""}:\n${filesText(result.artifacts)}`);
}

function toolchains(options) {
  return { javaHome: options.javaHome, androidHome: options.androidHome };
}

// Writes the key store and its password as two private files the person keeps
// (and backs up); the CLI passes them back with --credential when publishing.
async function keygen(options, packageId) {
  const [{ generateSideloadKey }, { mkdir, writeFile }] = await Promise.all([
    import("../src/server/destinations/androidSideload/key.js"),
    import("node:fs/promises")
  ]);
  if (!options.out) throw new Error("keygen needs --out <folder>.");
  const { packaging } = await loadProject(options);
  const entry = packaging.packages.find((candidate) => candidate.id === packageId && candidate.packer === "capacitor");
  if (!entry) throw new Error(`Packaging declares no app package ${packageId}.`);
  const keystore = path.join(options.out, `${packageId}-sideload.p12`);
  const password = path.join(options.out, `${packageId}-sideload.password`);
  // Before the key is made: a key that exists is the one phones accept, so it is kept, never replaced.
  for (const file of [keystore, password]) {
    if (await access(file).then(() => true, () => false)) {
      throw new Error(`${file} already exists. Keep it, since phones accept updates only with that key, or choose another --out folder.`);
    }
  }
  await mkdir(options.out, { recursive: true, mode: 0o700 });
  const result = await generateSideloadKey({
    javaHome: options.javaHome,
    commonName: entry.application.name,
    sink: async (key) => {
      await writeFile(keystore, key.keystore, { mode: 0o600, flag: "wx" });
      // Both files or neither: a key store left without its password cannot be used.
      await writeFile(password, key.password, { mode: 0o600, flag: "wx" }).catch(async (error) => {
        await rm(keystore, { force: true });
        throw error;
      });
    }
  });
  print(options, { package: packageId, keystore, password, alias: result.alias, certificateSha256: result.certificateSha256 }, [
    `Created the sideload key for ${entry.application.name}:`,
    `  ${keystore}`,
    `  ${password}`,
    `  certificate SHA-256 ${result.certificateSha256}`,
    "Back up both files now: phones accept updates of this app only with this key.",
    `Publish with --credential android-sideload-keystore=${keystore} --credential android-sideload-key-password=${password}`
  ].join("\n"));
}

// The plan's release tags, each on the saved commit or not: this command creates none (the editor tags when it
// publishes), and GitHub Releases needs each one pushed.
function untaggedReleaseTags(project, commit, tags) {
  return tags.flatMap((tag) => {
    let tagged = null;
    try {
      tagged = git(project, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/tags/${tag}^{commit}`]);
    } catch {
      tagged = null;
    }
    if (tagged === commit) return [];
    return [{ tag, elsewhere: tagged, problem: tagged ? `${tag} points at ${tagged.slice(0, 7)}` : `${tag} does not exist` }];
  });
}

async function confirmInTerminal(displayId, summary) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Publishing needs you at an interactive terminal to confirm. Run it yourself, or use --dry-run.");
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    process.stdout.write(`${summary}\nThis cannot be undone. Type ${displayId} to publish: `);
    return (await prompt.question("")).trim() === displayId;
  } finally {
    prompt.close();
  }
}

async function publish(options) {
  const [{ createPublishPlan, publishPlanDisplayId }, { buildPackage }, { vibe64Destination }, { publishTarget, withStageCredentials }] = await Promise.all([
    import("../src/server/plan.js"),
    import("../src/server/release/buildPackage.js"),
    import("../src/server/destinations/index.js"),
    import("../src/server/stages.js")
  ]);
  const { commit, packaging } = await loadProject(options);
  const { plan: releasePlan, planHash } = createPublishPlan(planInput(options, commit, packaging));
  const untagged = untaggedReleaseTags(options.project, commit, releasePlan.tags);
  if (untagged.length) {
    const tags = untagged.map(({ tag }) => tag).join(" ");
    if (!options.dryRun) {
      const taken = untagged.find(({ elsewhere }) => elsewhere);
      if (taken) throw new Error(`Tag ${taken.tag} already points at ${taken.elsewhere.slice(0, 7)}, not ${commit.slice(0, 7)}: choose a new version.`);
      const commands = untagged.map(({ tag }) => `git tag ${tag} ${commit}`).join(", ");
      throw new Error(`Tag ${commit.slice(0, 7)} with ${tags} first: ${commands}, then push ${untagged.length === 1 ? "it" : "them"} (git push <remote> ${tags}).`);
    }
    const problems = untagged.map(({ problem }) => problem).join("; ");
    process.stderr.write(`Not tagged yet: ${problems}. Publishing refuses until ${commit.slice(0, 7)} carries ${tags}.\n`);
  }
  const obtainCredential = async (spec) => {
    const file = options.credentials[spec.id];
    if (!file) throw new Error(`${spec.label} is needed: pass --credential ${spec.id}=<file>.`);
    return readFile(file);
  };
  const built = new Map();
  for (const entry of releasePlan.packages) {
    progress(`Building ${entry.id}...`);
    built.set(entry.id, await buildPackage({
      projectRoot: options.project,
      commit,
      packaging,
      packageId: entry.id,
      version: entry.version,
      versionCode: entry.buildNumber ?? null,
      planHash,
      resultStore: options.resultStore,
      cacheDirectory: options.cache,
      baseEnvironment: options.baseEnvironment,
      toolchains: toolchains(options)
    }));
  }
  const targets = releasePlan.targets.map((target) => {
    const entry = releasePlan.packages.find((item) => item.id === target.package);
    return { target: { ...target, tag: entry.tag || undefined }, entry, destination: vibe64Destination(target.destination) };
  });
  if (options.dryRun) {
    const reports = [];
    for (const { target, entry, destination } of targets) {
      const available = destination.credentials.filter((spec) => options.credentials[spec.id]);
      reports.push({
        target: target.id,
        ...await withStageCredentials({ credentials: available, obtainCredential }, (credentials) => destination.dryRun({
          target,
          version: entry.version,
          artifacts: built.get(entry.id).artifacts,
          credentials,
          baseEnvironment: options.baseEnvironment,
          toolchains: toolchains(options)
        }))
      });
    }
    print(options, { planHash, reports }, reports.map((report) => `${report.target}: ${report.alreadyPublished ? "already published" : "ready to publish"} ${report.version || ""}`).join("\n"));
    return;
  }
  const displayId = publishPlanDisplayId(planHash);
  const summary = targets.map(({ target, entry }) => `  ${entry.id} ${entry.version || ""} → ${target.destination}${target.channel ? ` (${target.channel})` : ""}`).join("\n");
  if (!await confirmInTerminal(displayId, `Plan ${displayId} from ${commit.slice(0, 7)}:\n${summary}`)) {
    fail("Not confirmed; nothing was published.", 1);
    return;
  }
  const results = [];
  for (const { target, entry, destination } of targets) {
    progress(`Publishing ${target.id}...`);
    results.push(await publishTarget({
      destination,
      target,
      version: entry.version,
      artifacts: built.get(entry.id).artifacts,
      obtainCredential,
      baseEnvironment: options.baseEnvironment,
      toolchains: toolchains(options)
    }));
    // At once, so a later target's failure leaves what is already live on screen.
    progress(`${target.id}: published ${entry.version || ""} and read back.`);
  }
  print(options, { planHash, results }, results.map((result) => `${result.target}: published ${result.version} and read back.`).join("\n"));
}

async function main(argv) {
  let options;
  try {
    options = parseArguments(argv, process.env);
  } catch (error) {
    fail(`${error.message}\n\n${USAGE}`);
    return;
  }
  const [command, ...rest] = options.positional;
  if (options.help || !command) {
    process.stdout.write(USAGE);
    if (!options.help) process.exitCode = 2;
    return;
  }
  if (command === "plan" && rest.length === 0) return plan(options);
  if (command === "build" && rest.length === 1) return build(options, rest[0]);
  if (command === "publish" && rest.length === 0) return publish(options);
  if (command === "keygen" && rest.length === 1) return keygen(options, rest[0]);
  fail(`Unknown command ${[command, ...rest].join(" ")}.\n\n${USAGE}`);
}

main(process.argv.slice(2)).catch((error) => fail(failureText(error, process.argv.includes("--json")), 1));
