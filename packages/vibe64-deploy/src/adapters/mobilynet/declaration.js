// The mobilynet adapter's declaration: the package Vibe64 hands mobilynet for each build of an app, its mobilynet.json
// and the scripts it runs, in mobilynet's build model of 16 Nov 2026. Every service builds from the one archive (the
// saved commit with the shared build script and one serve script per service). Services built together (builds.js:
// the same health path and sandbox allowances) are one app at mobilynet, named after their lead, `<app>-<lead>`, whose
// one upload is that archive with its one declaration at the root: mobilynet builds a release once (its project, app
// and upload's bytes), so each service's App Service runs that app's version and none builds it again. A service built
// alone is its own app, `<app>-<service>`, as every service was before. mobilynet builds the release from source in a
// throwaway build VM by the declaration's `build` block, keeps the folder as the app's read-only output and runs the app
// as a service, as the app's own login.
//
// mobilynet gives every process of the app (a service, a release task, a run) its settings as its environment, through
// its base's mobilynet-env (its docs/stages/app-environment.md, design C): the release's own settings, its defaults
// and fixed values (releaseSettings.js), the names its needs' links fill (needs.js) and the service's. So no script of
// the release reads or sets a setting: `serve-<service>.sh` changes to the Stack's folder and runs Serve,
// `migrate-<service>.sh` runs Migrate, and the profile (`vibe64-app/profile`, which bash reads before each of the app's
// own processes) makes the folder AUTH_LOCAL_STORE_DIR names, as the app's folder is read-only.
//
// An App Service runs every service its release declares, and checks the first one's health path. So a shared build's
// declaration has one service, `app`, whose script runs the service the instance's App Service is: the engine brings
// each its V64_SERVICE and its `- Setting` lines (serviceValues.js), and `serve.sh` runs that service's own
// `serve-<service>.sh`. Its packages are the shared ones and every service's own; a setting one of its services
// requires and another doesn't is declared optional, and the engine checks each service's own (steps.js
// requiredWithoutValue). The migrate task runs `migrate.sh`, which picks the service's script alike.
//
// mobilynet runs `check` as root, and the build can write any file of the output, so check runs no file of the app's:
// it is `curl` asking the app's health path, a program on the machine's PATH. The release has no `start`. mobilynet
// runs a release task, and the app's own code, only as the app's login.
//
// Migrate is the release's `migrate` task (mobilynet's release tasks, its docs/stages/release-tasks.md, main 17340a6a):
// a refresh asked for it runs it once, on a temporary instance of the new release with the service's settings and
// links, after its build passed and before any instance starts, and fails with nothing rolled out when it fails. No
// serve script migrates, so an instance of any version may start on a database a later release migrated (a production
// Deploy, 23 Nov: an instance of the version before restarted with new settings, migrated as it started, and knex
// refused a database holding migrations its code lacked).
//
// A Deployment's machine setup script (`- Machine setup:`) is each declaration's `build.setup`: the archive carries it at
// its root as MACHINE_SETUP_FILE (package.js packArchive), and mobilynet runs it once per setup layer, as root, in the
// build VM before the build's command, keeping what it wrote to /opt, /usr and /etc read-only on every machine of the
// release (its docs/colleague-usage/setup-scripts.md and app-builds.md). A layer is the project's, base's, packages'
// and script's, so a service is built on its own layer once and reuses it until one of them changes.

import { SERVICE_SETTING, serviceAppName } from "../../builds.js";
import { MACHINE_SETUP_FILE, stackSettingsPerService, withRootFile } from "../../package.js";
import { outsideResources } from "../../sources.js";
import {
  MOBILYNET_INTERFACES, declarationNeeds, needAs, needFieldOf, resourceValues, unnamedNeedProblem
} from "./needs.js";
import { withProbeTask } from "./probeTask.js";
import { defaultSettings, factSettings, valueSettings } from "./releaseSettings.js";
import { SETTING_NAME, runtimeSets, shellReadOnly } from "./settingNames.js";

/**
 * Where in the release the app's scripts go: `build.sh` (the build VM runs it), `serve-<service>.sh` (a service) and
 * `migrate-<service>.sh` (that service's migrate task).
 */
const APP_SCRIPTS_FOLDER = "vibe64-app";
const BUILD_SCRIPT = `${APP_SCRIPTS_FOLDER}/build.sh`;
const DECLARATION_FILE = "mobilynet.json";
// The port every service listens on, which a service it reaches and the load balancer ask.
const SERVICE_PORT = 3000;
// mobilynet's own limits: app names (logins too) of at most 32 characters (builds.js APP_NAME_MAX), and the names an App
// Service's instances get. They get the names composed for the release they run (mobilynet's appEnvironment.js
// composedCount): the service's own values, the release's defaults and fixed values, and the names its needs' links
// fill, each once, at most as many as its region says now (`GET /v1/regions`, `serviceSettingsMax`): one fewer than
// the entries the region's hosts take for an instance's app, one of them mobilynet's own, so 199 where every host runs
// agent 2.9.0 or later and 49 while one runs an earlier agent, which takes 50. The adapter reads it
// (serviceSettingsMax), and the engine counts those names against it before anything changes; where mobilynet doesn't
// say, against SERVICE_SETTINGS_FALLBACK, what an earlier host holds. A release declares at most MAX_RELEASE_SETTINGS
// settings with the names its needs fill (mobilynet's MAX_SETTINGS). No name a service is given or a release declares
// or fills may be one mobilynet gives every process itself, bash holds read-only, or that isn't a setting's name
// (settingNames.js); mobilynet refuses each, and the engine refuses each first. V64_* names are Vibe64's own, which
// mobilynet leaves open and the engine keeps out of the Production Env (package.js envEntryProblem).
const SERVICE_SETTINGS_FALLBACK = 49;
const MAX_RELEASE_SETTINGS = 100;
// The Stack's runtimes by the runtime packs below; a runtime not here can't be declared.
const STACK_RUNTIME_PACKS = Object.freeze({
  composer: "composer", cpp: "cpp", git: "git", mariadb: "mariadb", nodejs: "node26", php: "php", playwright: "playwright",
  postgresql: "postgresql", python: "python"
});

