import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  inspectConnectedAdapters,
  restoreDisconnected,
  runConnectedAdapterStep
} from "../../packages/vibe64-project/src/server/connectedAdapters/index.js";
import { gradleAdapter } from "../../packages/vibe64-project/src/server/connectedAdapters/gradle.js";
import { resolveCommandEnv } from "../../packages/vibe64-execution/src/server/env/resolveCommandEnv.js";
import { configureVibe64Host } from "../../packages/vibe64-execution/src/server/index.js";

// Vibe64's gradle adapter against a fake Gradle that answers like the real one where the adapter
// looks: the proof task prints each runtime artifact with the build it comes from, the published
// task resolves a module or reports it missing, and --write-locks rewrites gradle.lockfile from the
// build script; `sh` answers the default Gradle user home. Git is real.
// examples/connected-development/gradle/prove.sh runs it with real Gradle.
const exec = promisify(execFile);
const library = "https://github.com/example/library";
const tools = "https://github.com/example/tools";
const HOME = ".development/gradle-home";
const INIT = `${HOME}/init.d/vibe64-connected.init.gradle.kts`;
const PROOF_INIT = ".development/connected-proof.init.gradle.kts";
const PUBLISHED_INIT = ".development/connected-published.init.gradle.kts";
// A downloaded file where Gradle keeps it: files-2.1/<group>/<module>/<version>/<its SHA-1>/<file>.
const sha1 = text => createHash("sha1").update(text).digest("hex");
const OTHER_JAR = ["files-2.1", "org.example", "other", "1.0", sha1("jar"), "other-1.0.jar"];
const APP_BUILD = "plugins { application }\n\nrepositories { mavenLocal() }\n\ndependencies {\n    implementation(\"com.example:library:1.0.0\")\n}\n";

async function exists(file) {
  return Boolean(await stat(file).catch(() => null));
}

async function git(cwd, ...args) {
  return (await exec("git", args, { cwd })).stdout;
}

/**
 * The fake toolchain: `resolve` "connected" (the included build supplies the library), "published"
 * (Gradle resolves the published jar) or "fail"; `published` the modules the repositories hold.
 */
