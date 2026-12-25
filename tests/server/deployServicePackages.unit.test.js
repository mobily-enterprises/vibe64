import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { vibe64DeploymentInspection } from "../../packages/vibe64-genesis/src/server/applicationDeployment.js";
import { preferredAlternative, resourceKindIsDatabase } from "../../packages/vibe64-project/src/server/resourceEnvironment.js";
import { servicePackages, servicePackagesProblem } from "../../packages/vibe64-deploy/src/adapters/mobilynet/declaration.js";
import { needsOfStack } from "../../packages/vibe64-deploy/src/needsOfStack.js";
import { envEntryProblem, settingValues, settingsPerService, stackSettingsPerService } from "../../packages/vibe64-deploy/src/package.js";
import { MEMOBOT_COMPUTERS_PACKAGES, MEMOBOT_DEPLOYMENT_LINES, MEMOBOT_RESOURCES } from "../fixtures/deploymentServices.js";
import { refuseNetwork } from "./deployNoNetwork.js";

// Every outbound connection of this process is refused and kept from here on: a client or adapter path that ignores the
// stand-in it was given fails, and the file ends by proving it tried none.
const network = refuseNetwork();
test.after(() => {
  network.restore();
  assert.deepEqual(network.attempts, [], "nothing reached for the network");
});

// The package of a two-service app: one declaration for both at mobilynet (one build), or one per service where the needs
// build each alone, the settings each service is given, and the serve scripts run in bash as each instance runs them,
// with the environment mobilynet gives every process of the app.
const exec = promisify(execFile);
// The longest a release script, which only runs a few stand-in commands, may take: a hung one is stopped and fails the test.
const SCRIPT_LIMIT_MS = 8_000;

const DEPLOYMENT = vibe64DeploymentInspection({
  environment: { stackHash: "sha256:stack", resources: MEMOBOT_RESOURCES },
  section: { status: "ready", stackHash: "sha256:stack", lines: MEMOBOT_DEPLOYMENT_LINES, components: [], source: "project" }
});
const { needs: NEEDS } = needsOfStack(DEPLOYMENT, { preferredAlternative, resourceKindIsDatabase });
// The same needs with each service built alone, as the engine packed every Deployment before one build per source.
const APART = { ...NEEDS, services: NEEDS.services.map((service) => ({ ...service, builtWith: service.id })) };
// The Production Env's entries: most go to web (an entry naming no service does), two to computers.
const ENV = Object.freeze([
  { key: "OPENAI_API_KEY", secret: true, services: ["web"] },
  { key: "STRIPE_SECRET_KEY", secret: true },
  { key: "MEMOBOT_OWNERS", secret: false, services: ["web"] },
  { key: "MEMOBOT_MAX_COMPUTERS", secret: false, services: ["computers"] },
  { key: "MEMOBOT_GVISOR_PLATFORM", secret: false, services: ["computers"] }
]);
const PRODUCTION_OWN = { APP_ENV: false, HOST: false, PORT: false, APP_PUBLIC_URL: false };
const GENERATED = ["AUTH_LOCAL_SESSION_SECRET", "MEMOBOT_VAULT_KEY", "AUTH_LOCAL_SECOND_FACTOR_KEY", "MEMOBOT_FILES_PASSPHRASE", "MEMOBOT_COMPUTERS_SECRET"];

/** servicePackagesProblem with the needs it reads (each need's named fields), NEEDS unless given. */
function problemOf(deployment, settings, options = {}) {
  return servicePackagesProblem(deployment, settings, { needs: NEEDS, ...options });
}

/** A declaration's settings from { name: [secret, required] }. */
function declared(entries) {
  return Object.fromEntries(Object.entries(entries).map(([name, [secret, required]]) => [name, { type: "string", secret, required }]));
}

// A Node app runs in production mode unless its service is given NODE_ENV, like Heroku's and Dokku's.
const NODE_DEFAULT = Object.freeze({ NODE_ENV: { type: "string", default: "production" } });

/** The settings a release gives its login's instances a value: mobilynet's facts by Vibe64's names, and the work folder. */
function facts(login, { each = false } = {}) {
  return {
    V64_INSTANCE_ID: { type: "string", value: { mobilynet: "hostname" } },
    V64_PRIVATE_ADDRESS: { type: "string", value: { mobilynet: "privateAddress" } },
    ...(each ? { V64_INSTANCE_URL: { type: "string", value: { mobilynet: "internalUrl" } } } : {}),
    V64_WORK_DIR: { type: "string", value: `/srv/${login}` }
  };
}