// The nixpkgs packages of each runtime pack a Deployment can name (node26 for the Stack's nodejs), as mobilynet's base
// index names them. A pack not here can't be declared yet: playwright's browsers are not in the index. python's last two
// are the libraries its build points native modules at (PYTHON_LIBRARY_LINES).
const RUNTIME_PACKAGES = Object.freeze({
  composer: Object.freeze(["php84", "php84Packages.composer"]),
  cpp: Object.freeze(["binutils", "gcc", "clang", "lld", "cmake", "ninja", "gnumake", "pkg-config", "gdb", "lldb"]),
  git: Object.freeze(["git"]),
  mariadb: Object.freeze(["mariadb"]),
  node26: Object.freeze(["nodejs_26", "corepack"]),
  php: Object.freeze(["php84"]),
  postgresql: Object.freeze(["postgresql_18"]),
  python: Object.freeze(["python313", "python313Packages.pip", "python313Packages.virtualenv", "gcc-unwrapped^lib", "zlib"])
});
// The python runtime's last build step, with patchelf, which only the build VM gets (the build block's `packages`). The
// native modules of pip's manylinux wheels (numpy, pandas, scipy) need libstdc++.so.6, libgcc_s.so.1 and libz.so.1 from
// the system, and python313's loader searches no system folder, so `import numpy` fails with "libstdc++.so.6: cannot
// open shared object file". Each shared object of the release that needs one of them gets the folders of the packages
// that hold them (gcc-unwrapped^lib, zlib) added to its RUNPATH, after its own, as auditwheel points one at the
// libraries its wheel bundles. Those are the machine's paths, the same in the build VM, so a venv built in
// /home/build/src still loads them from the app's folder, /nix/var/mobilynet/apps/<app>. A copy of the interpreter made
// to load them could not do that: a venv links to its interpreter by the build's path. Nothing goes into the
// environment, so no child process sees the libraries.
// The shared objects are listed into a file first, so a find that fails stops the build: read as the loop's < <( ), the
// objects it missed went unpatched and the build passed. Kept: a file named like a shared object that patchelf cannot
// read (a linker script) needs nothing, and is skipped.
const PYTHON_LIBRARY_LINES = Object.freeze([
  "printf '%s\\n' 'Python: point native modules at the C++ runtime and zlib'",
  "vibe64_objects=\"$(mktemp)\"",
  "find \"$vibe64_release\" -type f \\( -name '*.so' -o -name '*.so.*' \\) -print0 > \"$vibe64_objects\"",
  "while IFS= read -r -d '' object; do",
  "  needed=\"$(patchelf --print-needed \"$object\" 2> /dev/null)\" || continue",
  "  if grep -qxE 'libstdc\\+\\+\\.so\\.6|libgcc_s\\.so\\.1|libz\\.so\\.1' <<< \"$needed\"; then",
  "    patchelf --add-rpath '/nix/var/mobilynet/packages/gcc-unwrapped^lib/lib:/nix/var/mobilynet/packages/zlib/lib' \"$object\"",
  "  fi",
  "done < \"$vibe64_objects\"",
  "rm -f -- \"$vibe64_objects\""
]);
// What every package needs for its own steps: bash runs the scripts and the profile, coreutils' mkdir makes the sign-in
// folder, curl is check.
const BASE_PACKAGES = Object.freeze(["bash", "coreutils", "curl"]);
// A package as mobilynet's declarations name one (its packageName.js): a nixpkgs attribute, or one output of it after ^.
// mobilynet resolves each against its base's index when it takes the release, and takes at most 200.
const PACKAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}(?:\^[A-Za-z_][A-Za-z0-9_-]{0,31})?$/u;
const MAX_PACKAGES = 200;
// The machine's kernel features (mobilynet's machineFeatures) each of a Deployment's `- Sandbox allows:` needs:
// gVisor's rootless runsc makes its own user namespace, and a FUSE mount needs /dev/fuse.
const SANDBOX_MACHINE_FEATURES = Object.freeze({ fuse: Object.freeze(["fuse"]), gvisor: Object.freeze(["userns"]) });
// The folders a runtime's builds keep for the next build of the same app, beside the Deployment's own (its `- Kept
// between builds:`), as the declaration's build cache: mobilynet's build VM starts with an empty home, puts back what
// the project's last build of the app left in those folders before the command, and keeps them again after it
// (mobilynet's metal/hostd/build-vm/mobilynet-build-run, cache-restore and cache-save), at most MAX_BUILD_CACHE.
const RUNTIME_CACHES = Object.freeze({ node26: Object.freeze(["~/.npm"]) });
const MAX_BUILD_CACHE = 10;
// The characters mobilynet takes in a command's words; the health path is one of check's.
const COMMAND_WORD = /^[A-Za-z0-9._,:=@+/-]+$/u;

