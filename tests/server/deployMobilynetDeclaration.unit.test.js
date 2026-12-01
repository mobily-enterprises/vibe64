import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import {
  appPackage,
  healthPathProblem,
  needFieldOf,
  machineFeaturesOf,
  packagesProblem,
  unsupportedRuntimes,
  unsupportedSandboxAllowances
} from "../../packages/vibe64-deploy/src/adapters/mobilynet/declaration.js";
import { CATALOGUE } from "../../packages/vibe64-deploy/src/adapters/mobilynet/standIn/catalogue.js";

// The package Vibe64 hands mobilynet for an app: its mobilynet.json in mobilynet's build model, and its build, service
// and profile scripts, run here by bash as mobilynet would run them, with the environment it gives every process.
const exec = promisify(execFile);

const SHOP = Object.freeze({
  name: "shop",
  login: "shop",
  port: 3000,
  healthPath: "/api/health",
  runtimes: ["node26"],
  settings: { PORT: { type: "string", secret: false, required: true } },
  steps: {
    prepare: { command: "npm ci --include=dev", label: "Install dependencies" },
    build: { command: "npm run build", label: "Build" },
    migrate: { command: "npm run db:migrate", label: "Migrate database" },
    serve: { command: "npm start", label: "Start", defaults: { NODE_ENV: "production", LOG_LEVEL: "info" } }
  }
});

// The migrate task's command: mobilynet runs a release task as the app's login, with the app's environment.
const MIGRATE_TASK = "bash vibe64-app/migrate-web.sh";

test("an app's mobilynet.json is built by its build block, has no start, its check runs no file of the app's as root, and its migrate task and profile are the app's own", () => {
  assert.deepEqual(appPackage(SHOP).declaration, {
    name: "shop",
    requiredPackages: ["bash", "coreutils", "curl", "nodejs_26", "corepack"],
    build: { command: "bash vibe64-app/build.sh", cache: ["~/.npm"], output: ["."] },
    services: [{ name: "web", command: "bash vibe64-app/serve-web.sh", user: "shop", port: 3000, healthPath: "/api/health" }],
    check: "curl --fail --silent --show-error --output /dev/null --retry 30 --retry-delay 3 --retry-all-errors "
      + "--retry-max-time 100 --max-time 10 http://127.0.0.1:3000/api/health",
    logins: [{ name: "shop" }],
    // The instance facts are settings the release gives a value: mobilynet's own facts by Vibe64's names, and the
    // login's work folder.
    settings: {
      PORT: { type: "string", secret: false, required: true },
      // Serve's defaults, the value while the service is given none.
      NODE_ENV: { type: "string", default: "production" },
      LOG_LEVEL: { type: "string", default: "info" },
      V64_INSTANCE_ID: { type: "string", value: { mobilynet: "hostname" } },
      V64_PRIVATE_ADDRESS: { type: "string", value: { mobilynet: "privateAddress" } },
      V64_WORK_DIR: { type: "string", value: "/srv/shop" }
    },
    tasks: { migrate: { command: MIGRATE_TASK } },
    profile: "vibe64-app/profile"
  });
  // A service reached at each instance has its own address too, mobilynet's internal URL of the instance; a service's
  // `- Setting` lines are values its release fixes.
  const reached = appPackage({ ...SHOP, reached: "each", serviceSettings: { SHOP_MODE: "agent", SHOP_QUOTE: "it's $HOME" } }).declaration.settings;
  assert.deepEqual(reached.V64_INSTANCE_URL, { type: "string", value: { mobilynet: "internalUrl" } });
  assert.deepEqual([reached.SHOP_MODE, reached.SHOP_QUOTE], [{ type: "string", value: "agent" }, { type: "string", value: "it's $HOME" }]);
  assert.equal("V64_INSTANCE_URL" in appPackage(SHOP).declaration.settings, false, "a service reached at any instance has no address of its own");
  // A default never stands for a name the release declares, fixes or a need's link fills: each name has one writer.
  const crowded = appPackage({
    ...SHOP,
    serviceSettings: { SHOP_MODE: "agent" },
    needs: [{ interface: "postgresql", as: "V64_DATABASE", settings: { host: "DB_HOST" } }],
    steps: { ...SHOP.steps, serve: { ...SHOP.steps.serve, defaults: { PORT: "1", SHOP_MODE: "web", V64_WORK_DIR: "/tmp", DB_HOST: "localhost", LOG_LEVEL: "debug" } } }
  }).declaration.settings;
  assert.deepEqual([crowded.PORT, crowded.SHOP_MODE, crowded.V64_WORK_DIR, crowded.LOG_LEVEL], [
    { type: "string", secret: false, required: true }, { type: "string", value: "agent" }, { type: "string", value: "/srv/shop" }, { type: "string", default: "debug" }
  ]);
  assert.equal("DB_HOST" in crowded, false, "a need's name is its link's alone");
  assert.deepEqual(unsupportedRuntimes(["node26", "playwright", "python"]), ["playwright"]);
  assert.equal(healthPathProblem("/api/health"), "");
  for (const refused of ["api/health", "/health?full=1", "/a b", `/${"a".repeat(200)}`]) assert.notEqual(healthPathProblem(refused), "", refused);
});