test("services built together are one declaration, named after the public service, with every service's packages and settings and one service script; built apart, each service is its own declaration, as before", () => {
  const settings = settingsPerService(NEEDS, ENV);
  const own = Object.fromEntries(Object.keys(PRODUCTION_OWN).map((name) => [name, [false, true]]));
  const generated = Object.fromEntries(GENERATED.map((name) => [name, [true, true]]));
  const flags = (entries) => Object.fromEntries(Object.entries(entries).map(([name, [secret, required]]) => [name, { secret, required }]));
  // What each service is given: the setup code and the reached service's address only on web, a web-only secret never
  // on computers, and each Production Env entry the services it names.
  const webStack = { ...own, ...generated, AUTH_LOCAL_SETUP_CODE: [true, false], MEMOBOT_COMPUTERS_URL: [false, true] };
  assert.deepEqual(settings.web, flags({ ...webStack, OPENAI_API_KEY: [true, false], STRIPE_SECRET_KEY: [true, false], MEMOBOT_OWNERS: [false, false] }));
  assert.deepEqual(Object.keys(settings.computers), [...Object.keys(own), ...GENERATED, "MEMOBOT_MAX_COMPUTERS", "MEMOBOT_GVISOR_PLATFORM"]);
  // What each release declares: the Stack's alone, with no Production Env entry.
  assert.deepEqual(stackSettingsPerService(NEEDS), { web: flags(webStack), computers: flags({ ...own, ...generated }) });

  const { declarations, scripts } = servicePackages({ app: "memobot", deployment: DEPLOYMENT, needs: APART, settings });
  const shared = DEPLOYMENT.packages;
  const base = ["bash", "coreutils", "curl", "nodejs_26", "corepack"];
  const common = (name) => ({
    name,
    build: { command: "bash vibe64-app/build.sh", cache: ["~/.npm"], output: ["."] },
    check: "curl --fail --silent --show-error --output /dev/null --retry 30 --retry-delay 3 --retry-all-errors "
      + "--retry-max-time 100 --max-time 10 http://127.0.0.1:3000/api/health",
    logins: [{ name }],
    machineFeatures: ["userns"],
    // Each need names the settings its link fills, each binding the field of its name: a database's username is its user.
    needs: [
      { interface: "postgresql", as: "V64_DATABASE", settings: { host: "DB_HOST", port: "DB_PORT", database: "DB_NAME", user: "DB_USER", password: "DB_PASSWORD" } },
      { interface: "s3", as: "V64_FILES", settings: { bucket: "MEMOBOT_FILES_BUCKET", region: "MEMOBOT_FILES_REGION", endpoint: "MEMOBOT_FILES_ENDPOINT",
        accessKeyId: "MEMOBOT_FILES_KEY_ID", secretAccessKey: "MEMOBOT_FILES_SECRET" } }
    ],
    tasks: { migrate: { command: `bash vibe64-app/migrate-${name.replace("memobot-", "")}.sh` } },
    profile: "vibe64-app/profile"
  });
  assert.deepEqual(declarations.web, {
    ...common("memobot-web"),
    requiredPackages: [...new Set([...base, ...shared])],
    services: [{ name: "web", command: "bash vibe64-app/serve-web.sh", user: "memobot-web", port: 3000, healthPath: "/api/health" }],
    settings: { ...declared(webStack), ...NODE_DEFAULT, ...facts("memobot-web") }
  });
  assert.deepEqual(declarations.computers, {
    ...common("memobot-computers"),
    requiredPackages: [...new Set([...base, ...shared, ...MEMOBOT_COMPUTERS_PACKAGES])],
    services: [{ name: "computers", command: "bash vibe64-app/serve-computers.sh", user: "memobot-computers", port: 3000, healthPath: "/api/health" }],
    // Reached at each instance, with its `- Setting` line a value its own release fixes.
    settings: { ...declared({ ...own, ...generated }), ...NODE_DEFAULT, ...facts("memobot-computers", { each: true }), MEMOBOT_COMPUTERS_AGENT: { type: "string", value: "1" } }
  });
  // The Production Env is no part of a release: without its entries, or with others, the declarations are the same.
  assert.deepEqual(servicePackages({ app: "memobot", deployment: DEPLOYMENT, needs: APART, settings: settingsPerService(NEEDS) }).declarations, declarations);
  // jq is the Stack's alone now: no script of the release reads the settings.
  assert.equal(declarations.computers.requiredPackages.filter((name) => name === "jq").length, 1);
  assert.equal(declarations.computers.requiredPackages.length, 3 + 2 + shared.length + MEMOBOT_COMPUTERS_PACKAGES.length);
  assert.deepEqual(Object.keys(scripts), ["vibe64-app/build.sh", "vibe64-app/profile", "vibe64-app/serve-web.sh", "vibe64-app/migrate-web.sh",
    "vibe64-app/serve-computers.sh", "vibe64-app/migrate-computers.sh"]);
  assert.match(scripts["vibe64-app/build.sh"], /^npm run deploy:prepare\nprintf '%s\\n' 'Build: Build'\nnpm --prefix \.memobot-server-generated\/app run build$/mu);
  // A long app name is shortened so that each service's name fits mobilynet's 32 characters.
  const long = servicePackages({ app: "a-very-long-project-name-for-it", deployment: DEPLOYMENT, needs: APART, settings });
  assert.deepEqual([long.declarations.web.name, long.declarations.computers.name], ["a-very-long-project-name-for-web", "a-very-long-project-na-computers"]);

  // Built together (the needs' builtWith, the same health path and sandbox): one declaration for both, named after web,
  // with computers' packages beside the shared ones, one service whose script runs the instance's own (V64_SERVICE),
  // one migrate task alike, and the settings of both, required only where both require them.
  const together = servicePackages({ app: "memobot", deployment: DEPLOYMENT, needs: NEEDS, settings });
  assert.equal(together.declarations.web, together.declarations.computers);
  assert.deepEqual(together.declarations.web, {
    ...common("memobot-web"),
    requiredPackages: [...new Set([...base, ...shared, ...MEMOBOT_COMPUTERS_PACKAGES])],
    services: [{ name: "app", command: "bash vibe64-app/serve.sh", user: "memobot-web", port: 3000, healthPath: "/api/health" }],
    // The facts of the build's login, an address of its own as one of its services is reached at each instance; no
    // service's `- Setting` line, which differs by service.
    settings: { ...declared({ ...own, ...generated, AUTH_LOCAL_SETUP_CODE: [true, false], MEMOBOT_COMPUTERS_URL: [false, false] }), ...NODE_DEFAULT, ...facts("memobot-web", { each: true }) },
    tasks: { migrate: { command: "bash vibe64-app/migrate.sh" } }
  });
  assert.deepEqual(Object.keys(together.scripts), ["vibe64-app/build.sh", "vibe64-app/profile", "vibe64-app/serve-web.sh", "vibe64-app/migrate-web.sh",
    "vibe64-app/serve-computers.sh", "vibe64-app/migrate-computers.sh", "vibe64-app/serve.sh", "vibe64-app/migrate.sh"]);
  assert.equal(together.scripts["vibe64-app/build.sh"], scripts["vibe64-app/build.sh"]);
  assert.deepEqual([...new Set(Object.values(servicePackages({ app: "a-very-long-project-name-for-it", deployment: DEPLOYMENT, needs: NEEDS, settings }).declarations)
    .map((one) => one.name))], ["a-very-long-project-name-for-web"]);
});