/** The runtime packs no package can declare yet. @param {ReadonlyArray<string>} runtimes */
function unsupportedRuntimes(runtimes) {
  return runtimes.filter((runtime) => !Object.hasOwn(RUNTIME_PACKAGES, runtime));
}

/**
 * A Deployment's `- Runtimes:` read once, for its check and its build alike: the runtime packs a declaration is built
 * with (`packs`), and the Stack's runtimes no package can declare (`unsupported`, by the Stack's ids): one
 * STACK_RUNTIME_PACKS doesn't name, a pack's own name among them (node26, where the Stack's id is nodejs), or one whose
 * pack RUNTIME_PACKAGES lacks. A check that read a pack's name as itself passed a runtime the build then dropped.
 * @param {ReadonlyArray<string>} runtimeRequirements the Stack's runtimes
 */
function runtimePacksOf(runtimeRequirements) {
  const packOf = (runtime) => (Object.hasOwn(STACK_RUNTIME_PACKS, runtime) ? STACK_RUNTIME_PACKS[runtime] : null);
  const unsupported = runtimeRequirements.filter((runtime) => !packOf(runtime) || unsupportedRuntimes([packOf(runtime)]).length > 0);
  return { packs: [...new Set(runtimeRequirements.filter((runtime) => !unsupported.includes(runtime)).map(packOf))], unsupported };
}

/**
 * The packages a declaration requires: the base's, the runtimes' and the Deployment's own, each once.
 * @param {ReadonlyArray<string>} runtimes @param {ReadonlyArray<string>} [packages] @param {ReadonlyArray<string>} [base]
 *   what every package needs, BASE_PACKAGES unless a provider's needs more (an image's, image.js)
 */
function requiredPackagesOf(runtimes, packages = [], base = BASE_PACKAGES) {
  return [...new Set([...base, ...runtimes.flatMap((runtime) => RUNTIME_PACKAGES[runtime] ?? []), ...packages])];
}

/**
 * Why a Deployment's `- Packages:` can't be declared, or "": a name mobilynet doesn't take as a package's, or more
 * packages with the base's and the runtimes' than a machine takes. A name of the right form that the base's nixpkgs
 * lacks is mobilynet's refusal, when it takes the release.
 * @param {ReadonlyArray<string>} packages @param {ReadonlyArray<string>} runtimes
 */
function packagesProblem(packages, runtimes) {
  const wrong = packages.filter((name) => !PACKAGE_NAME.test(name));
  if (wrong.length > 0) {
    return `${wrong.map((name) => JSON.stringify(name)).join(", ")} ${wrong.length === 1 ? "isn't a package's name" : "aren't packages' names"}: `
      + "give each as nixpkgs names it, such as git or python313Packages.pip, or one output of it after ^, such as gcc-unwrapped^lib.";
  }
  const count = requiredPackagesOf(runtimes, packages).length;
  return count > MAX_PACKAGES
    ? `With those every app and its runtimes need, that is ${count} packages, and mobilynet takes at most ${MAX_PACKAGES}.`
    : "";
}

/**
 * The folders a build keeps for the next build of the same app: the runtimes', then the Deployment's own, each once.
 * @param {ReadonlyArray<string>} runtimes @param {ReadonlyArray<string>} [kept] the Deployment's `- Kept between builds:`
 */
function buildCacheOf(runtimes, kept = []) {
  return [...new Set([...runtimes.flatMap((runtime) => RUNTIME_CACHES[runtime] ?? []), ...kept])];
}

/** The kernel features a Deployment's sandbox allowances need, sorted. @param {ReadonlyArray<string>} allowances */
function machineFeaturesOf(allowances) {
  return [...new Set(allowances.flatMap((allowance) => SANDBOX_MACHINE_FEATURES[allowance] ?? []))].sort();
}

/** The sandbox allowances no machine feature stands for yet. @param {ReadonlyArray<string>} allowances */
function unsupportedSandboxAllowances(allowances) {
  return allowances.filter((allowance) => !Object.hasOwn(SANDBOX_MACHINE_FEATURES, allowance));
}

/** Why a health path can't be check's, or "". @param {string} healthPath */
function healthPathProblem(healthPath) {
  if (typeof healthPath === "string" && healthPath.startsWith("/") && healthPath.length <= 200 && COMMAND_WORD.test(healthPath)) {
    return "";
  }
  return `The health path ${JSON.stringify(healthPath)} must start with / and hold only letters, digits and . _ , : = @ + / -.`;
}

/** The home mobilynet makes for a declared login, where the app keeps its files. @param {string} login */
function appHome(login) {
  return `/home/${login}`;
}

/** A word as the shell reads it back, in single quotes. @param {string} text */
function shellWord(text) {
  return `'${String(text).replace(/'/gu, "'\\''")}'`;
}

/** An argument list as one shell command: plain words as they are, any other in single quotes. @param {string[]} argv */
function commandOf(argv) {
  return argv.map((word) => (COMMAND_WORD.test(word) ? word : shellWord(word))).join(" ");
}

/** The serve script of a service. @param {string} service */
function serveScriptOf(service) {
  return `${APP_SCRIPTS_FOLDER}/serve-${service}.sh`;
}