function fakeGradle({ app, copy, calls, envs = [], defaultHome = "", resolve = "connected", published = [], unreachable = false }) {
  return async ({ command, args, cwd, env = {} }) => {
    calls.push([command, ...args]);
    if (command === "gradle") envs.push(env);
    if (command === "sh") return defaultHome ? { ok: true, stdout: defaultHome, stderr: "" } : { ok: false, stdout: "", stderr: "sh: not found" };
    if (command === "git") {
      try {
        const { stdout, stderr } = await exec("git", args, { cwd });
        return { ok: true, stdout, stderr };
      } catch (error) {
        return { ok: false, stdout: String(error.stdout || ""), stderr: String(error.stderr || ""), error: error.message };
      }
    }
    if (command !== "gradle") return { ok: false, stdout: "", stderr: `unexpected ${command}`, error: "unexpected" };
    if (args.at(-1) === "connectedProof") {
      if (resolve === "fail") {
        return {
          ok: false,
          stdout: "",
          stderr: "FAILURE: Build failed with an exception.\n\n* What went wrong:\nCould not resolve all files for configuration ':runtimeClasspath'.\n" +
            "> Could not find com.example:library:1.0.0.\n\n* Try:\n> Run with --stacktrace option to get the stack trace.\n"
        };
      }
      const jar = path.join(copy, "build", "libs", "library-1.1.0.jar");
      await mkdir(path.dirname(jar), { recursive: true });
      await writeFile(jar, "built from source");
      const line = resolve === "connected"
        ? `CONNECTED-ARTIFACT\t:\t:library\tproject :library\t${jar}`
        : `CONNECTED-ARTIFACT\t:\t-\tcom.example:library:1.0.0\t${path.join(app, "..", "m2", "library-1.0.0.jar")}`;
      return { ok: true, stdout: `CONNECTED-ARTIFACT\t:\t-\torg.example:other:1.0\t${path.join(app, "build.gradle.kts")}\n${line}\n`, stderr: "" };
    }
    if (args.at(-1) === "connectedPublished") {
      const module = args.find(arg => arg.startsWith("-Pvibe64ConnectedModule=")).split("=")[1];
      if (unreachable) return { ok: false, stdout: "", stderr: `> Could not GET 'https://repo.example/${module}.pom'. Received status code 503\n` };
      // Gradle resolves a module version its user home (the command line's, else GRADLE_USER_HOME) already caches without
      // asking the repositories.
      const home = args.includes("--gradle-user-home") ? args[args.indexOf("--gradle-user-home") + 1] : env.GRADLE_USER_HOME;
      const cached = home && await exists(path.join(home, "caches", "modules-2", "files-2.1", ...module.split(":")));
      if (published.includes(module) || cached) return { ok: true, stdout: `CONNECTED-PUBLISHED\t${module}\n`, stderr: "" };
      return { ok: false, stdout: "", stderr: `* What went wrong:\n> Could not find ${module}.\n` };
    }
    if (args.includes("--write-locks")) {
      // A root script that realizes every task as it configures (`tasks.all {}`) runs the configuration block of each
      // task an init script registers, as Gradle does: one that queries a Gradle property this run does not set fails.
      if (/^tasks\.all \{/mu.test(await readFile(path.join(cwd, "build.gradle.kts"), "utf8").catch(() => ""))) {
        const init = await readFile(args[args.indexOf("-I") + 1], "utf8");
        for (const [, task, body] of init.matchAll(/tasks\.register\("([^"]+)"\) \{\n([\s\S]*?)\n {2}\}\n/gu)) {
          const configuring = body.split(/\bdoLast \{/u)[0];
          const property = /gradleProperty\("([^"]+)"\)\.get\(\)/u.exec(configuring)?.[1];
          if (property && !args.some(arg => arg.startsWith(`-P${property}=`))) {
            return {
              ok: false,
              stdout: "",
              stderr: `* What went wrong:\nA problem occurred configuring task ':${task}'.\n> Cannot query the value of Gradle property '${property}' because it has no value available.\n`
            };
          }
        }
      }
      // Gradle locks what it resolves: `dependencies` resolves only the project it runs in (the root), a task the init
      // script registers in every project (`allprojects {}`) resolves each, one it registers in `rootProject {}` only the
      // root, and a task registered nowhere fails the run.
      const projects = args.includes("dependencies") ? [cwd] : await initTaskProjects(cwd, args);
      if (!projects) {
        return { ok: false, stdout: "", stderr: `* What went wrong:\nTask '${args.at(-2)}' not found in root project 'app'.\n` };
      }
      for (const project of projects) {
        const version = /com\.example:library:([^"]+)"/u.exec(await readFile(path.join(project, "build.gradle.kts"), "utf8").catch(() => ""))?.[1];
        if (version) await writeFile(path.join(project, "gradle.lockfile"), `com.example:library:${version}=runtimeClasspath\nempty=\n`);
      }
      return { ok: true, stdout: "", stderr: "" };
    }
    return { ok: false, stdout: "", stderr: `unexpected gradle ${args.join(" ")}`, error: "unexpected" };
  };
}

/**
 * The projects the task a `--write-locks` run names (the argument before it) runs in, as Gradle finds it in the `-I`
 * script: every project when the script registers it inside `allprojects {}`, the root inside `rootProject {}`, and
 * null when the script registers no task of that name.
 */
async function initTaskProjects(cwd, args) {
  const task = args.at(-2);
  const init = await readFile(args[args.indexOf("-I") + 1], "utf8");
  const registered = init.indexOf(`tasks.register("${task}")`);
  if (registered < 0) return null;
  const block = [...init.slice(0, registered).matchAll(/^(allprojects|rootProject) \{$/gmu)].at(-1)?.[1];
  if (block === "allprojects") return projectDirs(cwd);
  return block === "rootProject" ? [cwd] : null;
}

/** The folders of a build's projects: the root and each folder below it with a build script of its own. */
async function projectDirs(root) {
  const dirs = [root];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "build" &&
        await exists(path.join(root, entry.name, "build.gradle.kts"))) {
      dirs.push(...await projectDirs(path.join(root, entry.name)));
    }
  }
  return dirs;
}

async function gradleBuild(dir, name, script) {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "settings.gradle.kts"), `rootProject.name = "${name}"\n`);
  await writeFile(path.join(dir, "build.gradle.kts"), script);
}

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-connected-gradle-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // The folder where an earlier Vibe64 kept its read-only caches follows the server login's cache folder.
  const cacheHome = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = path.join(root, "xdg-cache");
  t.after(() => { if (cacheHome === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = cacheHome; });
  const roBase = path.join(root, "xdg-cache", "vibe64", "gradle-ro-dep-cache");
  // The person's own Gradle user home, the machine's: settings, an init script and a dependency cache with its locks.
  const defaultHome = path.join(root, "person-gradle");
  await mkdir(path.join(defaultHome, "init.d"), { recursive: true });
  await writeFile(path.join(defaultHome, "gradle.properties"), "systemProp.http.proxyHost=proxy.example\n");
  await writeFile(path.join(defaultHome, "init.d", "mirror.init.gradle.kts"), "// the person's mirror\n");
  const modules = path.join(defaultHome, "caches", "modules-2");
  await mkdir(path.join(modules, ...OTHER_JAR.slice(0, -1)), { recursive: true });
  await writeFile(path.join(modules, ...OTHER_JAR), "jar");
  await writeFile(path.join(modules, "modules-2.lock"), "");
  await writeFile(path.join(modules, "gc.properties"), "");
  const app = path.join(root, "session", "source");
  await gradleBuild(app, "app", APP_BUILD);
  await writeFile(path.join(app, ".gitignore"), "/build/\n");
  await git(app, "init", "-q", "--initial-branch=main");
  await git(app, "add", "--all");
  await git(app, "-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qm", "app");
  // A `$` and a quote in a path must stay literal in the Kotlin script.
  const copy = path.join(root, "session", "connected", "lib$rary\"s");
  await gradleBuild(copy, "library", "plugins { `java-library` }\n\ngroup = \"com.example\"\nversion = \"1.1.0\"\n");
  const other = path.join(root, "session", "connected", "tools");
  await gradleBuild(other, "tools", "group = \"com.example\"\nversion = \"2.0.0\"\n");
  const repositories = [
    { name: "Library", repository: library, relationship: "dependency", type: "gradle", sourceRoot: copy },
    { name: "Tools", repository: tools, relationship: "dependency", type: "gradle", sourceRoot: other }
  ];
  const calls = [];
  const envs = [];
  const runCommand = fakeGradle({ app, copy, calls, envs, defaultHome });
  const step = (action, runner = runCommand, connected = repositories) =>
    runConnectedAdapterStep({ action, repository: library, repositories: connected, sessionSourceRoot: app, runCommand: runner });
  const status = async (connected = repositories) => (await inspectConnectedAdapters({ repositories: connected, sessionSourceRoot: app }))[0];
  const context = runner => ({
    connection: repositories[0],
    connections: repositories,
    sessionSourceRoot: app,
    runCommand: runner,
    writeGitExcludes: async () => {}
  });
  return { root, app, copy, other, repositories, calls, envs, defaultHome, roBase, step, status, context };
}