test("a bucket's driver is a setting its release fixes at s3, a database's url its link's derived url, and a resource whose bindings name no field of its link is refused, naming it", () => {
  const bound = (bindings) => ({ ...NEEDS, resources: NEEDS.resources.map((one) => (one.id === "files" ? { ...one, bindings } : one)) });
  const files = { bucket: "MEMOBOT_FILES_BUCKET", accessKeyId: "MEMOBOT_FILES_KEY_ID", secretAccessKey: "MEMOBOT_FILES_SECRET", driver: "MEMOBOT_FILES_DRIVER" };
  const withDriver = bound(files);
  const { declarations } = servicePackages({ app: "memobot", deployment: DEPLOYMENT, needs: withDriver, settings: settingsPerService(withDriver) });
  assert.deepEqual(declarations.web.needs[1], {
    interface: "s3", as: "V64_FILES", settings: { bucket: "MEMOBOT_FILES_BUCKET", accessKeyId: "MEMOBOT_FILES_KEY_ID", secretAccessKey: "MEMOBOT_FILES_SECRET" }
  });
  assert.deepEqual(declarations.web.settings.MEMOBOT_FILES_DRIVER, { type: "string", value: "s3" });
  // A database's url is the url mobilynet derives from its link's fields, each part percent-encoded.
  const withUrl = { ...NEEDS, resources: NEEDS.resources.map((one) => (one.id === "database" ? { ...one, bindings: { url: "DATABASE_URL", password: "DB_PASSWORD" } } : one)) };
  assert.deepEqual(servicePackages({ app: "memobot", deployment: DEPLOYMENT, needs: withUrl, settings: settingsPerService(withUrl) }).declarations.web.needs[0],
    { interface: "postgresql", as: "V64_DATABASE", settings: { url: "DATABASE_URL", password: "DB_PASSWORD" } });
  // A bucket bound by its driver alone names no field of its link, which gives a need nothing, so mobilynet refuses it.
  const driverOnly = bound({ driver: "MEMOBOT_FILES_DRIVER" });
  const refused = problemOf(DEPLOYMENT, settingsPerService(driverOnly), { needs: driverOnly });
  assert.deepEqual(refused, {
    code: "vibe64_app_package_need_unnamed",
    message: "Resource files names no setting its mobilynet link fills: its bindings in genesis/stack.md give only MEMOBOT_FILES_DRIVER, which its "
      + "release fixes at s3. Bind at least one of bucket, region, endpoint, accessKeyId or secretAccessKey to a setting the app reads (the coding "
      + "agent can do this), Save, then deploy to production."
  });
  assert.throws(() => servicePackages({ app: "memobot", deployment: DEPLOYMENT, needs: driverOnly, settings: settingsPerService(driverOnly) }),
    { code: "vibe64_app_package_need_unnamed", status: 422 });
  // The needs are what the refusals and the count read: a call without them is a mistake, said at once.
  assert.throws(() => servicePackagesProblem(DEPLOYMENT, settingsPerService(NEEDS)), /servicePackagesProblem reads the needs \(needsOfStack\)/u);
});