/** The migrate task's script of a service. @param {string} service */
function migrateScriptOf(service) {
  return `${APP_SCRIPTS_FOLDER}/migrate-${service}.sh`;
}

// The profile, which bash reads before each of the app's own processes (mobilynet's "profile"): the app's folder is
// read-only, so sign-ins kept in files live where AUTH_LOCAL_STORE_DIR says, in the login's home.
const PROFILE = `${APP_SCRIPTS_FOLDER}/profile`;
const PROFILE_TEXT = [
  "# Made by Vibe64: bash reads this before each of the app's own processes. The app's folder is read-only, so sign-ins",
  "# kept in files live where AUTH_LOCAL_STORE_DIR says.",
  "if [ -n \"${AUTH_LOCAL_STORE_DIR:-}\" ]; then mkdir -p -- \"$AUTH_LOCAL_STORE_DIR\"; fi",
  ""
].join("\n");
// A shared build's one service and its scripts, which run the instance's service's own (dispatchScript).
const SHARED_SERVICE = "app";
const SHARED_SERVE_SCRIPT = `${APP_SCRIPTS_FOLDER}/serve.sh`;
const SHARED_MIGRATE_SCRIPT = `${APP_SCRIPTS_FOLDER}/migrate.sh`;

/** The lines that print a step's name and run its command. @param {string} role @param {Step | null | undefined} step */
function stepLines(role, step) {
  if (!step?.command) return [];
  return [`printf '%s\\n' ${shellWord(`${role}: ${step.label || role}`)}`, step.command];
}

/**
 * An app's package: its mobilynet.json (`declaration`) and the scripts it names (`scripts`, each by its path in the
 * release). The build runs Prepare then Build, then, for the python runtime, points the release's native modules at the
 * libraries it declares (PYTHON_LIBRARY_LINES); the service runs Serve, as the app's login on `port`, and the release's
 * migrate task Migrate, each with the environment mobilynet gives it. Every step is a shell command, run in `workdir`.
 * The declaration's settings are the Stack's (`settings`), the instance facts, the service's `- Setting` lines as
 * values and Serve's defaults (releaseSettings.js). A service reached at each instance with no `port` is refused
 * (`vibe64_production_instance_address_missing`): mobilynet would give its instances no address of their own.
 * @param {object} app
 * @param {string} app.name the app's name on the mobilynet machine
 * @param {string} app.login the login its service runs as
 * @param {number} app.port
 * @param {string} app.healthPath
 * @param {ReadonlyArray<string>} app.runtimes runtime packs, each one RUNTIME_PACKAGES has
 * @param {Record<string, { type: string, secret: boolean, required: boolean, description?: string }>} app.settings
 * @param {string} [app.workdir] the folder of the release the steps run in
 * @param {{ prepare?: Step | null, build?: Step | null, migrate?: Step | null, serve: Step & { defaults?: Record<string, string> } }} app.steps
 * @param {Array<{ interface: string, as: string, settings: Record<string, string> }>} [app.needs] what the app needs a
 *   hosted service for, each naming the settings its link fills (declarationNeeds)
 * @param {ReadonlyArray<string>} [app.packages] the Deployment's own packages (`- Packages:`), on top of the base's and
 *   the runtimes', each a name packagesProblem takes
 * @param {ReadonlyArray<string>} [app.sandboxAllowances] the Deployment's `- Sandbox allows:`, declared as the machine
 *   features they need (machineFeatures), each one SANDBOX_MACHINE_FEATURES has
 * @param {ReadonlyArray<string>} [app.buildCache] the Deployment's `- Kept between builds:`, folders of the build's home
 *   kept with the runtimes' for the next build (buildCacheOf)
 * @param {boolean} [app.machineSetup] whether the Deployment names a machine setup script, which the declaration's
 *   build.setup then names at the archive's root (MACHINE_SETUP_FILE)
 * @param {string} [app.service] the service's id, which names its scripts
 * @param {"any" | "each"} [app.reached] how the services that reach it reach it: `each` instance gets V64_INSTANCE_URL
 * @param {Record<string, string>} [app.serviceSettings] its `- Setting` lines, which the release fixes
 * @typedef {{ command: string, label?: string }} Step
 */
