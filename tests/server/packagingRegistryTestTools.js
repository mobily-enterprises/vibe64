// Throwaway registries for the publishing integration tests: a Verdaccio npm
// registry and a pypiserver Python index, each on a free loopback port with its
// storage in a temp folder, stopped and removed when the test ends. The tools
// themselves are installed once into the checkout's own cache (never system-wide,
// nor in a run's home, which each run makes anew), each install into a folder of
// its own that a pointer names once it is ready (preparedTool).
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { portBelowEphemeralRange } from "../fixtures/portBelowEphemeralRange.js";
import { stopProcessGroup } from "../fixtures/processGroupMembers.js";

const run = promisify(execFile);
const TEST_TOOLS_ROOT = fileURLToPath(new URL("../../node_modules/.cache/vibe64-test-tools", import.meta.url));
const VERDACCIO_VERSION = "6.1.6";
const PYTHON_PACKAGES = ["pypiserver[passlib]==2.3.2", "twine==6.1.0", "build==1.2.2.post1", "setuptools==80.9.0", "wheel==0.45.1"];
const exists = (file) => stat(file).then(() => true, () => false);
// The developer's own Git settings (a signing key, template hooks, a hooks path) never reach a test's repositories.
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const runGit = (args) => run("git", args, { env: GIT_ENV });

async function temporaryFolder(t, prefix) {
  const folder = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

// Starts a server in its own process group and stops the whole group at teardown.
async function startServer(t, { command, args, cwd, env = process.env, url, label }) {
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output = (output + chunk).slice(-8000); });
  child.stderr.on("data", (chunk) => { output = (output + chunk).slice(-8000); });
  const stop = () => stopProcessGroup(child, { graceMs: 5000 });
  t.after(stop);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw Object.assign(new Error(`${label} exited early:\n${output}`), { exitedEarly: true });
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.status < 500) return { stop, output: () => output };
    } catch { /* not listening yet */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await stop();
  throw new Error(`${label} did not start:\n${output}`);
}

// A port picked free can be taken by another test file before the server binds it, and the server then exits at once:
// start it again on a new port, a few times.
async function startOnFreePort(start) {
  let failure;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const port = await portBelowEphemeralRange();
    try {
      return await start(port);
    } catch (error) {
      if (!error.exitedEarly) throw error;
      failure = error;
    }
  }
  throw failure;
}

// Only one run at a time decides which install the pointer names: the lock is held for that alone, never for an install.
// A lock older than this was left by a run stopped while it held it.
const POINTER_LOCK_STALE_MS = 10_000;
// An install nothing names is removed once it is older than any install takes, so one under way is never touched.
const UNNAMED_INSTALL_STALE_MS = 24 * 60 * 60 * 1000;

async function withPointerLock(pointer, work) {
  const lock = `${pointer}.lock`;
  for (;;) {
    try {
      await writeFile(lock, `${process.pid}\n`, { flag: "wx" });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const held = await stat(lock).then((stats) => Date.now() - stats.mtimeMs, () => 0);
      if (held > POINTER_LOCK_STALE_MS) await rm(lock, { force: true });
      else await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { force: true });
  }
}

const escapedPattern = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Removes what of a tool nothing names: the folder the layout before the pointer kept (named as the tool is), and its
 * installs other than `named` older than UNNAMED_INSTALL_STALE_MS (one stopped too hard to remove itself).
 */
async function removeUnnamedInstalls(toolsRoot, name, named) {
  const install = new RegExp(`^${escapedPattern(name)}-[0-9a-f]{12}$`, "u");
  for (const entry of await readdir(toolsRoot)) {
    if (entry === named || (entry !== name && !install.test(entry))) continue;
    const folder = path.join(toolsRoot, entry);
    const age = await stat(folder).then((stats) => Date.now() - stats.mtimeMs, () => 0);
    if (entry === name || age > UNNAMED_INSTALL_STALE_MS) await rm(folder, { recursive: true, force: true });
  }
}

/**
 * A tool installed once into the tools folder: each install goes into a folder of its own, and a pointer file
 * (`<name>.current`), replaced by rename once the install is proven ready, names the folder runs use. An install
 * stopped half way (a venv whose python exists but whose pip never ran) is removed, never used; two runs installing at
 * once each finish their own, and the second to finish uses the first's and removes its own, which nothing named; a
 * tool that stopped being ready is installed again, and the install it replaced is removed. What nothing names is
 * removed (removeUnnamedInstalls), so the tools folder holds one install of each tool.
 * @param {string} toolsRoot
 * @param {string} name
 * @param {{ ready: (folder: string) => Promise<boolean>, install: (folder: string) => Promise<void> }} tool
 * @returns {Promise<string>} the ready tool's folder
 */