test("the Stack's Environment defaults are settings with a default, Node's NODE_ENV over its own, none for a name the release declares, fixes or a link fills, and one by a name mobilynet refuses is refused, naming the fix", () => {
  const defaults = { LOG_LEVEL: "info", NODE_ENV: "development", DB_HOST: "localhost", MEMOBOT_COMPUTERS_AGENT: "0", PORT: "8080", AUTH_LOCAL_SESSION_SECRET: "x" };
  const settings = settingsPerService(NEEDS);
  const apart = servicePackages({ app: "memobot", deployment: DEPLOYMENT, needs: APART, settings, defaults }).declarations;
  assert.deepEqual([apart.web.settings.LOG_LEVEL, apart.web.settings.NODE_ENV], [{ type: "string", default: "info" }, { type: "string", default: "production" }]);
  assert.equal("DB_HOST" in apart.web.settings, false, "the database's link fills DB_HOST");
  assert.deepEqual([apart.web.settings.PORT, apart.web.settings.AUTH_LOCAL_SESSION_SECRET], [
    { type: "string", secret: false, required: true }, { type: "string", secret: true, required: true }
  ], "Production gives what the Stack declares");
  assert.deepEqual(apart.computers.settings.MEMOBOT_COMPUTERS_AGENT, { type: "string", value: "1" }, "its - Setting line fixes it");
  // Built together, no service's - Setting line is declared, so the default stands where a service isn't given one.
  const together = servicePackages({ app: "memobot", deployment: DEPLOYMENT, needs: NEEDS, settings, defaults }).declarations.web;
  assert.deepEqual(together.settings.MEMOBOT_COMPUTERS_AGENT, { type: "string", default: "0" });
  assert.deepEqual(together.settings.LOG_LEVEL, { type: "string", default: "info" });

  // A default by a name mobilynet gives every process, bash holds read-only, or that isn't a setting's name.
  const refused = (name) => problemOf(DEPLOYMENT, settings, { defaults: { [name]: "x" } });
  assert.deepEqual(refused("PATH"), {
    code: "vibe64_production_setting_reserved",
    message: "genesis/stack.md's Environment gives PATH a default, and mobilynet gives every process of the app that name itself, so the app would lose it. "
      + "Name it otherwise in genesis/stack.md (the coding agent can do this), Save, then deploy to production."
  });
  assert.match(refused("UID").message, /^genesis\/stack\.md's Environment gives UID a default, which bash holds read-only in every process of the app/u);
  assert.match(refused("_PRIVATE").message, /^genesis\/stack\.md's Environment gives _PRIVATE a default, which isn't a setting's name at mobilynet: a letter, then up to 63 letters, digits and underscores\. Name it otherwise/u);
  assert.equal(refused("LOG_LEVEL"), null);
  assert.throws(() => servicePackages({ app: "memobot", deployment: DEPLOYMENT, needs: NEEDS, settings, defaults: { HOME: "/tmp" } }),
    { code: "vibe64_production_setting_reserved", status: 422 });
});

test("a service given more settings than mobilynet takes, or one by a name mobilynet gives every process or bash holds read-only, packages it can't take, or an Env entry Production sets itself is refused, naming the service and the fix", () => {
  // mobilynet gives an App Service's instances at most 49 names in all where a host of its region runs an earlier agent:
  // computers, sharing web's build, holds 11 of its own (the Stack's 9, its V64_SERVICE and its - Setting line, both
  // brought), its release gives 5 (NODE_ENV's default and the four facts) and its links fill 10 (database 5, files 5),
  // so 23 Env entries of its own fit (49, packaged) and 24 don't, naming the count.
  const extra = (count) => Array.from({ length: count }, (_, at) => ({ key: `COMPUTERS_${at}`, secret: false, services: ["computers"] }));
  assert.equal(problemOf(DEPLOYMENT, settingsPerService(NEEDS, extra(23))), null);
  assert.equal(servicePackages({ app: "shop", deployment: DEPLOYMENT, needs: NEEDS, settings: settingsPerService(NEEDS, extra(23)) }).declarations.computers.name, "shop-web");
  const over = problemOf(DEPLOYMENT, settingsPerService(NEEDS, extra(24)));
  assert.deepEqual(over, {
    code: "vibe64_production_too_many_settings",
    message: "mobilynet gives an App Service's instances at most 49 settings and secrets in all, and service computers would have 50: 35 of its own, "
      + "5 its release gives and 10 its links fill. Remove Production Env entries it doesn't use, or give them only to the services that use them, "
      + "then deploy to production."
  });
  assert.throws(() => servicePackages({ app: "shop", deployment: DEPLOYMENT, needs: NEEDS, settings: settingsPerService(NEEDS, extra(24)) }),
    { code: "vibe64_production_too_many_settings", status: 422 });
  // Only the fields a need names count: without the database its 5 are free for Env entries, 28 fit.
  const bucketOnly = { ...NEEDS, resources: NEEDS.resources.filter((one) => one.id === "files") };
  assert.equal(problemOf(DEPLOYMENT, settingsPerService(bucketOnly, extra(28)), { needs: bucketOnly }), null);
  assert.equal(problemOf(DEPLOYMENT, settingsPerService(bucketOnly, extra(29)), { needs: bucketOnly }).code, "vibe64_production_too_many_settings");
  // Built alone (its needs say so), computers is brought nothing: its release fixes its - Setting line, so 24 fit.
  const alone = { ...NEEDS, services: NEEDS.services.map((one) => (one.id === "computers" ? { ...one, builtWith: "computers" } : one)) };
  assert.equal(problemOf(DEPLOYMENT, settingsPerService(alone, extra(24)), { needs: alone }), null);
  assert.equal(problemOf(DEPLOYMENT, settingsPerService(alone, extra(25)), { needs: alone }).code, "vibe64_production_too_many_settings");

  // A name mobilynet gives every process of the app itself (its settingNames.js RUNTIME_NAMES and RUNTIME_PREFIXES), or
  // one bash holds read-only, which mobilynet can't set: given by the Production Env or named by the Stack, each fix its own.
  const reserved = (key, services = ["web"]) => problemOf(DEPLOYMENT, settingsPerService(NEEDS, [{ key, secret: true, services }]));
  const mobilynetGives = ["PATH", "HOME", "LANG", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "CREDENTIALS_DIRECTORY",
    "MOBILYNET_HOST_SESSION", "MOBILYNET_APP", "MOBILYNET_APP_VERSION", "MOBILYNET_APP_DIR", "MOBILYNET_APP_RUN", "MOBILYNET_APP_USES",
    "MOBILYNET_EDGE_ADDRESSES", "MOBILYNET_REGION", "MOBILYNET_PROJECT_ID", "MOBILYNET_MACHINE_ID", "MOBILYNET_HOSTNAME", "MOBILYNET_PRIVATE_ADDRESS",
    "MOBILYNET_INTERNAL_NAME", "MOBILYNET_INTERNAL_URL", "MOBILYNET_INSTANCE_ID", "MOBILYNET_SERVICE"];
  for (const key of [...mobilynetGives, "UID", "EUID", "PPID", "SHELLOPTS", "BASHOPTS", "BASH_VERSINFO"]) {
    assert.equal(reserved(key)?.code, "vibe64_production_setting_reserved", key);
  }
  assert.equal(reserved("PATH").message, "Service web would be given PATH, and mobilynet gives every process of the app that name itself, so the "
    + "app would lose it. Save its value in the Production Env under another name and remove PATH, then deploy to production.");
  assert.match(reserved("GIT_CONFIG_KEY_0", ["computers"]).message,
    /^Service computers would be given GIT_CONFIG_KEY_0, and mobilynet gives every process of the app every name starting GIT_CONFIG_KEY_ itself/u);
  assert.match(reserved("UID").message, /^Service web would be given UID, which bash holds read-only in every process of the app, so mobilynet can't set it and the app would never start\. Save its value in the Production Env under another name and remove UID/u);
  // An Env entry by a name that isn't a setting's at mobilynet, which its settings replace would refuse.
  assert.equal(reserved("_PRIVATE").message, "Service web would be given _PRIVATE, which isn't a setting's name at mobilynet: a letter, then up to 63 "
    + "letters, digits and underscores. Save its value in the Production Env under another name and remove _PRIVATE, then deploy to production.");
  assert.equal(reserved(`A${"B".repeat(64)}`)?.code, "vibe64_production_setting_reserved", "65 characters");
  assert.equal(reserved(`A${"B".repeat(63)}`), null, "64 characters");
  // mobilynet's own control plane reads settings named MOBILYNET_…, so mobilynet reserves its names one by one, never as a prefix.
  for (const key of ["PATHS", "HOMEPAGE", "GIT_CONFIG", "MOBILYNETX", "MOBILYNET_TOKEN", "MOBILYNET_API_URL", "UIDS", "lower_case"]) assert.equal(reserved(key), null, key);
  const homeSecret = { ...DEPLOYMENT, generatedSecrets: [...DEPLOYMENT.generatedSecrets, "HOME"] };
  const { needs: homeNeeds } = needsOfStack(homeSecret, { preferredAlternative, resourceKindIsDatabase });
  assert.equal(problemOf(homeSecret, settingsPerService(homeNeeds), { needs: homeNeeds }).message, "Service web would be given HOME, and mobilynet gives "
    + "every process of the app that name itself, so the app would lose it. Name it otherwise in genesis/stack.md (the coding agent can do this), "
    + "Save, then deploy to production.");

  // Packages: the shared and a service's own together count against the 200, naming the service.
  const many = Array.from({ length: 200 - 87 - 10 + 1 }, (_, at) => `extra${at}`);
  const crowded = { ...DEPLOYMENT, services: DEPLOYMENT.services.map((service) => (service.id === "computers" ? { ...service, packages: [...service.packages, ...many] } : service)) };
  const packages = problemOf(crowded, settingsPerService(NEEDS));
  assert.equal(packages.code, "vibe64_app_package_packages_invalid");
  assert.match(packages.message, /for service computers can't be declared: With those every app and its runtimes need, that is 201 packages/u);
  assert.equal(problemOf({ ...crowded, services: [DEPLOYMENT.services[0]] }, {}), null, "web alone stays within 200");
  const unsupported = problemOf({ ...DEPLOYMENT, runtimeRequirements: ["nodejs", "playwright"] }, {});
  assert.equal(unsupported.code, "vibe64_app_package_runtime_unsupported");
  assert.equal(problemOf({ status: "blocked", diagnostics: [{ message: "No." }] }, {}).code, "vibe64_app_package_deployment_unready");

  // An Env entry the Stack's resources or services set, or Production's own, or one for a service there isn't.
  for (const key of ["DB_HOST", "MEMOBOT_FILES_BUCKET", "MEMOBOT_COMPUTERS_AGENT", "MEMOBOT_COMPUTERS_URL", "PORT", "V64_WORK_DIR"]) {
    assert.match(envEntryProblem({ key }, NEEDS), /is set by Production itself/u, key);
    assert.throws(() => settingsPerService(NEEDS, [{ key, secret: false }]), { code: "vibe64_production_env_invalid" }, key);
  }
  assert.match(envEntryProblem({ key: "WORKER_SECRET", services: ["worker"] }, NEEDS),
    /^WORKER_SECRET is given to worker, which this Deployment doesn't have: its services are web, computers\.$/u);
  assert.equal(envEntryProblem({ key: "OPENAI_API_KEY", services: ["web", "computers"] }, NEEDS), "");
  // STAGING_REACHES_REAL_PEOPLE is a Staging's alone: a production app refuses to start with it.
  assert.equal(envEntryProblem({ key: "STAGING_REACHES_REAL_PEOPLE" }, NEEDS), "STAGING_REACHES_REAL_PEOPLE says real people "
    + "use a Staging, so Production never takes it: an app refuses to start with it there.");
  assert.throws(() => settingsPerService(NEEDS, [{ key: "STAGING_REACHES_REAL_PEOPLE", secret: false }]), {
    code: "vibe64_production_env_invalid",
    message: /^STAGING_REACHES_REAL_PEOPLE says real people use a Staging, so Production never takes it: .* Remove it from the Production Env, then deploy to production\.$/u
  });
});

// 23 Dec 2026: the check counted each service's packages on its own, but services built together are one declaration
// holding all of theirs, so two services that each fit could together pass mobilynet's 200 and be refused at Deploy.
test("a service whose - Sandbox allows: names something no machine feature stands for is refused, naming the service and the allowance, before any package is made", () => {
  const [first, second, ...rest] = DEPLOYMENT.services;
  const allowing = (allowances) => ({ ...DEPLOYMENT, services: [first, { ...second, sandboxAllowances: allowances }, ...rest] });
  assert.equal(problemOf(allowing(["fuse", "gvisor"])), null, "the allowances a machine feature stands for are taken");
  assert.deepEqual(problemOf(allowing(["fuse", "docker", "kvm"])), {
    code: "vibe64_app_package_sandbox_unsupported",
    message: `Service ${second.id}'s - Sandbox allows: names docker, kvm, which a mobilynet package can't declare yet. `
      + "Remove it from the service's - Sandbox allows: line in genesis/stack.md (the coding agent can do this), Save, then deploy to production."
  });
  assert.throws(() => servicePackages({ app: "shop", deployment: allowing(["docker"]), needs: NEEDS, settings: settingsPerService(NEEDS, ENV) }),
    { code: "vibe64_app_package_sandbox_unsupported" });
});

test("services built together are counted together against mobilynet's 200 packages, naming every service of the build; built apart, each counts its own", () => {
  const own = (service, count) => Array.from({ length: count }, (_, at) => `${service}extra${at}`);
  // The base's, the runtime's and the shared are 87; web's 60 (147) and computers' 10 and 60 (157) each fit, together 217.
  const crowded = { ...DEPLOYMENT, services: DEPLOYMENT.services.map((service) => ({ ...service, packages: [...service.packages, ...own(service.id, 60)] })) };
  assert.equal(problemOf(crowded, settingsPerService(APART), { needs: APART }), null, "built apart, each service fits");
  assert.deepEqual(problemOf(crowded, settingsPerService(NEEDS)), {
    code: "vibe64_app_package_packages_invalid",
    message: "genesis/stack.md's Deployment - Packages: for services web and computers, built together, can't be declared: With those every app and its "
      + "runtimes need, that is 217 packages, and mobilynet takes at most 200. Fix it in genesis/stack.md (the coding agent can do this), Save, then "
      + "deploy to production."
  });
  assert.throws(() => servicePackages({ app: "memobot", deployment: crowded, needs: NEEDS, settings: settingsPerService(NEEDS) }),
    { code: "vibe64_app_package_packages_invalid", status: 422 });
});

// 23 Dec 2026: the check read a runtime the Stack names by a pack's name (node26, which the Stack's grammar takes) as that
// pack and passed it, and the build read it by the Stack's ids alone, as nothing: the release had no Node, no NODE_ENV
// and no npm cache. The Stack names its runtimes by their own ids (nodejs), and both read them through one table.
test("a runtime named by a pack's name rather than the Stack's id is refused by the check and the build alike, never built without it", () => {
  const pack = { ...DEPLOYMENT, runtimeRequirements: ["node26"] };
  assert.deepEqual(problemOf(pack, settingsPerService(NEEDS)), {
    code: "vibe64_app_package_runtime_unsupported",
    message: "The Deployment needs node26, which a mobilynet package can't declare yet. Remove it from the Stack's - Runtimes: line, Save, then try again."
  });
  assert.throws(() => servicePackages({ app: "memobot", deployment: pack, needs: NEEDS, settings: settingsPerService(NEEDS) }),
    { code: "vibe64_app_package_runtime_unsupported", status: 422 });
  // The Stack's own id is the pack's packages, NODE_ENV's default and npm's cache.
  const web = servicePackages({ app: "memobot", deployment: DEPLOYMENT, needs: NEEDS, settings: settingsPerService(NEEDS) }).declarations.web;
  assert.ok(web.requiredPackages.includes("nodejs_26"));
  assert.deepEqual([web.settings.NODE_ENV, web.build.cache], [NODE_DEFAULT.NODE_ENV, ["~/.npm"]]);
});

test("mobilynet's count is the names a service's instances get for its release, each once: what it is sent and brought, its release's defaults and values, and the fields its needs name; a release declares at most 100 with its needs' names; and a name the release gives mobilynet refuses is refused", () => {
  // A production app's web on 19 Nov, by name only: the Production Env holds 32 entries for it, the Stack's generated
  // secrets and setup code among them (Vibe64 makes those into the Env).
  const secrets = ["AUTH_LOCAL_SESSION_SECRET", "MEMOBOT_VAULT_KEY", "AUTH_LOCAL_SECOND_FACTOR_KEY", "MEMOBOT_FILES_PASSPHRASE",
    "MEMOBOT_COMPUTERS_SECRET", "AUTH_LOCAL_SETUP_CODE", "AI_PREMIUM_API_KEY", "AI_ECONOMY_API_KEY", "AI_IMAGES_API_KEY", "MAIL_URL",
    "STRIPE_SECRET_KEY", "AUTH_GOOGLE_CLIENT_SECRET", "AUTH_GITHUB_CLIENT_SECRET", "AUTH_MICROSOFT_CLIENT_SECRET", "GOOGLE_CLIENT_SECRET",
    "MICROSOFT_CLIENT_SECRET", "GITHUB_CLIENT_SECRET", "TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"];
  const plain = ["MEMOBOT_OWNERS", "AI_PREMIUM_PROVIDER", "AI_ECONOMY_PROVIDER", "AI_IMAGES_PROVIDER", "MAIL_FROM", "AUTH_GOOGLE_CLIENT_ID",
    "AUTH_GITHUB_CLIENT_ID", "AUTH_MICROSOFT_CLIENT_ID", "GOOGLE_CLIENT_ID", "MICROSOFT_CLIENT_ID", "GITHUB_CLIENT_ID", "REDIRECT_WWW",
    "SUPPORT_EMAIL"];
  const entries = (...more) => [...secrets.map((key) => ({ key, secret: true, services: ["web"] })),
    ...plain.map((key) => ({ key, secret: false, services: ["web"] })), ...more.map((key) => ({ key, secret: true, services: ["web"] }))];
  // What a Deploy sends web (settingValues, every entry with a value) is what the count counts as its own: Production's
  // own 4, its Reaches 1 and its 32 entries, 37, and its V64_SERVICE, as it shares computers' build: 38. Its release
  // gives 5 (NODE_ENV's default, the four facts, an address of its own as computers is reached at each instance), and
  // its links fill the 10 fields its needs name: 53.
  const sent = (records) => {
    const values = settingValues({ declared: settingsPerService(NEEDS, records).web, env: Object.fromEntries(records.map((one) => [one.key, "x"])),
      domain: "app.example.com", port: 3000, reached: { MEMOBOT_COMPUTERS_URL: "http://computers:3000" } });
    return Object.keys(values.settings).length + Object.keys(values.secrets).length;
  };
  assert.equal(sent(entries()), 37);
  // Production builds the machine from the Deployment's Machine setup and Packages, so it never gives
  // V64_MACHINE_PROFILE, which says an app runs on a workspace's development profile (Staging and Preview), even from
  // its Env.
  const production = settingValues({ declared: settingsPerService(NEEDS, entries()).web, env: { V64_MACHINE_PROFILE: "development" },
    domain: "app.example.com", port: 3000, reached: { MEMOBOT_COMPUTERS_URL: "http://computers:3000" } });
  assert.equal(Object.hasOwn({ ...production.settings, ...production.secrets }, "V64_MACHINE_PROFILE"), false);
  assert.equal(Object.keys(settingsPerService(NEEDS, entries()).web).length, 37, "each generated secret and the setup code once, though the Env holds them too");
  assert.equal(problemOf(DEPLOYMENT, settingsPerService(NEEDS, entries()), { settingsMax: 53 }), null, "53 is taken");
  assert.equal(problemOf(DEPLOYMENT, settingsPerService(NEEDS, entries()), { settingsMax: 52 }).message,
    "mobilynet gives an App Service's instances at most 52 settings and secrets in all, and service web would have 53: 38 of its own, 5 its release "
    + "gives and 10 its links fill. Remove Production Env entries it doesn't use, or give them only to the services that use them, then deploy to production.");
  // 49 is what a region holds while one of its hosts runs an agent before 2.9.0, and the count's figure where mobilynet
  // doesn't say: that web no longer fits there. A region whose hosts all run 2.9.0 or later holds 199.
  assert.equal(problemOf(DEPLOYMENT, settingsPerService(NEEDS, entries())).code, "vibe64_production_too_many_settings");
  const region = { settingsMax: 199 };
  const next = entries("STRIPE_WEBHOOK_SECRET", "MEMOBOT_MOBILYNET_API_KEY");
  assert.equal(problemOf(DEPLOYMENT, settingsPerService(NEEDS, next), region), null);
  assert.equal(servicePackages({ app: "shop", deployment: DEPLOYMENT, needs: NEEDS, settings: settingsPerService(NEEDS, next), settingsMax: 199 }).declarations.web.name, "shop-web");
  const plenty = (count) => [...next, ...Array.from({ length: count }, (_, at) => ({ key: `WEB_${at}`, secret: false, services: ["web"] }))];
  assert.equal(problemOf(DEPLOYMENT, settingsPerService(NEEDS, plenty(144)), region), null, "199 is taken");
  assert.match(problemOf(DEPLOYMENT, settingsPerService(NEEDS, plenty(145)), region).message,
    /^mobilynet gives an App Service's instances at most 199 settings and secrets in all, and service web would have 200: 185 of its own, 5 its release gives and 10 its links fill\./u);
  // An Environment default counts where the service is given no value of its own, once.
  assert.match(problemOf(DEPLOYMENT, settingsPerService(NEEDS, entries()), { settingsMax: 53, defaults: { LOG_LEVEL: "info" } }).message, /would have 54: 38 of its own, 6 its release gives/u);
  assert.equal(problemOf(DEPLOYMENT, settingsPerService(NEEDS, entries()), { settingsMax: 53, defaults: { MEMOBOT_OWNERS: "nobody" } }), null);
  // An entry with no value (the card's "Secret, not set") is sent nowhere, so it is neither counted nor checked.
  const unset = (key) => ({ key, secret: true, services: ["web"], valuePresent: false });
  assert.equal(Object.keys(settingsPerService(NEEDS, [...entries(), unset("STRIPE_WEBHOOK_SECRET"), unset("MOBILYNET_REGION")]).web).length, 37);
  assert.equal(problemOf(DEPLOYMENT, settingsPerService(NEEDS, [...entries(), unset("MOBILYNET_REGION")]), { settingsMax: 53 }), null);
  // An entry with no value by a name Production sets itself is still refused.
  assert.throws(() => settingsPerService(NEEDS, [{ key: "PORT", secret: false, valuePresent: false }]), { code: "vibe64_production_env_invalid" });

  // A release declares at most 100 settings with the names its needs fill (mobilynet's MAX_SETTINGS): the shared one
  // declares 16 (the Stack's 11, NODE_ENV and the four facts) and its needs fill 10, so 74 defaults fit and 75 don't.
  const defaults = (count) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`DEFAULT_${at}`, "x"]));
  assert.equal(problemOf(DEPLOYMENT, settingsPerService(NEEDS), { settingsMax: 199, defaults: defaults(74) }), null);
  assert.deepEqual(problemOf(DEPLOYMENT, settingsPerService(NEEDS), { settingsMax: 199, defaults: defaults(75) }), {
    code: "vibe64_app_package_too_many_settings",
    message: "mobilynet takes a release of at most 100 settings, the names its needs' links fill among them, and the release of web and computers "
      + "would have 101: 91 it declares and 10 its links fill. Give fewer Environment defaults in genesis/stack.md (the coding agent can do this), "
      + "Save, then deploy to production."
  });

  // A name the release declares or its needs fill, by a name mobilynet gives every process, bash holds read-only, or that
  // isn't a setting's name: a binding's or a service's - Setting line's.
  const badBinding = { ...NEEDS, resources: NEEDS.resources.map((one) => (one.id === "database" ? { ...one, bindings: { ...one.bindings, host: "_DB_HOST" } } : one)) };
  assert.deepEqual(problemOf(DEPLOYMENT, settingsPerService(badBinding), { needs: badBinding, settingsMax: 199 }), {
    code: "vibe64_production_setting_reserved",
    message: "genesis/stack.md names _DB_HOST for the release of service web, which isn't a setting's name at mobilynet: a letter, then up to 63 "
      + "letters, digits and underscores. Name it otherwise in genesis/stack.md (the coding agent can do this), Save, then deploy to production."
  });
  const uid = { ...DEPLOYMENT, services: DEPLOYMENT.services.map((one) => (one.id === "computers" ? { ...one, settings: { UID: "1000" } } : one)) };
  // Built alone, its release fixes its - Setting lines.
  const uidNeeds = { ...NEEDS, services: NEEDS.services.map((one) => (one.id === "computers" ? { ...one, builtWith: "computers", settings: { UID: "1000" } } : one)) };
  assert.match(problemOf(uid, settingsPerService(uidNeeds), { needs: uidNeeds, settingsMax: 199 }).message,
    /^genesis\/stack\.md names UID for the release of service computers, which bash holds read-only in every process of the app/u);
});

test("Production gives a service the domain's other names as APP_REDIRECT_HOSTS, comma-separated, beside APP_PUBLIC_URL; with none it gives no such setting; no Env entry may set it", () => {
  const declared = settingsPerService(NEEDS, []).web;
  const given = (aliases) => settingValues({ declared, env: {}, domain: "app.example.com", aliases, trustedProxies: "10.0.0.0/8", port: 3000 });
  const both = given(["www.app.example.com", "app.example.org"]);
  assert.equal(both.settings.APP_REDIRECT_HOSTS, "www.app.example.com,app.example.org");
  assert.equal(both.settings.APP_PUBLIC_URL, "https://app.example.com");
  assert.equal(Object.hasOwn(both.secrets, "APP_REDIRECT_HOSTS"), false);
  for (const none of [[], undefined]) {
    const values = given(none);
    assert.equal(Object.hasOwn(values.settings, "APP_REDIRECT_HOSTS"), false, JSON.stringify(none));
    assert.notEqual(values.hash, both.hash, "the settings' hash follows the names");
  }
  assert.equal(given([]).hash, given(undefined).hash);
  // Its release declares no such setting: what a release is made of is the code and the Stack alone.
  assert.equal(Object.hasOwn(stackSettingsPerService(NEEDS).web, "APP_REDIRECT_HOSTS"), false);
  assert.match(envEntryProblem({ key: "APP_REDIRECT_HOSTS" }, NEEDS), /APP_REDIRECT_HOSTS is set by Production itself/u);
});

// mobilynet tells each app the addresses its edge reaches it from (MOBILYNET_EDGE_ADDRESSES), which JSKIT believes while
// TRUSTED_PROXIES is unset; a provider whose balancer reaches the service from its own network names it (the adapter's
// trustedProxies), and only there is a service given TRUSTED_PROXIES.
test("Production gives TRUSTED_PROXIES only where the provider names the proxies in front of a service; no release declares it, and no Env entry may set it", () => {
  const declared = settingsPerService(NEEDS, []).web;
  assert.equal(Object.hasOwn(declared, "TRUSTED_PROXIES"), false);
  assert.equal(Object.hasOwn(stackSettingsPerService(NEEDS).web, "TRUSTED_PROXIES"), false);
  const given = (trustedProxies) => settingValues({ declared, env: {}, domain: "app.example.com", trustedProxies, port: 3000 });
  for (const none of [undefined, ""]) {
    const values = given(none);
    assert.equal(Object.hasOwn(values.settings, "TRUSTED_PROXIES"), false, JSON.stringify(none));
    assert.equal(values.settings.APP_PUBLIC_URL, "https://app.example.com");
  }
  const behindBalancer = given("loopback,10.0.0.0/16");
  assert.equal(behindBalancer.settings.TRUSTED_PROXIES, "loopback,10.0.0.0/16");
  assert.equal(Object.hasOwn(behindBalancer.secrets, "TRUSTED_PROXIES"), false);
  assert.notEqual(behindBalancer.hash, given(undefined).hash, "the settings' hash follows the names");
  assert.match(envEntryProblem({ key: "TRUSTED_PROXIES" }, NEEDS), /TRUSTED_PROXIES is set by Production itself/u);
});

test("the release's service script runs the service its V64_SERVICE names, whose script serves with the environment mobilynet gives it; its migrate task's runs that service's migrate script", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-deploy-serve-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { scripts } = servicePackages({ app: "memobot", deployment: DEPLOYMENT, needs: NEEDS, settings: settingsPerService(NEEDS, ENV) });
  // npm and node stand in for the app's own: npm records the step, node what the service was given.
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "npm"), `#!/bin/sh\necho "npm $*" >> "${root}/steps"\n`);
  await writeFile(path.join(bin, "node"), `#!/bin/sh\necho "node $*" >> "${root}/steps"\nenv | grep -E '^(V64_|MEMOBOT_COMPUTERS_|DB_HOST=)' | sort > "${root}/given"\n`);
  await Promise.all(["npm", "node"].map((file) => chmod(path.join(bin, file), 0o755)));
  const release = path.join(root, "release");
  await mkdir(path.join(release, "vibe64-app"), { recursive: true });
  for (const [file, text] of Object.entries(scripts)) await writeFile(path.join(release, file), text);
  // An instance of a service: the release's one service script, with what mobilynet gives the App Service's processes,
  // the V64_SERVICE and - Setting lines the engine brings it among them.
  const run = async (script, env) => {
    await rm(path.join(root, "given"), { force: true });
    await rm(path.join(root, "steps"), { force: true });
    await exec("bash", [script], { cwd: release, timeout: SCRIPT_LIMIT_MS, env: { PATH: `${bin}:${process.env.PATH}`, ...env } });
    return { given: await readFile(path.join(root, "given"), "utf8").then((text) => text.trim().split("\n"), () => []), steps: await readFile(path.join(root, "steps"), "utf8") };
  };
  const computers = await run("vibe64-app/serve.sh", { V64_SERVICE: "computers", MEMOBOT_COMPUTERS_AGENT: "1", DB_HOST: "db.internal", V64_INSTANCE_ID: "c-0a1b" });
  assert.deepEqual(computers.given, ["DB_HOST=db.internal", "MEMOBOT_COMPUTERS_AGENT=1", "V64_INSTANCE_ID=c-0a1b", "V64_SERVICE=computers"], "as it is given");
  assert.equal(computers.steps, "node bin/memobot-server.js serve\n", "no service migrates");
  const web = await run("vibe64-app/serve.sh", { V64_SERVICE: "web" });
  assert.deepEqual([web.given, web.steps], [["V64_SERVICE=web"], "node bin/memobot-server.js serve\n"]);
  // Without its V64_SERVICE, or with one the release has no script for, it stops, naming why.
  for (const env of [{}, { V64_SERVICE: "nothing" }]) {
    await assert.rejects(run("vibe64-app/serve.sh", env), (error) => error.code === 1
      && error.stderr.includes(`V64_SERVICE is "${env.V64_SERVICE ?? ""}", and this release runs web or computers: the deploy gives each App Service its own.`));
  }
  // The migrate task's dispatcher picks the service's migrate script alike, which migrates.
  const migrated = await run("vibe64-app/migrate.sh", { V64_SERVICE: "computers" });
  assert.equal(migrated.steps, "npm --prefix .memobot-server-generated/app run db:migrate\n");
  for (const text of Object.values(scripts)) assert.doesNotMatch(text, /jq|settings\.json|_mobilynet/u, "no script reads the settings");
});