function appPackage({
  name, login, port, healthPath, runtimes, settings, workdir = ".", steps, needs = [], packages = [], sandboxAllowances = [],
  buildCache = [], machineSetup = false, service = "web", reached = "any", serviceSettings = {}
}) {
  // mobilynet gives an instance its internal URL only from the port its release's service declares (its
  // appEnvironment.js factsOf), so without one V64_INSTANCE_URL would be left unset and the service start with no address.
  if (reached === "each" && !port) {
    throw declarationError({
      code: "vibe64_production_instance_address_missing",
      message: `Service ${service} is reached at each instance, so its release must declare the port it listens on: mobilynet gives each `
        + "instance its own address (V64_INSTANCE_URL) only from that port, and without one the service would start with none. Give its "
        + "package the service's port (servicePackages gives every service SERVICE_PORT)."
    });
  }
  const serveScript = serveScriptOf(service);
  // Migrate runs as the release's task, once per Deploy, never as an instance starts.
  const migrateScript = steps.migrate ? migrateScriptOf(service) : null;
  const machineFeatures = machineFeaturesOf(sandboxAllowances);
  const pythonLibraries = runtimes.includes("python");
  const given = { ...settings, ...factSettings(login, reached === "each"), ...valueSettings(serviceSettings) };
  const declaration = {
    name,
    requiredPackages: requiredPackagesOf(runtimes, packages),
    build: {
      ...(pythonLibraries ? { packages: ["patchelf"] } : {}),
      ...(machineSetup ? { setup: MACHINE_SETUP_FILE } : {}),
      command: `bash ${BUILD_SCRIPT}`,
      cache: buildCacheOf(runtimes, buildCache),
      output: ["."]
    },
    services: [{ name: service, command: `bash ${serveScript}`, user: login, port, healthPath }],
    // About 100 of the 110 seconds mobilynet gives check, asking again while the service starts.
    check: "curl --fail --silent --show-error --output /dev/null --retry 30 --retry-delay 3 --retry-all-errors "
      + `--retry-max-time 100 --max-time 10 http://127.0.0.1:${port}${healthPath}`,
    logins: [{ name: login }],
    settings: { ...given, ...defaultSettings(steps.serve.defaults ?? {}, given, needs) },
    ...(machineFeatures.length > 0 ? { machineFeatures } : {}),
    ...(needs.length > 0 ? { needs } : {}),
    ...(migrateScript ? { tasks: { migrate: { command: `bash ${migrateScript}` } } } : {}),
    profile: PROFILE
  };
  const intoWorkdir = workdir === "." ? [] : [`cd -- ${shellWord(workdir)}`];
  const build = [
    "#!/usr/bin/env bash",
    "# Made by Vibe64: mobilynet's build VM runs this in the release's folder, which it then keeps as the app.",
    "set -euo pipefail",
    // The whole release's modules, wherever the steps put them: a venv may sit beside the work folder.
    ...(pythonLibraries ? ["vibe64_release=\"$PWD\""] : []),
    ...intoWorkdir,
    ...stepLines("Prepare", steps.prepare),
    ...stepLines("Build", steps.build),
    ...(pythonLibraries ? PYTHON_LIBRARY_LINES : []),
    ""
  ];
  const serve = [
    "#!/usr/bin/env bash",
    `# Made by Vibe64: the app's service ${service}, with the settings mobilynet gives every process of the app as its `
      + "environment. It serves; the release's migrate task migrates, once per Deploy.",
    "set -euo pipefail",
    ...intoWorkdir,
    steps.serve.command,
    ""
  ];
  const scripts = { [BUILD_SCRIPT]: build.join("\n"), [PROFILE]: PROFILE_TEXT, [serveScript]: serve.join("\n") };
  if (migrateScript) {
    scripts[migrateScript] = [
      "#!/usr/bin/env bash",
      `# Made by Vibe64: the release's migrate task for service ${service}, run once by a Deploy on a temporary instance of `
        + "the new release, before any of its instances starts, as the app's login with the app's environment.",
      "set -euo pipefail",
      ...intoWorkdir,
      ...stepLines("Migrate", steps.migrate),
      ""
    ].join("\n");
  }
  return { declaration, scripts };
}

/** Names as a sentence lists them: `web`, `web and computers`, `a, b and c`. @param {string[]} names */
function namesList(names) {
  return [names.slice(0, -1).join(", "), names.at(-1)].filter(Boolean).join(" and ");
}

/** A refusal a caller shows as it is, with its code and HTTP status. */
function declarationError({ code, message }) {
  return Object.assign(new Error(message), { code, status: 422 });
}

/**
 * Why mobilynet can't give an app's processes a setting by this name, as the words that follow it, or "": a name it
 * gives every process itself, one bash holds read-only, or one that isn't a setting's name.
 * @param {string} name
 */
function reservedWhy(name) {
  const sets = runtimeSets(name);
  if (sets) return `, and mobilynet gives every process of the app ${sets === name ? "that name" : `every name starting ${sets}`} itself, so the app would lose it.`;
  if (shellReadOnly(name)) return ", which bash holds read-only in every process of the app, so mobilynet can't set it and the app would never start.";
  if (!SETTING_NAME.test(name)) return ", which isn't a setting's name at mobilynet: a letter, then up to 63 letters, digits and underscores.";
  return "";
}

/**
 * Why mobilynet can't take a package for these services, as `{ code, message }`, or null: a Deployment that isn't
 * ready, a runtime or sandbox allowance no package can declare yet, a health path check can't ask, packages mobilynet
 * can't take (a service's, or those of the services built together, which one declaration holds), a resource whose need would name no setting, a name a service would be given or a
 * release declares or fills that mobilynet gives every process itself, bash holds read-only or that isn't a setting's
 * name, a release declaring more than MAX_RELEASE_SETTINGS with its needs' names, or a service whose instances would
 * get more names than its region holds (releaseSettingsProblem). Each names the service and the fix.
 * @param {any} deployment the Stack's Deployment section as public Vibe64 inspected it (v2)
 * @param {Record<string, Record<string, object>>} [settings] each service's settings (package.js settingsPerService)
 * @param {{ needs: any, settingsMax?: number, defaults?: Record<string, string> }} [options] `needs` needsOfStack's
 *   needs, whose resources name the settings their links fill; `settingsMax` how many settings and secrets an App Service
 *   of the region holds now (the adapter's serviceSettingsMax), SERVICE_SETTINGS_FALLBACK when not given; `defaults` the
 *   Stack's Environment defaults, each a setting's default
 */