async function preparedTool(toolsRoot, name, { ready, install }) {
  const pointer = path.join(toolsRoot, `${name}.current`);
  const namedFolder = async () => {
    const named = (await readFile(pointer, "utf8").catch(() => "")).trim();
    return /^[\w.-]+$/u.test(named) ? named : "";
  };
  const named = await namedFolder();
  if (named && await ready(path.join(toolsRoot, named))) {
    await removeUnnamedInstalls(toolsRoot, name, named);
    return path.join(toolsRoot, named);
  }
  const folderName = `${name}-${randomBytes(6).toString("hex")}`;
  const folder = path.join(toolsRoot, folderName);
  await mkdir(folder, { recursive: true });
  try {
    await install(folder);
    if (!await ready(folder)) throw new Error(`${name} was installed but is not ready.`);
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
  const chosen = await withPointerLock(pointer, async () => {
    const now = await namedFolder();
    if (now && now !== named && await ready(path.join(toolsRoot, now))) return now;
    const next = `${pointer}.${randomBytes(6).toString("hex")}`;
    await writeFile(next, `${folderName}\n`);
    await rename(next, pointer);
    // The install it replaces stopped being ready, so no run uses it.
    if (now) await rm(path.join(toolsRoot, now), { recursive: true, force: true });
    return folderName;
  });
  if (chosen !== folderName) await rm(folder, { recursive: true, force: true });
  await removeUnnamedInstalls(toolsRoot, name, chosen);
  return path.join(toolsRoot, chosen);
}

const verdaccioIn = (folder) => path.join(folder, "node_modules", ".bin", "verdaccio");

const VERDACCIO_TOOL = {
  name: `verdaccio-${VERDACCIO_VERSION}`,
  host: "https://registry.npmjs.org/",
  ready: (candidate) => exists(verdaccioIn(candidate)),
  async install(candidate) {
    await writeFile(path.join(candidate, "package.json"), "{\"private\":true}\n");
    // The npm running these tests: on a managed host the `npm` first on PATH
    // is a guard that refuses commands which declared no runtime.
    if (!process.env.npm_execpath) throw new Error("Run this test through npm test so its npm entry point is supplied.");
    await run(process.execPath, [process.env.npm_execpath, "install", "--no-audit", "--no-fund", "--loglevel=error", `verdaccio@${VERDACCIO_VERSION}`], { cwd: candidate, timeout: 300_000 });
  }
};

async function verdaccioBinary() {
  const { name, ready, install } = VERDACCIO_TOOL;
  return verdaccioIn(await preparedTool(TEST_TOOLS_ROOT, name, { ready, install }));
}

// A Verdaccio registry with no uplinks; returns its URL and a signed-in user's token.
async function startVerdaccio(t) {
  const binary = await verdaccioBinary();
  const root = await temporaryFolder(t, "vibe64-verdaccio-");
  const config = path.join(root, "config.yaml");
  await writeFile(config, [
    `storage: ${path.join(root, "storage")}`,
    "auth:",
    "  htpasswd:",
    `    file: ${path.join(root, "htpasswd")}`,
    "    max_users: 10",
    "uplinks: {}",
    "packages:",
    "  '**':",
    "    access: $all",
    "    publish: $authenticated",
    "log: { type: stdout, format: pretty, level: warn }",
    ""
  ].join("\n"));
  const { url } = await startOnFreePort(async (port) => {
    const url = `http://127.0.0.1:${port}/`;
    await startServer(t, {
      command: binary,
      args: ["--config", config, "--listen", `127.0.0.1:${port}`],
      cwd: root,
      url: `${url}-/ping`,
      label: "Verdaccio"
    });
    return { url };
  });
  const name = "canary";
  const response = await fetch(new URL(`-/user/org.couchdb.user:${name}`, url), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, password: randomBytes(12).toString("hex") })
  });
  const body = await response.json();
  if (!response.ok || typeof body.token !== "string") throw new Error(`Verdaccio refused the test user (${response.status}).`);
  return { url, user: name, token: body.token };
}