test("a role's steps run one line each in the build script, so the first that fails stops it before the next step and Build", async (t) => {
  // Joined with &&, a failed first step never stopped the script (bash ignores set -e for a command left of &&): the
  // build went on to Build and could succeed on a release whose Prepare failed.
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-deploy-steps-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const deployment = vibe64DeploymentInspection({
    environment: { stackHash: "sha256:stack", resources: MEMOBOT_RESOURCES },
    section: {
      status: "ready", stackHash: "sha256:stack", components: [], source: "project",
      lines: MEMOBOT_DEPLOYMENT_LINES.flatMap((line) => (line.startsWith("- Prepare ") ? ["- Prepare `Check the lock`: `npm` `run` `deploy:check`", line] : [line]))
    }
  });
  const { needs } = needsOfStack(deployment, { preferredAlternative, resourceKindIsDatabase });
  const { scripts } = servicePackages({ app: "memobot", deployment, needs, settings: settingsPerService(needs, ENV) });
  // npm records each step; the lock check fails.
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "npm"), `#!/bin/sh\necho "npm $*" >> "${root}/steps"\n[ "$2" != deploy:check ] || exit 3\n`);
  await chmod(path.join(bin, "npm"), 0o755);
  const release = path.join(root, "release");
  await mkdir(path.join(release, "vibe64-app"), { recursive: true });
  for (const [file, text] of Object.entries(scripts)) await writeFile(path.join(release, file), text);
  await assert.rejects(exec("bash", ["vibe64-app/build.sh"], { cwd: release, timeout: SCRIPT_LIMIT_MS, env: { PATH: `${bin}:${process.env.PATH}` } }), (error) => error.code === 3);
  assert.equal(await readFile(path.join(root, "steps"), "utf8"), "npm run deploy:check\n");
});