function servicePackagesProblem(deployment, settings = {}, { needs, settingsMax = SERVICE_SETTINGS_FALLBACK, defaults = {} } = {}) {
  if (deployment?.status !== "ready" || !Array.isArray(deployment.services) || deployment.services.length === 0) {
    return {
      code: "vibe64_app_package_deployment_unready",
      message: `Vibe64 makes mobilynet.json from the Stack's Deployment section, which isn't ready: ${deployment?.diagnostics?.[0]?.message || "the Stack has none."}`
    };
  }
  if (!Array.isArray(needs?.resources)) throw new TypeError("servicePackagesProblem reads the needs (needsOfStack): pass them as { needs }.");
  const unnamed = unnamedNeedProblem(needs);
  if (unnamed) return unnamed;
  const misnamed = Object.keys(defaults).find((name) => reservedWhy(name));
  if (misnamed) {
    return {
      code: "vibe64_production_setting_reserved",
      message: `genesis/stack.md's Environment gives ${misnamed} a default${reservedWhy(misnamed)} `
        + "Name it otherwise in genesis/stack.md (the coding agent can do this), Save, then deploy to production."
    };
  }
  const { packs: runtimes, unsupported } = runtimePacksOf(deployment.runtimeRequirements);
  if (unsupported.length > 0) {
    return {
      code: "vibe64_app_package_runtime_unsupported",
      message: `The Deployment needs ${unsupported.join(", ")}, which a mobilynet package can't declare yet. `
        + "Remove it from the Stack's - Runtimes: line, Save, then try again."
    };
  }
  const cache = buildCacheOf(runtimes, deployment.buildCache ?? []);
  if (cache.length > MAX_BUILD_CACHE) {
    return {
      code: "vibe64_app_package_build_cache_invalid",
      message: `A mobilynet build keeps at most ${MAX_BUILD_CACHE} folders between builds, its runtimes' among them `
        + `(${buildCacheOf(runtimes).join(", ")}), and the Deployment would keep ${cache.length}. Name fewer in genesis/stack.md's `
        + "- Kept between builds: (the coding agent can do this), Save, then deploy to production."
    };
  }
  for (const service of deployment.services) {
    const allowances = unsupportedSandboxAllowances(service.sandboxAllowances);
    if (allowances.length > 0) {
      return {
        code: "vibe64_app_package_sandbox_unsupported",
        message: `Service ${service.id}'s - Sandbox allows: names ${allowances.join(", ")}, which a mobilynet package can't declare yet. `
          + "Remove it from the service's - Sandbox allows: line in genesis/stack.md (the coding agent can do this), Save, then deploy to production."
      };
    }
    const health = healthPathProblem(service.readyWhen.path);
    if (health) return { code: "vibe64_app_package_health_path_invalid", message: `Service ${service.id}: ${health}` };
    const packages = packagesProblem([...deployment.packages, ...service.packages], runtimes);
    if (packages) {
      return {
        code: "vibe64_app_package_packages_invalid",
        message: `genesis/stack.md's Deployment - Packages: for service ${service.id} can't be declared: ${packages} Fix it in `
          + "genesis/stack.md (the coding agent can do this), Save, then deploy to production."
      };
    }
    const names = Object.keys(settings[service.id] ?? {});
    const reserved = names.find((name) => reservedWhy(name));
    if (reserved) {
      const stack = [...(deployment.generatedSecrets ?? []), deployment.setupCode, ...(service.reaches ?? []).map((reach) => reach.setting)];
      return {
        code: "vibe64_production_setting_reserved",
        message: `Service ${service.id} would be given ${reserved}${reservedWhy(reserved)} `
          + (stack.includes(reserved) ? "Name it otherwise in genesis/stack.md (the coding agent can do this), Save, then deploy to production."
            : `Save its value in the Production Env under another name and remove ${reserved}, then deploy to production.`)
      };
    }
  }
  for (const { services, declaration } of releasesOf("app", deployment, needs, defaults)) {
    // Services built together are one declaration holding all their packages, so each fitting alone isn't enough.
    const together = services.length > 1 ? packagesProblem(declaration.requiredPackages, []) : "";
    if (together) {
      return {
        code: "vibe64_app_package_packages_invalid",
        message: `genesis/stack.md's Deployment - Packages: for services ${namesList(services.map((service) => service.id))}, built together, `
          + `can't be declared: ${together} Fix it in genesis/stack.md (the coding agent can do this), Save, then deploy to production.`
      };
    }
    const problem = releaseSettingsProblem(services, declaration, settings, settingsMax);
    if (problem) return problem;
  }
  return null;
}

/**
 * The names one build's release gives, checked and counted as mobilynet does: each name it declares, its needs fill or
 * the engine brings a service of a shared build (its V64_SERVICE and its `- Setting` lines, serviceValues.js) must be
 * a name mobilynet sets; the release declares at most MAX_RELEASE_SETTINGS with its needs' names; and each service's
 * instances get its own names (the settings it is sent, with what it is brought), the release's defaults and values
 * and its needs' names, each once, at most `settingsMax`.
 */