const pythonIn = (folder) => path.join(folder, "bin", "python");
const PYTHON_TOOL = {
  name: "python-registry",
  host: "https://pypi.org/simple/",
  ready: (candidate) => run(pythonIn(candidate), ["-c", "import pypiserver, twine, build, passlib"], { timeout: 60_000 }).then(() => true, () => false),
  // The standard library's venv and pip, so CI needs no extra Python tooling. The venv is made where it stays: a
  // venv's scripts name its folder, so it is never moved.
  async install(candidate) {
    await run("python3", ["-m", "venv", candidate], { timeout: 120_000 });
    await run(pythonIn(candidate), ["-m", "pip", "install", "-q", ...PYTHON_PACKAGES], { timeout: 300_000 });
  }
};

async function pythonTools() {
  const { name, ready, install } = PYTHON_TOOL;
  const root = await preparedTool(TEST_TOOLS_ROOT, name, { ready, install });
  return { python: pythonIn(root), bin: path.join(root, "bin") };
}

/**
 * Why a registry integration test cannot run here, or false. Its registry's tools are installed once from the real npm
 * or PyPI registry into the checkout's cache; a run that has them installed needs no network, and one that has not,
 * and cannot reach that registry (outbound network refused), skips these tests instead of failing in an install.
 * Vibe64 Verify's server tests (.github/workflows/jskit-verify.yml) run them, with network, on every push.
 * @param {"verdaccio" | "python"} kind
 */
async function registryToolsSkip(kind) {
  const tool = kind === "verdaccio" ? VERDACCIO_TOOL : PYTHON_TOOL;
  const named = (await readFile(path.join(TEST_TOOLS_ROOT, `${tool.name}.current`), "utf8").catch(() => "")).trim();
  if (/^[\w.-]+$/u.test(named) && await tool.ready(path.join(TEST_TOOLS_ROOT, named))) return false;
  const reachable = await fetch(tool.host, { method: "HEAD", signal: AbortSignal.timeout(5000) }).then(() => true, () => false);
  if (reachable) return false;
  return `its registry tools are not installed in ${TEST_TOOLS_ROOT} and installing them needs ${tool.host}, which this run cannot reach; ` +
    "Vibe64 Verify's server tests (public/.github/workflows/jskit-verify.yml) run it with network";
}

// A pypiserver index that accepts uploads from one user with a random password.
async function startPypiServer(t) {
  const tools = await pythonTools();
  const root = await temporaryFolder(t, "vibe64-pypiserver-");
  const packages = path.join(root, "packages");
  await mkdir(packages);
  const password = randomBytes(12).toString("hex");
  const htpasswd = path.join(root, "htpasswd");
  // The password reaches passlib through a private file, never argv.
  const secretFile = path.join(root, "password");
  await writeFile(secretFile, password, { mode: 0o600 });
  await run(tools.python, ["-c", [
    "import sys",
    "from passlib.apache import HtpasswdFile",
    "h = HtpasswdFile(sys.argv[1], new=True)",
    "h.set_password('canary', open(sys.argv[2]).read())",
    "h.save()"
  ].join("\n"), htpasswd, secretFile], { timeout: 30_000 });
  await rm(secretFile);
  // --disable-fallback: a project the index does not hold is a 404, never a redirect to public PyPI.
  const url = await startOnFreePort(async (port) => {
    const url = `http://127.0.0.1:${port}/`;
    await startServer(t, {
      command: tools.python,
      args: ["-m", "pypiserver", "run", "-i", "127.0.0.1", "-p", String(port), "-a", "update", "-P", htpasswd, "--hash-algo", "sha256", "--disable-fallback", packages],
      cwd: root,
      url: `${url}simple/`,
      label: "pypiserver"
    });
    return url;
  });
  return { url, index: `${url}simple/`, user: "canary", password, tools };
}

// A Git repository with the given files committed; returns its root and commit.
async function gitProject(t, files) {
  const root = await temporaryFolder(t, "vibe64-publish-project-");
  await runGit(["init", "-q", "-b", "main", root]);
  return { root, ...await commitFiles(root, files, "Initial project") };
}

async function commitFiles(root, files, message) {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  await runGit(["-C", root, "add", "-A"]);
  await runGit(["-C", root, "-c", "user.name=Canary", "-c", "user.email=canary@example.invalid", "commit", "-q", "-m", message]);
  const { stdout } = await runGit(["-C", root, "rev-parse", "HEAD"]);
  return { commit: stdout.trim() };
}

export { commitFiles, gitProject, preparedTool, registryToolsSkip, startPypiServer, startVerdaccio, temporaryFolder, TEST_TOOLS_ROOT };