test("a service reached at each instance is refused a package without a port, naming it: mobilynet gives an instance its own address only from its release's port", () => {
  const ADDRESS_WORDS = "Service web is reached at each instance, so its release must declare the port it listens on: mobilynet gives each "
    + "instance its own address (V64_INSTANCE_URL) only from that port, and without one the service would start with none. Give its "
    + "package the service's port (servicePackages gives every service SERVICE_PORT).";
  for (const port of [undefined, null, 0]) {
    assert.throws(() => appPackage({ ...SHOP, port, reached: "each" }), (error) => {
      assert.deepEqual([error.code, error.status, error.message], ["vibe64_production_instance_address_missing", 422, ADDRESS_WORDS]);
      return true;
    }, String(port));
  }
  assert.equal(appPackage({ ...SHOP, reached: "each" }).declaration.services[0].port, 3000, "with its port it is taken");
});

test("a Deployment's own packages go on top of the base's and the runtime's, and its sandbox allowances become the machine features they need", () => {
  const { declaration } = appPackage({
    ...SHOP,
    packages: ["git", "gnutar", "jq", "python313Packages.pip", "gcc-unwrapped^lib"],
    sandboxAllowances: ["fuse", "gvisor"]
  });
  // Each once, in order: the base's, the runtime's, then the Deployment's.
  assert.deepEqual(declaration.requiredPackages, ["bash", "coreutils", "curl", "nodejs_26", "corepack", "git", "gnutar", "jq",
    "python313Packages.pip", "gcc-unwrapped^lib"]);
  assert.deepEqual(declaration.machineFeatures, ["fuse", "userns"]);
  assert.deepEqual(appPackage({ ...SHOP, sandboxAllowances: ["gvisor"] }).declaration.machineFeatures, ["userns"]);
  assert.equal("machineFeatures" in appPackage(SHOP).declaration, false, "no allowance, no machine feature");
  assert.deepEqual(machineFeaturesOf(["gvisor", "fuse", "gvisor"]), ["fuse", "userns"]);
  assert.deepEqual(unsupportedSandboxAllowances(["gvisor", "docker"]), ["docker"]);

  // A name mobilynet doesn't take as a package's is refused, naming it; so is more than a machine takes.
  assert.equal(packagesProblem(["git", "hunspellDicts.en_GB-ise", "gcc-unwrapped^lib"], ["node26"]), "");
  assert.match(packagesProblem(["git", "not a package", "gcc^lib^dev"], ["node26"]),
    /^"not a package", "gcc\^lib\^dev" aren't packages' names: give each as nixpkgs names it/u);
  assert.match(packagesProblem(["../git"], []), /^"\.\.\/git" isn't a package's name/u);
  const many = Array.from({ length: 196 }, (_, at) => `package${at}`);
  assert.equal(packagesProblem(many.slice(0, 195), ["node26"]), "");
  assert.match(packagesProblem(many, ["node26"]), /that is 201 packages, and mobilynet takes at most 200\./u);
});