function releaseSettingsProblem(services, declaration, settings, settingsMax) {
  const needNames = [...new Set((declaration.needs ?? []).flatMap((need) => Object.values(need.settings)))];
  const declared = Object.keys(declaration.settings);
  const broughtOf = (service) => (services.length > 1 ? [SERVICE_SETTING, ...Object.keys(service.settings ?? {})] : []);
  for (const service of services) {
    const misnamed = [...declared, ...needNames, ...broughtOf(service)].find((name) => reservedWhy(name));
    if (misnamed) {
      return {
        code: "vibe64_production_setting_reserved",
        message: `genesis/stack.md names ${misnamed} for the release of service ${service.id}${reservedWhy(misnamed)} `
          + "Name it otherwise in genesis/stack.md (the coding agent can do this), Save, then deploy to production."
      };
    }
  }
  if (declared.length + needNames.length > MAX_RELEASE_SETTINGS) {
    const ids = services.map((service) => service.id);
    return {
      code: "vibe64_app_package_too_many_settings",
      message: `mobilynet takes a release of at most ${MAX_RELEASE_SETTINGS} settings, the names its needs' links fill among them, and the release `
        + `of ${namesList(ids)} would have ${declared.length + needNames.length}: `
        + `${declared.length} it declares and ${needNames.length} its links fill. Give fewer Environment defaults in genesis/stack.md `
        + "(the coding agent can do this), Save, then deploy to production."
    };
  }
  const releaseGives = declared.filter((name) => Object.hasOwn(declaration.settings[name], "default") || Object.hasOwn(declaration.settings[name], "value"));
  for (const service of services) {
    const own = new Set([...Object.keys(settings[service.id] ?? {}), ...broughtOf(service)]);
    const given = releaseGives.filter((name) => !own.has(name));
    const linked = needNames.filter((name) => !own.has(name) && !given.includes(name));
    const count = own.size + given.length + linked.length;
    if (count > settingsMax) {
      return {
        code: "vibe64_production_too_many_settings",
        message: `mobilynet gives an App Service's instances at most ${settingsMax} settings and secrets in all, and service ${service.id} `
          + `would have ${count}: ${own.size} of its own, ${given.length} its release gives and ${linked.length} its links fill. `
          + "Remove Production Env entries it doesn't use, or give them only to the services that use them, then deploy to production."
      };
    }
  }
  return null;
}

/**
 * A shared build's dispatching script: it runs the script of the service the instance's App Service is, which its
 * V64_SERVICE names (the engine brings it), or stops naming why.
 * @param {string} role what it runs, for its comment @param {Record<string, string>} scripts each service's own script by its id
 */
function dispatchScript(role, scripts) {
  const known = Object.keys(scripts);
  return [
    "#!/usr/bin/env bash",
    `# Made by Vibe64: the release's ${role}, shared by its services (${known.join(", ")}). It runs the script of the `
      + `service this instance's App Service is, which its ${SERVICE_SETTING} setting names.`,
    "set -euo pipefail",
    `case "\${${SERVICE_SETTING}:-}" in`,
    ...Object.entries(scripts).map(([id, script]) => `  ${id}) exec bash ${script} ;;`),
    `  *) echo "${SERVICE_SETTING} is \\"\${${SERVICE_SETTING}:-}\\", and this release runs ${known.join(" or ")}: the deploy gives each App Service its own." >&2; exit 1 ;;`,
    "esac",
    ""
  ].join("\n");
}

/** A setting's flags across a build's services: secret where any says so, required only where every one requires it. */
function unionSettings(each) {
  const names = [...new Set(each.flatMap((settings) => Object.keys(settings)))];
  return Object.fromEntries(names.map((name) => [name, {
    type: "string",
    secret: each.some((settings) => settings[name]?.secret === true),
    required: each.every((settings) => settings[name]?.required === true)
  }]));
}

/**
 * mobilynet's package for each build of a Deployment: one declaration per build (builds.js; each need's service's
 * `builtWith`, its own when the needs don't say), named `<app>-<lead>` and run as a login of that name, which builds
 * from the shared build script; every service needs every resource. A build of one service runs its own serve script,
 * as every service did before; a shared build runs `serve.sh`, which runs the instance's service's own (dispatchScript),
 * and takes the packages and settings of all its services (unionSettings). A declaration declares only the settings
 * the Stack names for its services, with their types and required flags (package.js stackSettingsPerService), and a
 * need per resource, whose settings its link gives: never a Production Env entry, which mobilynet takes in a settings
 * replace as a setting or a secret the release doesn't declare. So a release is made of the code and the Stack alone,
 * and a change of the Env is a change of settings, never a new release or build. Refuses with servicePackagesProblem's
 * reason.
 * @param {object} options
 * @param {string} options.app the app's name (productionAppName)
 * @param {any} options.deployment the Stack's Deployment section as public Vibe64 inspected it (v2)
 * @param {object} options.needs needsOfStack's needs
 * @param {Record<string, Record<string, { secret: boolean, required: boolean }>>} options.settings each service's
 *   settings (package.js settingsPerService), counted against mobilynet's limit
 * @param {number} [options.settingsMax] how many settings and secrets an App Service of the region holds now (the
 *   adapter's serviceSettingsMax), SERVICE_SETTINGS_FALLBACK when not given
 * @param {Record<string, string>} [options.defaults] Serve's own defaults beside the runtime's (the Stack's Environment
 *   defaults), which a setting overrides
 * @returns {{ declarations: Record<string, object>, scripts: Record<string, string> }} `declarations` by service id,
 *   the services of one build sharing one declaration
 */