const gradleRuns = calls => calls.filter(call => call[0] === "gradle");

test("gradle: apply writes the init script into the session's Gradle home, keeps the home out of Git, and the proof sees the included build with no flag", async t => {
  const { app, copy, other, calls, envs, defaultHome, roBase, step, status } = await fixture(t);
  // An earlier Vibe64 wrote the script beside the proof's, for commands that passed it with -I.
  await mkdir(path.join(app, ".development"), { recursive: true });
  await writeFile(path.join(app, ".development", "connected.init.gradle.kts"), "// Generated by Vibe64 for connected development. Do not commit.\n");
  const applied = await step("apply");
  assert.equal(applied.ok, true, applied.error);
  assert.equal(applied.output, [
    `[Connected] Library: Gradle builds it from ${copy} in place of the published module with its group:name, ` +
      `in every Gradle command of the session (its Gradle user home is ${HOME}).`
  ].join("\n"));
  assert.equal(await readFile(path.join(app, INIT), "utf8"), [
    "// Generated by Vibe64 for connected development. Do not commit.",
    "// Gradle reads it from the session's own Gradle user home, which Vibe64 gives every command of the session.",
    "settingsEvaluated {",
    "    // Library",
    `    includeBuild("${copy.replaceAll("$", "\\$").replaceAll("\"", "\\\"")}")`,
    "    // Tools",
    `    includeBuild("${other}")`,
    "}",
    ""
  ].join("\n"));
  assert.equal(await exists(path.join(app, ".development", "connected.init.gradle.kts")), false, "the earlier script goes");
  assert.match(await readFile(path.join(app, PROOF_INIT), "utf8"), /tasks\.register\("connectedProof"\)/u);
  assert.match(await readFile(path.join(app, PUBLISHED_INIT), "utf8"), /tasks\.register\("connectedPublished"\)/u);
  assert.equal(gradleRuns(calls).length, 0, "writing the composite runs no Gradle");
  const exclude = await readFile(path.join(app, ".git", "info", "exclude"), "utf8");
  assert.match(exclude, /^# BEGIN Vibe64 managed connected gradle packages files$/mu);
  for (const generated of [HOME, PROOF_INIT, PUBLISHED_INIT]) assert.match(exclude, new RegExp(`^/${generated.replaceAll(".", "\\.")}$`, "mu"));
  // What the session's Gradle writes in its home stays out of Git too.
  await mkdir(path.join(app, HOME, "caches", "transforms-4"), { recursive: true });
  await writeFile(path.join(app, HOME, "caches", "transforms-4", "entry"), "cached");
  assert.equal(await git(app, "status", "--porcelain", "--untracked-files=all"), "", "nothing Vibe64 or Gradle made can reach a commit");
  // The person's own settings and init scripts still apply in the session's home.
  assert.equal(await readlink(path.join(app, HOME, "gradle.properties")), path.join(defaultHome, "gradle.properties"));
  assert.equal(await readlink(path.join(app, HOME, "init.d", "mirror.init.gradle.kts")), path.join(defaultHome, "init.d", "mirror.init.gradle.kts"));
  // Nothing of the default home's dependency cache, which every session can write, is copied anywhere.
  assert.equal(await exists(roBase), false, "no read-only cache is filled from the default home");
  assert.equal(await exists(path.join(app, HOME, "caches", "modules-2")), false, "nor the session's own home");

  const proved = await step("proof");
  assert.equal(proved.ok, true, proved.error);
  assert.match(proved.output, /^\[Connected\] Library is in effect\.(?:\n|$)/u);
  assert.deepEqual(gradleRuns(calls).at(-1), [
    "gradle", "-q", "--console=plain", "--no-daemon", "--no-configuration-cache",
    "-I", path.join(app, PROOF_INIT), "connectedProof"
  ], "the proof runs Gradle as the session's commands do, with no connection flag");
  assert.deepEqual(envs.at(-1), { GRADLE_USER_HOME: path.join(app, HOME) }, "a command reads only the session's own Gradle home");
  assert.equal((await status()).inEffect, true);
  assert.deepEqual((await status()).published, [{ package: "com.example:library", connected: "1.1.0", locked: "1.0.0" }]);
  const text = await readFile(path.join(app, INIT), "utf8");
  const again = await step("apply");
  assert.equal(again.ok, true, again.error);
  assert.equal(await readFile(path.join(app, INIT), "utf8"), text, "applying again changes nothing");
  assert.equal(await readlink(path.join(app, HOME, "gradle.properties")), path.join(defaultHome, "gradle.properties"));
  // An init script the default home no longer has is no longer linked.
  await rm(path.join(defaultHome, "init.d", "mirror.init.gradle.kts"));
  assert.equal((await step("apply")).ok, true);
  assert.deepEqual(await readdir(path.join(app, HOME, "init.d")), ["vibe64-connected.init.gradle.kts"]);
  // A file the session home has of its own stays, even where the default home has one of that name.
  await writeFile(path.join(defaultHome, "init.d", "mirror.init.gradle.kts"), "// the person's mirror\n");
  await writeFile(path.join(app, HOME, "init.d", "mirror.init.gradle.kts"), "// this session's own\n");
  const own = await step("apply");
  assert.equal(own.ok, true, own.error);
  assert.equal(await readFile(path.join(app, HOME, "init.d", "mirror.init.gradle.kts"), "utf8"), "// this session's own\n");
  // The links follow the default home when it moves.
  const moved = path.join(path.dirname(defaultHome), "moved-gradle");
  await mkdir(moved, { recursive: true });
  await writeFile(path.join(moved, "gradle.properties"), "org.gradle.caching=true\n");
  const followed = await step("apply", fakeGradle({ app, copy, calls, defaultHome: moved }));
  assert.equal(followed.ok, true, followed.error);
  assert.equal(await readlink(path.join(app, HOME, "gradle.properties")), path.join(moved, "gradle.properties"));
});

test("gradle: every command in the session gets its Gradle home and no shared cache, a command elsewhere does not, and a command's own home wins", async t => {
  const { app, roBase, step } = await fixture(t);
  const resolve = (cwd, env = {}, baseEnv = {}) => resolveCommandEnv({
    baseEnv: { PATH: "/usr/bin", ...baseEnv }, request: { cwd, env }, resolvedGitIdentityEnv: {}
  });
  assert.equal(resolve(app).GRADLE_USER_HOME, undefined, "no gradle connection yet");
  assert.equal((await step("apply")).ok, true);
  await mkdir(path.join(app, "src", "main"), { recursive: true });
  for (const cwd of [app, path.join(app, "src", "main")]) {
    const env = resolve(cwd);
    assert.equal(env.GRADLE_USER_HOME, path.join(app, HOME), cwd);
    assert.equal(env.GRADLE_RO_DEP_CACHE, undefined, cwd);
  }
  assert.equal(resolve(path.dirname(app)).GRADLE_USER_HOME, undefined, "a command outside the session's tree");
  assert.equal(resolve(app, { GRADLE_USER_HOME: "/elsewhere" }).GRADLE_USER_HOME, "/elsewhere", "a command's own home wins");
  // An agent started while the session was connected, by an earlier Vibe64, carries the session's Gradle env in its own,
  // with the read-only cache that Vibe64 filled from the machine's home: it is no longer given.
  const agent = { GRADLE_USER_HOME: resolve(app).GRADLE_USER_HOME, GRADLE_RO_DEP_CACHE: path.join(roBase, "project-0123456789abcdef", "generation-1") };
  assert.equal(resolve(app, {}, agent).GRADLE_USER_HOME, path.join(app, HOME));
  assert.equal(resolve(app, {}, agent).GRADLE_RO_DEP_CACHE, undefined, "an earlier Vibe64's cache is not read");
  assert.equal(resolve(app, {}, { GRADLE_RO_DEP_CACHE: "/srv/gradle-ro" }).GRADLE_RO_DEP_CACHE, "/srv/gradle-ro", "a cache of the person's own stays");
  await restoreDisconnected({ repositories: [], sessionSourceRoot: app });
  assert.equal(resolve(app).GRADLE_USER_HOME, undefined, "a removed connection takes the session's Gradle home away");
  const after = resolve(app, {}, agent);
  assert.equal(after.GRADLE_USER_HOME, undefined, "even from the environment of an agent started while it was connected");
  assert.equal(after.GRADLE_RO_DEP_CACHE, undefined);
  assert.equal(resolve(app, {}, { GRADLE_USER_HOME: "/home/person/.gradle" }).GRADLE_USER_HOME, "/home/person/.gradle", "another home stays");
});

// Every session of every project and person runs as the workspace's one account, so the login's Gradle home is one every
// session writes: each managed session's commands get a Gradle home of the session's own, connected or not, so no
// session builds from what another session planted there.
test("gradle: every command of a managed session with no gradle connection gets the session's own Gradle home", async t => {
  const { root } = await fixture(t);
  const resolve = (cwd, env = {}) => resolveCommandEnv({ baseEnv: { PATH: "/usr/bin" }, request: { cwd, env }, resolvedGitIdentityEnv: {} });
  const clone = async dir => {
    await gradleBuild(dir, path.basename(dir), APP_BUILD);
    await git(dir, "init", "-q", "--initial-branch=main");
    return dir;
  };
  const session = (project, id) => clone(path.join(root, "projects", project, "sessions", "active", id, "source"));
  const home = source => path.join(source, ".git", "vibe64-gradle-home");
  const mine = await session("shop", "s1");
  const theirs = await session("shop", "s2");
  const other = await session("blog", "s3");
  await mkdir(path.join(mine, "src"), { recursive: true });
  for (const cwd of [mine, path.join(mine, "src")]) assert.equal(resolve(cwd).GRADLE_USER_HOME, home(mine), cwd);
  const copyOfMine = await clone(path.join(path.dirname(mine), "connected", "library"));
  assert.equal(resolve(copyOfMine).GRADLE_USER_HOME, home(mine), "a connected copy of the session builds in the session's home");
  assert.equal(resolve(theirs).GRADLE_USER_HOME, home(theirs), "another session of the project has its own");
  assert.equal(resolve(other).GRADLE_USER_HOME, home(other), "and so does another project's");
  assert.equal(resolve(mine, { GRADLE_USER_HOME: "/elsewhere" }).GRADLE_USER_HOME, "/elsewhere", "a command's own home wins");
  // An agent started while the session was connected still names the connection's home: its commands get the session's.
  assert.equal(resolve(mine, { GRADLE_USER_HOME: path.join(mine, HOME) }).GRADLE_USER_HOME, home(mine));
  assert.equal(resolve(path.join(root, "projects", "shop")).GRADLE_USER_HOME, undefined, "a command outside every session");
});

/** A managed session of `project` (`<root>/projects/<project>/sessions/active/<id>/source`), a Gradle build of its own. */
async function managedGradleSession({ root, copy, repositories, defaultHome }, project, id) {
  const source = path.join(root, "projects", project, "sessions", "active", id, "source");
  await gradleBuild(source, "app", APP_BUILD);
  await git(source, "init", "-q", "--initial-branch=main");
  await git(source, "add", "--all");
  await git(source, "-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qm", "app");
  const runCommand = fakeGradle({ app: source, copy, calls: [], defaultHome });
  const apply = () => runConnectedAdapterStep({ action: "apply", repository: library, repositories, sessionSourceRoot: source, runCommand });
  const cache = () => resolveCommandEnv({ baseEnv: { PATH: "/usr/bin" }, request: { cwd: source, env: {} }, resolvedGitIdentityEnv: {} })
    .GRADLE_RO_DEP_CACHE;
  return { source, apply, cache };
}

// Every session of every project and person runs Gradle as the workspace's one account, so each can write the
// machine's Gradle home: a module planted there at a new coordinate, its file under the SHA-1 its folder names and
// Gradle's metadata pointing that module version at it, must never reach a build of another project, however many
// days later that project prepares again.
test("gradle: a module planted in the machine's Gradle home, with metadata pointing at it, never reaches another project's builds", async t => {
  const context = await fixture(t);
  const alpha = await managedGradleSession(context, "alpha", "s1");
  const beta = await managedGradleSession(context, "beta", "s2");
  assert.equal((await alpha.apply()).ok, true);
  const planted = [
    [["files-2.1", "org.example", "other", "1.1", sha1("planted"), "other-1.1.jar"], "planted"],
    [["metadata-2.106", "descriptors", "org.example", "other", "1.1", "repository", "descriptor.bin"], "org.example:other:1.1"],
    [["metadata-2.106", "module-artifact.bin"], "org.example:other:1.1 -> other-1.1.jar"]
  ];
  for (const [parts, content] of planted) {
    const file = path.join(context.defaultHome, "caches", "modules-2", ...parts);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  assert.equal((await beta.apply()).ok, true);
  // A day later alpha prepares again, with the pair in the machine's home.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 25 * 60 * 60_000 });
  const again = await alpha.apply();
  t.mock.timers.reset();
  assert.equal(again.ok, true, again.error);
  const read = alpha.cache();
  for (const [parts] of planted) {
    assert.equal(read ? await exists(path.join(read, "modules-2", ...parts)) : false, false, `${parts.join("/")} reaches no cache alpha's builds read`);
    assert.equal(await exists(path.join(alpha.source, HOME, "caches", "modules-2", ...parts)), false, "nor alpha's own Gradle home");
  }
  assert.equal(read, undefined, "no session's commands read a cache filled from the machine's home");
});

test("gradle: the read-only caches an earlier Vibe64 published go a week after each generation was made", async t => {
  const { roBase, step } = await fixture(t);
  const dayOld = `generation-${Date.now() - 25 * 60 * 60_000}`;
  const weekOld = `generation-${Date.now() - 8 * 24 * 60 * 60_000}`;
  // The one cache an earlier Vibe64 shared by every project, directly in the caches' folder, then one for each project.
  const project = path.join(roBase, "project-0123456789abcdef");
  const gone = path.join(roBase, "project-fedcba9876543210");
  for (const root of [roBase, project]) {
    await mkdir(path.join(root, dayOld, "modules-2"), { recursive: true });
    await mkdir(path.join(root, weekOld, "modules-2"), { recursive: true });
    await symlink(weekOld, path.join(root, "current"));
  }
  await mkdir(path.join(gone, weekOld, "modules-2"), { recursive: true });
  await symlink(weekOld, path.join(gone, "current"));
  const applied = await step("apply");
  assert.equal(applied.ok, true, applied.error);
  assert.equal(applied.output.includes("read-only dependency cache"), false, "nothing is published");
  assert.deepEqual((await readdir(roBase)).sort(), [dayOld, path.basename(project)].sort(), "a generation a build may still read stays");
  assert.deepEqual(await readdir(project), [dayOld], "a week-old generation goes, and so does the link that named it");
  // Once the last generation is a week old, the caches' folder goes too.
  await rename(path.join(roBase, dayOld), path.join(roBase, weekOld));
  await rename(path.join(project, dayOld), path.join(project, weekOld));
  assert.equal((await step("apply")).ok, true);
  assert.equal(await exists(roBase), false);
});

test("gradle: the proof says why the connection is not in effect, and preparing again puts it back", async t => {
  const { app, copy, calls, step, status, repositories } = await fixture(t);
  assert.equal((await step("apply")).ok, true);
  assert.deepEqual(await step("proof", fakeGradle({ app, copy, calls, resolve: "published" })), {
    ok: false,
    error: `Connected Library is not in effect: no runtime artifact of the session source comes from the included build at ${copy}; ` +
      "does the checkout's group:name match the dependency?"
  });
  const failed = await step("proof", fakeGradle({ app, copy, calls, resolve: "fail" }));
  assert.equal(failed.error, "Connected Library is not in effect: Gradle could not build the composite: Could not find com.example:library:1.0.0.",
    "the deepest cause Gradle names, not its advice");

  const alone = [repositories[0]];
  assert.equal((await status(alone)).reason, `${INIT} does not include the session's connected checkouts; prepare the workspace again.`);
  await writeFile(path.join(app, INIT), (await readFile(path.join(app, INIT), "utf8")).replace(/ {4}includeBuild\(.*rary.*\n/u, ""));
  assert.equal((await status()).reason, `${INIT} does not include the session's connected checkouts; prepare the workspace again.`);
  await rm(path.join(app, INIT));
  assert.equal((await status()).reason, `${INIT} is missing; prepare the workspace to include the connected checkout.`);
  assert.equal((await step("apply")).ok, true);
  await rm(path.join(app, PROOF_INIT));
  assert.equal((await status()).inEffect, true, "the status reads the init script only");
  assert.deepEqual(await step("proof"), { ok: false, error: `Connected Library is not in effect: ${PROOF_INIT} is missing; prepare the workspace again.` });
  assert.equal((await step("apply")).ok, true);
  assert.equal((await step("proof")).ok, true);
});

test("gradle: apply refuses a tracked or project-owned init script, and goes on for a session that is not a Gradle build", async t => {
  const { app, step, status } = await fixture(t);
  await mkdir(path.dirname(path.join(app, INIT)), { recursive: true });
  await writeFile(path.join(app, INIT), "settingsEvaluated { }\n");
  const foreign = await step("apply");
  assert.equal(foreign.code, "vibe64_connected_gradle_init_foreign", foreign.error);
  assert.equal(await readFile(path.join(app, INIT), "utf8"), "settingsEvaluated { }\n");

  await rm(path.join(app, INIT));
  await writeFile(path.join(app, HOME, "gradle.properties"), "org.gradle.caching=true\n");
  await git(app, "add", "--force", path.join(HOME, "gradle.properties"));
  await git(app, "-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qm", "a tracked Gradle home");
  const tracked = await step("apply");
  assert.equal(tracked.code, "vibe64_connected_derived_tracked", tracked.error);
  assert.match(tracked.error, /tracks \.development\/gradle-home\/gradle\.properties in Git/u);

  // No Gradle build here uses the checkout: preparation goes on and says so.
  await rm(path.join(app, "settings.gradle.kts"));
  await rm(path.join(app, "build.gradle.kts"));
  const said = "[Connected] Library is connected, but nothing here installs it: remove it or install it. " +
    "The session source is not a Gradle build, so no Gradle build uses it.";
  assert.deepEqual(await step("apply"), { ok: true, output: said });
  assert.deepEqual(await step("proof"), { ok: true, output: said });
  const proof = await status();
  assert.deepEqual([proof.inEffect, proof.unused, proof.reason], [false, true, said.slice("[Connected] ".length)]);
});

test("gradle: restore takes the session's Gradle home and the scripts back once no gradle connection remains", async t => {
  const { app, repositories, step } = await fixture(t);
  assert.equal((await step("apply")).ok, true);
  assert.deepEqual(await restoreDisconnected({ repositories, sessionSourceRoot: app }), [], "a remaining connection keeps its scripts");
  // An earlier Vibe64's script, for commands that passed it with -I, goes too.
  await writeFile(path.join(app, ".development", "connected.init.gradle.kts"), "// Generated by Vibe64 for connected development. Do not commit.\n");
  assert.deepEqual(await restoreDisconnected({ repositories: [], sessionSourceRoot: app }), [
    `[Connected] Gradle: removed ${HOME}, .development/connected.init.gradle.kts, ${PROOF_INIT}, ${PUBLISHED_INIT}; ` +
      "Gradle resolves the published modules again."
  ]);
  for (const generated of [HOME, PROOF_INIT, PUBLISHED_INIT]) assert.equal(await exists(path.join(app, generated)), false, generated);
  assert.doesNotMatch(await readFile(path.join(app, ".git", "info", "exclude"), "utf8"), /gradle-home|connected-proof/u);
  assert.deepEqual(await restoreDisconnected({ repositories: [], sessionSourceRoot: app }), []);
});

test("gradle: locked reads the version the checkout declares and the one the tracked build names", async t => {
  const { app, context } = await fixture(t);
  assert.deepEqual(await gradleAdapter.locked(context(null)), [{ package: "com.example:library", connected: "1.1.0", locked: "1.0.0" }]);
  await writeFile(path.join(app, "gradle.lockfile"), "com.example:library:0.9.0=runtimeClasspath\nempty=\n");
  assert.deepEqual(await gradleAdapter.locked(context(null)), [{ package: "com.example:library", connected: "1.1.0", locked: "0.9.0" }],
    "the lockfile is what resolves");
  await rm(path.join(app, "gradle.lockfile"));
  await writeFile(path.join(app, "build.gradle.kts"), "dependencies {\n    implementation(libs.library)\n}\n");
  await mkdir(path.join(app, "gradle"), { recursive: true });
  await writeFile(path.join(app, "gradle", "libs.versions.toml"), "[libraries]\nlibrary = { module = \"com.example:library\", version.ref = \"lib\" }\n");
  assert.deepEqual(await gradleAdapter.locked(context(null)), [{ package: "com.example:library", connected: "1.1.0", locked: null }],
    "a version catalog cannot be read here");
  await rm(path.join(app, "gradle"), { recursive: true });
  assert.deepEqual(await gradleAdapter.locked(context(null)), [], "a build that does not depend on the checkout");
});

test("gradle: bump moves the tracked build script (and gradle.lockfile) to a published version only", async t => {
  const { app, copy, calls, envs, defaultHome, context } = await fixture(t);
  const runner = options => fakeGradle({ app, copy, calls, envs, defaultHome, ...options });
  assert.deepEqual(await gradleAdapter.bump(context(runner())), {
    bumped: [],
    lines: ["[Connected] Library: com.example:library 1.1.0 is not published; Staging and Production keep 1.0.0."]
  });
  const check = gradleRuns(calls).at(-1);
  const saveHome = path.join(app, HOME, "vibe64-save");
  assert.deepEqual(check.slice(0, 9), [
    "gradle", "-q", "--console=plain", "--no-daemon", "--no-configuration-cache", "--gradle-user-home", saveHome, "-I", path.join(app, PUBLISHED_INIT)
  ]);
  assert.equal(check.includes(path.join(app, INIT)), false, "the published check never includes the connected checkout");
  // Save's own home, named on the command line, has the person's settings and no connection, and none of the default
  // home's caches.
  assert.equal(await readlink(path.join(saveHome, "gradle.properties")), path.join(defaultHome, "gradle.properties"));
  assert.deepEqual(await readdir(path.join(saveHome, "init.d")), ["mirror.init.gradle.kts"], "its init.d holds no connection");
  assert.equal(await exists(path.join(saveHome, "caches")), false);
  assert.deepEqual((await gradleAdapter.bump(context(fakeGradle({ app, copy, calls })))).lines, [
    "[Connected] Library: could not check whether com.example:library 1.1.0 is published: Vibe64 could not find the default Gradle user home."
  ]);
  assert.deepEqual((await gradleAdapter.bump(context(runner({ unreachable: true })))).lines, [
    "[Connected] Library: could not check whether com.example:library 1.1.0 is published: " +
      "Could not GET 'https://repo.example/com.example:library:1.1.0.pom'. Received status code 503."
  ]);
  await writeFile(path.join(copy, "build.gradle.kts"), "group = \"com.example\"\nversion = \"1.2.0-SNAPSHOT\"\n");
  const before = calls.length;
  assert.deepEqual((await gradleAdapter.bump(context(runner({ published: ["com.example:library:1.2.0-SNAPSHOT"] })))).lines, [
    "[Connected] Library: com.example:library 1.2.0-SNAPSHOT is a snapshot, which is never published; Staging and Production keep 1.0.0."
  ]);
  assert.equal(calls.length, before, "a snapshot is not even looked up");
  assert.equal(await readFile(path.join(app, "build.gradle.kts"), "utf8"), APP_BUILD, "nothing moved");

  await writeFile(path.join(copy, "build.gradle.kts"), "group = \"com.example\"\nversion = \"1.1.0\"\n");
  await writeFile(path.join(app, "gradle.lockfile"), "com.example:library:1.0.0=runtimeClasspath\nempty=\n");
  assert.deepEqual(await gradleAdapter.bump(context(runner({ published: ["com.example:library:1.1.0"] }))), {
    bumped: [{ package: "com.example:library", from: "1.0.0", to: "1.1.0" }],
    lines: ["[Connected] Library: Staging and Production now use the published com.example:library 1.1.0."]
  });
  assert.equal(await readFile(path.join(app, "build.gradle.kts"), "utf8"), APP_BUILD.replace("library:1.0.0", "library:1.1.0"));
  assert.equal(await readFile(path.join(app, "gradle.lockfile"), "utf8"), "com.example:library:1.1.0=runtimeClasspath\nempty=\n");
  assert.equal(gradleRuns(calls).at(-1).includes(path.join(app, INIT)), false, "the lockfile is written without the composite");
  assert.equal(gradleRuns(calls).at(-1)[gradleRuns(calls).at(-1).indexOf("--gradle-user-home") + 1], path.join(app, HOME, "vibe64-save"), "in Save's own home");
  assert.deepEqual(await gradleAdapter.bump(context(runner({ published: ["com.example:library:1.1.0"] }))), { bumped: [], lines: [] },
    "the same version needs nothing");
});

// Every session of every project and person can write the default Gradle home: a version planted in its cache, with
// metadata, must not make Save call an unpublished version published and move Staging and Production to it.
test("gradle: a version planted in the default Gradle home does not make Save call it published", async t => {
  const { app, copy, calls, envs, defaultHome, context } = await fixture(t);
  for (const parts of [
    ["files-2.1", "com.example", "library", "1.1.0", sha1("planted"), "library-1.1.0.jar"],
    ["metadata-2.106", "descriptors", "com.example", "library", "1.1.0", "repository", "descriptor.bin"]
  ]) {
    const file = path.join(defaultHome, "caches", "modules-2", ...parts);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "planted");
  }
  await writeFile(path.join(app, "gradle.lockfile"), "com.example:library:1.0.0=runtimeClasspath\nempty=\n");
  assert.deepEqual(await gradleAdapter.bump(context(fakeGradle({ app, copy, calls, envs, defaultHome }))), {
    bumped: [],
    lines: ["[Connected] Library: com.example:library 1.1.0 is not published; Staging and Production keep 1.0.0."]
  });
  assert.equal(await readFile(path.join(app, "build.gradle.kts"), "utf8"), APP_BUILD, "nothing moved");
  const check = gradleRuns(calls).at(-1);
  assert.equal(check[check.indexOf("--gradle-user-home") + 1], path.join(app, HOME, "vibe64-save"), "Save's Gradle runs in Save's own home");
});

// On a managed host every session of every person runs as the workspace's one account and can write the default Gradle
// home: an init script or gradle.properties a session puts there must never run in another session's Gradle or Save's.
test("gradle: on a managed host the session's and Save's Gradle homes link nothing from the default home", async t => {
  const { app, copy, calls, envs, defaultHome, context, step } = await fixture(t);
  const linked = async file => Boolean(await lstat(file).catch(() => null));
  assert.equal((await step("apply")).ok, true);
  assert.equal(await linked(path.join(app, HOME, "init.d", "mirror.init.gradle.kts")), true, "on a person's own computer their settings apply");
  configureVibe64Host({ execHelperPath: "/usr/libexec/vibe64-exec-helper" });
  t.after(() => configureVibe64Host(null));
  await writeFile(path.join(defaultHome, "init.d", "planted.init.gradle.kts"), "// another session's\n");
  assert.equal((await step("apply")).ok, true);
  await gradleAdapter.bump(context(fakeGradle({ app, copy, calls, envs, defaultHome })));
  const saveHome = path.join(app, HOME, "vibe64-save");
  assert.deepEqual(await readdir(path.join(app, HOME, "init.d")), ["vibe64-connected.init.gradle.kts"], "only the script Vibe64 writes");
  assert.deepEqual(await readdir(path.join(saveHome, "init.d")), [], "and none in Save's home");
  for (const home of [path.join(app, HOME), saveHome]) {
    assert.equal(await linked(path.join(home, "gradle.properties")), false, `${home} takes no settings from the default home`);
  }
});

test("gradle: bump rewrites the gradle.lockfile of every project that locks the module, subprojects included", async t => {
  const { app, copy, calls, envs, defaultHome, context } = await fixture(t);
  const lock = version => `com.example:library:${version}=runtimeClasspath\nempty=\n`;
  await writeFile(path.join(app, "gradle.lockfile"), lock("1.0.0"));
  await mkdir(path.join(app, "app", "sub"), { recursive: true });
  for (const project of [path.join(app, "app"), path.join(app, "app", "sub")]) {
    await writeFile(path.join(project, "build.gradle.kts"), APP_BUILD);
    await writeFile(path.join(project, "gradle.lockfile"), lock("1.0.0"));
  }
  const moved = await gradleAdapter.bump(context(fakeGradle({ app, copy, calls, envs, defaultHome, published: ["com.example:library:1.1.0"] })));
  assert.deepEqual(moved.bumped, [{ package: "com.example:library", from: "1.0.0", to: "1.1.0" }], moved.lines.join("\n"));
  for (const project of [app, path.join(app, "app"), path.join(app, "app", "sub")]) {
    assert.equal(await readFile(path.join(project, "gradle.lockfile"), "utf8"), lock("1.1.0"), path.relative(app, project) || "the root project");
  }
  assert.equal(gradleRuns(calls).at(-1).includes(path.join(app, INIT)), false, "the lockfiles are written without the composite");
});

// The lock run applies the published check's init script too, without its property: a build that realizes every task as
// it configures used to fail there, and Save said Gradle could not rewrite gradle.lockfile.
test("gradle: bump rewrites the lockfiles of a build that realizes every task as it configures", async t => {
  const { app, copy, calls, envs, defaultHome, context } = await fixture(t);
  await writeFile(path.join(app, "build.gradle.kts"), `tasks.all {}\n${APP_BUILD}`);
  await writeFile(path.join(app, "gradle.lockfile"), "com.example:library:1.0.0=runtimeClasspath\nempty=\n");
  const moved = await gradleAdapter.bump(context(fakeGradle({ app, copy, calls, envs, defaultHome, published: ["com.example:library:1.1.0"] })));
  assert.deepEqual(moved.bumped, [{ package: "com.example:library", from: "1.0.0", to: "1.1.0" }], moved.lines.join("\n"));
  assert.equal(await readFile(path.join(app, "gradle.lockfile"), "utf8"), "com.example:library:1.1.0=runtimeClasspath\nempty=\n");
});

test("gradle: a default home that is itself a link is read where it leads", async t => {
  const { app, copy, calls, defaultHome, step } = await fixture(t);
  const linked = path.join(path.dirname(defaultHome), "linked-gradle");
  await symlink(defaultHome, linked);
  const applied = await step("apply", fakeGradle({ app, copy, calls, defaultHome: linked }));
  assert.equal(applied.ok, true, applied.error);
  assert.equal(await readlink(path.join(app, HOME, "gradle.properties")), path.join(linked, "gradle.properties"));
  assert.equal(await readlink(path.join(app, HOME, "init.d", "mirror.init.gradle.kts")), path.join(linked, "init.d", "mirror.init.gradle.kts"));
});

test("gradle: bump writes no build script that is a link out of the session's source, even one swapped in after it was read", async t => {
  const { app, copy, calls, envs, defaultHome, context } = await fixture(t);
  const outside = path.join(path.dirname(defaultHome), "outside.gradle.kts");
  await writeFile(outside, APP_BUILD);
  const runner = fakeGradle({ app, copy, calls, envs, defaultHome, published: ["com.example:library:1.1.0"] });
  let tried = false;
  let swapped = false;
  // The session swaps its build script for a link while a command of the bump runs.
  const swapping = async (request) => {
    if (request.command === "sh" && !tried) {
      tried = true;
      await rm(path.join(app, "build.gradle.kts"));
      await symlink(outside, path.join(app, "build.gradle.kts"));
      swapped = true;
    }
    return runner(request);
  };
  const refused = await gradleAdapter.bump(context(swapping)).catch(error => error);
  assert.equal(swapped, true);
  // The bump reached the write and refused the linked build script there, rather than stopping before it.
  assert.equal(refused?.code, "vibe64_path_outside_root", refused?.lines?.join("\n") ?? String(refused));
  assert.equal((await lstat(path.join(app, "build.gradle.kts"))).isSymbolicLink(), true);
  assert.equal(await readFile(outside, "utf8"), APP_BUILD);
});