test("the build script runs Prepare then Build, the service only Serve in the work folder with the environment mobilynet gives it, and the profile makes the sign-in folder", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-published-app-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Each step writes what it saw.
  const record = (role) => ({ command: `printf '%s %s %s %s\\n' ${role} "\${NODE_ENV-unset}" "\${WEIRD-unset}" "$(basename "$PWD")" >> ${root}/steps` });
  const { scripts } = appPackage({
    ...SHOP,
    workdir: "app",
    steps: { prepare: record("prepare"), build: record("build"), migrate: record("migrate"), serve: { ...record("serve"), defaults: SHOP.steps.serve.defaults } }
  });
  await mkdir(path.join(root, "release/app"), { recursive: true });
  for (const [file, text] of Object.entries(scripts)) {
    await mkdir(path.dirname(path.join(root, "release", file)), { recursive: true });
    await writeFile(path.join(root, "release", file), text);
  }
  const run = (file, env = {}) => exec("bash", [file], { cwd: path.join(root, "release"), env: { PATH: process.env.PATH, ...env } });

  await run("vibe64-app/build.sh");
  assert.equal(await readFile(path.join(root, "steps"), "utf8"), "prepare unset unset app\nbuild unset unset app\n");
  await rm(path.join(root, "steps"));
  // mobilynet gives the service its settings, Serve's defaults among them, as its environment: the script reads none
  // and sets none, so quotes and $ stay as they are. It serves in the work folder, and never migrates.
  await run("vibe64-app/serve-web.sh", { NODE_ENV: "staging", WEIRD: "it's $HOME `x`" });
  assert.equal(await readFile(path.join(root, "steps"), "utf8"), "serve staging it's $HOME `x` app\n");
  assert.equal(scripts["vibe64-app/serve-web.sh"], [
    "#!/usr/bin/env bash",
    "# Made by Vibe64: the app's service web, with the settings mobilynet gives every process of the app as its environment. "
      + "It serves; the release's migrate task migrates, once per Deploy.",
    "set -euo pipefail",
    "cd -- 'app'",
    `printf '%s %s %s %s\\n' serve "\${NODE_ENV-unset}" "\${WEIRD-unset}" "$(basename "$PWD")" >> ${root}/steps`,
    ""
  ].join("\n"));
  for (const text of Object.values(scripts)) assert.doesNotMatch(text, /jq|settings\.json|_mobilynet|LOG_LEVEL/u, "no script reads or sets a setting");

  // The profile, which bash reads before each of the app's own processes: the app's folder is read-only, so sign-ins
  // kept in files live where AUTH_LOCAL_STORE_DIR says, in the login's home; without it, it makes nothing.
  const signIns = path.join(root, "home/auth");
  const profiled = (env) => exec("bash", ["-c", "set -euo pipefail; source vibe64-app/profile"], { cwd: path.join(root, "release"), env: { PATH: process.env.PATH, ...env } });
  await profiled({});
  await assert.rejects(readdir(path.join(root, "home")), { code: "ENOENT" });
  await profiled({ AUTH_LOCAL_STORE_DIR: signIns });
  assert.deepEqual(await readdir(signIns), [], "the sign-in folder is made");
  assert.equal(scripts["vibe64-app/profile"].split("\n").filter((line) => line && !line.startsWith("#")).length, 1, "one line");
});

// An app's postgresql runtime gives it the PostgreSQL tools (psql, pg_dump, pg_restore) of the server Production links
// it to: the only PostgreSQL mobilynet's catalogue runs as a hosted service. pg_dump refuses a server newer than itself,
// and pg_restore a dump from a newer pg_dump.
test("an app that declares the postgresql runtime gets the PostgreSQL tools of the major mobilynet's catalogue runs", () => {
  const hosted = CATALOGUE.filter((app) => app.provides.interface === "postgresql");
  assert.deepEqual(hosted.map((app) => app.provides.version), ["18"]);
  const { declaration } = appPackage({ ...SHOP, runtimes: ["node26", "postgresql"] });
  assert.deepEqual(declaration.requiredPackages.filter((name) => name.startsWith("postgresql")), [`postgresql_${hosted[0].provides.version}`]);
});