function servicePackages({ app, deployment, needs, settings, settingsMax, defaults = {} }) {
  const problem = servicePackagesProblem(deployment, settings, { needs, settingsMax, defaults });
  if (problem) throw declarationError(problem);
  const declarations = {};
  const scripts = {};
  for (const release of releasesOf(app, deployment, needs, defaults)) {
    Object.assign(scripts, release.scripts);
    for (const service of release.services) declarations[service.id] = release.declaration;
  }
  return { declarations, scripts };
}

/**
 * Each build's services, with its declaration and its scripts (servicePackages), unchecked: servicePackagesProblem
 * checks the Deployment first.
 * @returns {Array<{ services: any[], declaration: object, scripts: Record<string, string> }>}
 */
function releasesOf(app, deployment, needs, defaults) {
  const runtimes = runtimePacksOf(deployment.runtimeRequirements).packs;
  const step = (role) => {
    const steps = deployment.steps.filter((entry) => entry.role === role);
    // One line each, so set -e stops the script at the first that fails: joined with &&, bash ignored a failure left
    // of the && and the script went on to the next role's steps.
    return steps.length === 0 ? null : { command: steps.map((entry) => commandOf(entry.argv)).join("\n"), label: steps.map((entry) => entry.label).join("; ") };
  };
  // Like Heroku and Dokku, a Node app runs in production mode unless its service is given NODE_ENV: every process of the
  // app, never the build, so Prepare keeps the devDependencies Build needs.
  const serveDefaults = { ...defaults, ...(runtimes.includes("node26") ? { NODE_ENV: "production" } : {}) };
  const declared = stackSettingsPerService(needs);
  const leadOf = (id) => needs.services.find((one) => one.id === id)?.builtWith ?? id;
  const builds = new Map();
  for (const service of deployment.services) builds.set(leadOf(service.id), [...(builds.get(leadOf(service.id)) ?? []), service]);
  const releases = [];
  for (const [lead, services] of builds) {
    const name = serviceAppName(app, lead);
    const shared = {
      name,
      login: name,
      port: SERVICE_PORT,
      healthPath: services[0].readyWhen.path,
      runtimes,
      settings: { ...unionSettings(services.map((service) => declared[service.id] ?? {})), ...resourceValues(needs) },
      workdir: deployment.workdir,
      needs: declarationNeeds(needs),
      packages: [...deployment.packages, ...services.flatMap((service) => service.packages)],
      sandboxAllowances: services[0].sandboxAllowances,
      buildCache: deployment.buildCache ?? [],
      machineSetup: Boolean(deployment.machineSetup)
    };
    const made = services.map((service) => appPackage({
      ...shared,
      service: service.id,
      reached: service.reached,
      steps: {
        prepare: step("prepare"),
        build: step("build"),
        migrate: step("migrate"),
        serve: { command: commandOf(service.serve.argv), label: service.serve.label, defaults: serveDefaults }
      },
      serviceSettings: service.settings
    }));
    const scripts = Object.assign({}, ...made.map((one) => one.scripts));
    let declaration = made[0].declaration;
    if (services.length > 1) {
      const serving = Object.fromEntries(services.map((service) => [service.id, serveScriptOf(service.id)]));
      scripts[SHARED_SERVE_SCRIPT] = dispatchScript("service", serving);
      // The build's facts, but no service's `- Setting` line: they differ by service.
      const given = { ...shared.settings, ...factSettings(name, services.some((service) => service.reached === "each")) };
      declaration = {
        ...declaration,
        services: [{ ...declaration.services[0], name: SHARED_SERVICE, command: `bash ${SHARED_SERVE_SCRIPT}` }],
        settings: { ...given, ...defaultSettings(serveDefaults, given, shared.needs) }
      };
      if (declaration.tasks?.migrate) {
        scripts[SHARED_MIGRATE_SCRIPT] = dispatchScript("migrate task", Object.fromEntries(services.map((service) => [service.id, migrateScriptOf(service.id)])));
        declaration = { ...declaration, tasks: { ...declaration.tasks, migrate: { command: `bash ${SHARED_MIGRATE_SCRIPT}` } } };
      }
    }
    // The check of the services kept outside mobilynet, from where the app runs, as a release task (probeTask.js).
    const checked = withProbeTask(declaration, outsideResources(needs), `${APP_SCRIPTS_FOLDER}/migrate-checked-${lead}.sh`);
    Object.assign(scripts, checked.scripts);
    declaration = checked.declaration;
    releases.push({ services, declaration, scripts });
  }
  return releases;
}

/**
 * The upload of one service: the archive with that service's declaration at its root, and its SHA-256.
 * @param {Buffer} archive package.js packArchive's bytes @param {object} declaration
 */
function serviceUpload(archive, declaration) {
  return withRootFile(archive, DECLARATION_FILE, `${JSON.stringify(declaration, null, 2)}\n`);
}


export {
  APP_SCRIPTS_FOLDER,
  BASE_PACKAGES,
  MOBILYNET_INTERFACES,
  SERVICE_PORT,
  SERVICE_SETTINGS_FALLBACK,
  STACK_RUNTIME_PACKS,
  appHome,
  appPackage,
  commandOf,
  declarationNeeds,
  healthPathProblem,
  machineFeaturesOf,
  needAs,
  needFieldOf,
  packagesProblem,
  requiredPackagesOf,
  runtimePacksOf,
  serviceAppName,
  servicePackages,
  servicePackagesProblem,
  serviceUpload,
  shellWord,
  stepLines,
  unsupportedRuntimes,
  unsupportedSandboxAllowances
};