test("a python app's build points the release's native modules at the libraries its runtime declares, and a node app's build is as before", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-python-app-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { declaration, scripts } = appPackage({
    ...SHOP,
    runtimes: ["python"],
    workdir: "app",
    steps: { prepare: { command: "touch prepared", label: "Install dependencies" }, serve: { command: ".venv/bin/python -m shop" } }
  });
  assert.deepEqual(declaration.requiredPackages, ["bash", "coreutils", "curl", "python313", "python313Packages.pip",
    "python313Packages.virtualenv", "gcc-unwrapped^lib", "zlib"]);
  assert.deepEqual(declaration.build, { packages: ["patchelf"], command: "bash vibe64-app/build.sh", cache: [], output: ["."] });

  // A release as Prepare leaves it, its venv beside the work folder. A stand-in patchelf answers --print-needed from a
  // file's first line ("ELF" and its NEEDED names), fails on any other file as on one that isn't ELF, and records each
  // --add-rpath.
  const release = path.join(root, "release");
  const site = path.join(release, ".venv/lib/python3.13/site-packages");
  const objects = {
    "numpy/_core/_multiarray_umath.cpython-313-x86_64-linux-gnu.so": "ELF libstdc++.so.6 libm.so.6 libc.so.6",
    "numpy.libs/libscipy_openblas64_-fdde5778.so": "ELF libm.so.6 libc.so.6",
    "scipy.libs/libgfortran-040039e1.so.5.0.0": "ELF libquadmath-96973f99.so.0.0.0 libz.so.1 libc.so.6",
    "scipy/_lib/_ccallback_c.cpython-313-x86_64-linux-gnu.so": "ELF libgcc_s.so.1 libc.so.6",
    "_cffi_backend.cpython-313-x86_64-linux-gnu.so": "ELF libc.so.6",
    "notes.so": "not ELF, but libstdc++.so.6",
    "numpy/_core/include/numpy/ndarraytypes.h": "ELF libstdc++.so.6"
  };
  for (const [file, text] of Object.entries(objects)) {
    await mkdir(path.dirname(path.join(site, file)), { recursive: true });
    await writeFile(path.join(site, file), `${text}\n`);
  }
  await symlink("numpy/_core/_multiarray_umath.cpython-313-x86_64-linux-gnu.so", path.join(site, "linked.so"));
  await mkdir(path.join(release, "app"), { recursive: true });
  for (const [file, text] of Object.entries(scripts)) {
    await mkdir(path.dirname(path.join(release, file)), { recursive: true });
    await writeFile(path.join(release, file), text);
  }
  const record = path.join(root, "rpaths");
  await mkdir(path.join(root, "bin"));
  await writeFile(path.join(root, "bin/patchelf"), [
    "#!/usr/bin/env bash",
    "case \"$1\" in",
    "  --print-needed) read -r first needed < \"$2\"; [ \"$first\" = ELF ] || exit 1; tr ' ' '\\n' <<< \"$needed\" ;;",
    `  --add-rpath) printf '%s %s\\n' "\${3#${release}/}" "$2" >> ${record} ;;`,
    "  *) exit 2 ;;",
    "esac",
    ""
  ].join("\n"), { mode: 0o755 });
  const { stdout } = await exec("bash", ["vibe64-app/build.sh"], { cwd: release, env: { PATH: `${path.join(root, "bin")}:${process.env.PATH}` } });
  assert.equal(stdout, "Prepare: Install dependencies\nPython: point native modules at the C++ runtime and zlib\n");
  assert.ok(await readFile(path.join(release, "app/prepared")).then(() => true), "Prepare ran in the work folder");
  // Only the shared objects that need one of the libraries, each once, the folders of the packages that hold them.
  const folders = "/nix/var/mobilynet/packages/gcc-unwrapped^lib/lib:/nix/var/mobilynet/packages/zlib/lib";
  assert.deepEqual((await readFile(record, "utf8")).trim().split("\n").sort(), [
    `.venv/lib/python3.13/site-packages/numpy/_core/_multiarray_umath.cpython-313-x86_64-linux-gnu.so ${folders}`,
    `.venv/lib/python3.13/site-packages/scipy.libs/libgfortran-040039e1.so.5.0.0 ${folders}`,
    `.venv/lib/python3.13/site-packages/scipy/_lib/_ccallback_c.cpython-313-x86_64-linux-gnu.so ${folders}`
  ]);
  // A find that fails (an unreadable folder) fails the build: read as the loop's < <( ), the objects it missed went
  // unpatched and the build passed.
  await writeFile(path.join(root, "bin/find"), "#!/usr/bin/env bash\nPATH=/usr/bin:/bin find \"$@\"\necho 'find: a folder: Permission denied' >&2\nexit 1\n", { mode: 0o755 });
  await assert.rejects(exec("bash", ["vibe64-app/build.sh"], { cwd: release, env: { PATH: `${path.join(root, "bin")}:${process.env.PATH}` } }),
    (error) => error.code === 1 && error.stderr.includes("Permission denied"));

  // A node app's declaration and build are what they were: no build packages, no step.
  const node = appPackage(SHOP);
  assert.equal("packages" in node.declaration.build, false);
  assert.equal(node.scripts["vibe64-app/build.sh"], [
    "#!/usr/bin/env bash",
    "# Made by Vibe64: mobilynet's build VM runs this in the release's folder, which it then keeps as the app.",
    "set -euo pipefail",
    "printf '%s\\n' 'Prepare: Install dependencies'",
    "npm ci --include=dev",
    "printf '%s\\n' 'Build: Build'",
    "npm run build",
    ""
  ].join("\n"));
});

test("the release's migrate task runs its script as the app's login with the app's environment, then migrates in the work folder", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-published-app-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const record = (role) => ({ command: `printf '%s %s %s\\n' ${role} "\${NODE_ENV-unset}" "$(basename "$PWD")" >> ${root}/steps` });
  const { declaration, scripts } = appPackage({
    ...SHOP,
    workdir: "app",
    steps: { prepare: record("prepare"), build: record("build"), migrate: record("migrate"), serve: { ...record("serve"), defaults: SHOP.steps.serve.defaults } }
  });
  // mobilynet takes a release task as { command } alone, which it runs as the app's login.
  assert.deepEqual(declaration.tasks, { migrate: { command: MIGRATE_TASK } });
  assert.deepEqual(Object.keys(scripts).sort(), ["vibe64-app/build.sh", "vibe64-app/migrate-web.sh", "vibe64-app/profile", "vibe64-app/serve-web.sh"]);
  await mkdir(path.join(root, "release/app"), { recursive: true });
  for (const [file, text] of Object.entries(scripts)) {
    await mkdir(path.dirname(path.join(root, "release", file)), { recursive: true });
    await writeFile(path.join(root, "release", file), text);
  }
  const run = (file) => exec("bash", [file], { cwd: path.join(root, "release"), env: { PATH: process.env.PATH, NODE_ENV: "staging" } });
  await run("vibe64-app/serve-web.sh");
  assert.equal(await readFile(path.join(root, "steps"), "utf8"), "serve staging app\n", "the service migrates nothing");
  const migrated = await run("vibe64-app/migrate-web.sh");
  assert.equal(await readFile(path.join(root, "steps"), "utf8"), "serve staging app\nmigrate staging app\n");
  assert.equal(migrated.stdout, "Migrate: Migrate\n", "it names its step");

  // An app with no Migrate step has no task.
  assert.equal(appPackage({ ...SHOP, steps: { ...SHOP.steps, migrate: null } }).declaration.tasks, undefined);
});

test("each binding names the field of mobilynet's interface it is filled from, a URL the derived url, and a bucket's driver none, so an owner sees which field fills which name", () => {
  assert.deepEqual(
    ["host", "port", "database", "username", "password", "url", "sslmode"].map((semantic) => needFieldOf("postgresql", semantic)),
    ["host", "port", "database", "user", "password", "url", null]
  );
  assert.equal(needFieldOf("mysql", "username"), "user");
  assert.deepEqual(
    ["bucket", "region", "endpoint", "accessKeyId", "secretAccessKey", "driver"].map((semantic) => needFieldOf("bucket", semantic)),
    ["bucket", "region", "endpoint", "accessKeyId", "secretAccessKey", null]
  );
  assert.equal(needFieldOf("redis", "url"), "url");
  assert.equal(needFieldOf("mongodb", "host"), null, "a kind Production doesn't make has no fields");
});
