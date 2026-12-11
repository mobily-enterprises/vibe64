import assert from "node:assert/strict";
import test from "node:test";

import {
  parseVibe64DeploymentLines,
  parseVibe64OutputsLines,
  parseVibe64WorkspaceSetupLines
} from "../../packages/vibe64-genesis/src/server/index.js";

const READY = "- Ready when: `GET` `/api/health` returns `200`";

function webOutputTarget({
  defaultTarget = true,
  id = "app",
  label = "Run app",
  protocol = "vibe64.preview-identity.command.v1",
  previewIdentity = true
} = {}) {
  return [
    `### Target \`${id}\`: ${label}`,
    "",
    ...(defaultTarget ? ["- Default."] : []),
    "- Mode: `interactive`",
    "- Workdir: `.`",
    "- Runtimes: `nodejs`",
    "- Prepare `Generate assets`: `npm` `run` `prepare`",
    "- Run `Develop`: `npm` `run` `develop` `--` `--host={host}` `--port={port}`",
    "",
    "#### Presentation",
    "",
    "- Kind: `web`",
    "- Preferred port: `3000`",
    "- URL path: `/`",
    READY,
    ...(previewIdentity
      ? [
          "",
          "#### Preview identity",
          "",
          "- Command: `tools/preview-identity`",
          `- Protocol: \`${protocol}\``,
          "- Identity types: `email` `user-id`",
          "- Enabled environment: `AUTH_DEV_BYPASS_ENABLED`",
          "- Secret environment: `AUTH_DEV_BYPASS_SECRET`",
          "- Runtimes: `nodejs`",
          "- Timeout ms: `10000`"
        ]
      : [])
  ];
}

function deploymentLines(overrides = {}) {
  return [
    ...(overrides.workdir === undefined ? ["- Workdir: `.`"] : [`- Workdir: \`${overrides.workdir}\``]),
    "- Runtimes: `nodejs`",
    ...(overrides.recreate === false ? [] : ["- Recreate on restore: `node_modules` `packages/*/node_modules`"]),
    ...(overrides.ready === false ? [] : [READY]),
    ...(overrides.steps || [
      "- Prepare `Install`: `npm` `ci`",
      "- Build `Build`: `npm` `run` `build`",
      "- Migrate `Migrate`: `npm` `run` `db:prepare`",
      "- Serve `Start`: `npm` `start`"
    ])
  ];
}

test("Workspace setup Markdown normalizes exact argv, paths, and conditions", () => {
  assert.deepEqual(parseVibe64WorkspaceSetupLines([
    "- Prepare `Install backend` with `php` `composer` in `backend` when `backend/composer.json` exists: `composer` `install` `--no-interaction`",
    "- Prepare `Install frontend` with `nodejs` in `frontend` if `frontend/package.json` exists: `npm` `install`"
  ]), [{
    label: "Install backend",
    argv: ["composer", "install", "--no-interaction"],
    runtimeRequirements: ["php", "composer"],
    workdir: "backend",
    condition: {
      pathExists: "backend/composer.json",
      onMissing: "wait"
    }
  }, {
    label: "Install frontend",
    argv: ["npm", "install"],
    runtimeRequirements: ["nodejs"],
    workdir: "frontend",
    condition: {
      pathExists: "frontend/package.json",
      onMissing: "skip"
    }
  }]);
  assert.deepEqual(parseVibe64WorkspaceSetupLines(["- Nothing."]), []);
});

test("Workspace setup names the files a step reads after from: paths, folders and * or ** globs", () => {
  assert.deepEqual(parseVibe64WorkspaceSetupLines([
    "- Prepare `Install dependencies` from `package.json` `package-lock.json` `packages/*/package.json` with `nodejs` when `package.json` exists: `npm` `install`",
    "- Prepare `Migrate database` from `database/migrations` `**/schema.sql` with `php` in `api`: `php` `artisan` `migrate`",
    "- Prepare `Build assets` with `nodejs`: `npm` `run` `build`"
  ]), [{
    label: "Install dependencies",
    inputs: ["package.json", "package-lock.json", "packages/*/package.json"],
    argv: ["npm", "install"],
    runtimeRequirements: ["nodejs"],
    workdir: ".",
    condition: { pathExists: "package.json", onMissing: "wait" }
  }, {
    label: "Migrate database",
    inputs: ["database/migrations", "**/schema.sql"],
    argv: ["php", "artisan", "migrate"],
    runtimeRequirements: ["php"],
    workdir: "api"
  }, {
    // Without from, a step names nothing it reads: it has no inputs at all.
    label: "Build assets",
    argv: ["npm", "run", "build"],
    runtimeRequirements: ["nodejs"],
    workdir: "."
  }]);
  const invalid = [
    "- Prepare `Install` from with `nodejs`: `npm` `install`",
    "- Prepare `Install` from package.json with `nodejs`: `npm` `install`",
    "- Prepare `Install` from `package.json`: `npm` `install`",
    "- Prepare `Install` with `nodejs` from `package.json`: `npm` `install`",
    "- Prepare `Install` from `../package.json` with `nodejs`: `npm` `install`",
    "- Prepare `Install` from `/package.json` with `nodejs`: `npm` `install`",
    "- Prepare `Install` from `.` with `nodejs`: `npm` `install`",
    "- Prepare `Install` from `packages//package.json` with `nodejs`: `npm` `install`",
    "- Prepare `Install` from `package?.json` with `nodejs`: `npm` `install`",
    "- Prepare `Install` from `package.json` `package.json` with `nodejs`: `npm` `install`"
  ];
  for (const entry of invalid) {
    assert.throws(
      () => parseVibe64WorkspaceSetupLines([entry]),
      (error) => error?.code === "VIBE64_WORKSPACE_SETUP_INVALID" &&
        /Exact grammar: vibe64-helper spec workspace-setup\.$/u.test(error.message),
      entry
    );
  }
});

test("Workspace setup marks only a Prepare database step as the database's, which Staging leaves out", () => {
  assert.deepEqual(parseVibe64WorkspaceSetupLines([
    "- Prepare `Install dependencies` with `nodejs`: `npm` `ci`",
    "- Prepare database `Prepare development database` with `nodejs` if `scripts/prepare.js` exists: `npm` `run` `db:prepare`",
    "- Prepare database `Migrate database` from `database/migrations` with `php`: `php` `artisan` `migrate`"
  ]), [{
    label: "Install dependencies",
    argv: ["npm", "ci"],
    runtimeRequirements: ["nodejs"],
    workdir: "."
  }, {
    label: "Prepare development database",
    database: true,
    argv: ["npm", "run", "db:prepare"],
    runtimeRequirements: ["nodejs"],
    workdir: ".",
    condition: { pathExists: "scripts/prepare.js", onMissing: "skip" }
  }, {
    label: "Migrate database",
    database: true,
    inputs: ["database/migrations"],
    argv: ["php", "artisan", "migrate"],
    runtimeRequirements: ["php"],
    workdir: "."
  }]);
  for (const entry of [
    "- Prepare Database `Migrate` with `nodejs`: `npm` `run` `db:migrate`",
    "- Prepare databases `Migrate` with `nodejs`: `npm` `run` `db:migrate`",
    "- Prepare database: `npm` `run` `db:migrate`",
    "- Prepare `Migrate` database with `nodejs`: `npm` `run` `db:migrate`"
  ]) {
    assert.throws(
      () => parseVibe64WorkspaceSetupLines([entry]),
      (error) => error?.code === "VIBE64_WORKSPACE_SETUP_INVALID",
      entry
    );
  }
});

test("Workspace setup rejects shell strings, traversal, and malformed runtimes", () => {
  const invalid = [
    "- Prepare `Install` with `nodejs`: `npm install`",
    "- Prepare `Install` with `nodejs`: npm install",
    "- Prepare `Install` with `nodejs` in `../outside`: `npm` `install`",
    "- Prepare `Install` with `Node.js`: `npm` `install`",
    "- Prepare `Install` with `nodejs`: `/usr/bin/npm` `install`",
    "- Prepare `Install` with `nodejs` when `../package.json` exists: `npm` `install`"
  ];
  for (const entry of invalid) {
    assert.throws(
      () => parseVibe64WorkspaceSetupLines([entry]),
      (error) => error?.code === "VIBE64_WORKSPACE_SETUP_INVALID"
    );
  }
});

test("Outputs Markdown normalizes web targets and preview identity without a shell", () => {
  const parsed = parseVibe64OutputsLines([
    ...webOutputTarget(),
    "",
    ...webOutputTarget({
      defaultTarget: false,
      id: "admin",
      label: "Run admin",
      previewIdentity: false
    })
  ]);

  assert.equal(parsed.version, 1);
  assert.deepEqual(parsed.targets.map(({ id, default: isDefault }) => ({ id, isDefault })), [
    { id: "app", isDefault: true },
    { id: "admin", isDefault: false }
  ]);
  assert.deepEqual(parsed.targets[0].steps.map(({ role }) => role), ["prepare", "run"]);
  assert.deepEqual(parsed.targets[0].presentation, {
    kind: "web",
    preferredPort: 3000,
    urlPath: "/",
    readiness: {
      kind: "http",
      method: "GET",
      path: "/api/health",
      status: 200
    }
  });
  assert.deepEqual(parsed.targets[0].previewIdentity, {
    command: ["tools/preview-identity"],
    environment: {
      enabled: "AUTH_DEV_BYPASS_ENABLED",
      secret: "AUTH_DEV_BYPASS_SECRET"
    },
    identityTypes: ["email", "user-id"],
    protocol: "vibe64.preview-identity.command.v1",
    runtimes: ["nodejs"],
    timeoutMs: 10_000
  });
  assert.deepEqual(parseVibe64OutputsLines(["- Nothing."]), { version: 1, targets: [] });
});

test("Outputs normalizes terminal and finite targets with declared downloads", () => {
  const parsed = parseVibe64OutputsLines([
    "### Target `calculator`: Run calculator",
    "",
    "- Default.",
    "- Mode: `interactive`",
    "- Workdir: `.`",
    "- Runtimes: `cpp`",
    "- Prepare `Configure`: `cmake` `-S` `.` `-B` `build` `-G` `Ninja`",
    "- Build `Compile`: `cmake` `--build` `build`",
    "- Run `Calculator`: `./build/calculator`",
    "",
    "#### Presentation",
    "",
    "- Kind: `terminal`",
    "",
    "#### Download `linux-binary`",
    "",
    "- Path: `build/calculator`",
    "- Name: `calculator-linux-x86_64`",
    "- Media type: `application/octet-stream`",
    "",
    "### Target `archive`: Build archive",
    "",
    "- Mode: `finite`",
    "- Runtimes: `shell`",
    "- Build `Archive`: `tools/build-archive`",
    "",
    "#### Download `archive`",
    "",
    "- Path: `dist/app.tar.gz`",
    "- Name: `app.tar.gz`",
    "- Media type: `application/gzip`"
  ]);

  assert.deepEqual(parsed.targets[0].presentation, { kind: "terminal" });
  assert.deepEqual(parsed.targets[0].downloads, [{
    id: "linux-binary",
    path: "build/calculator",
    name: "calculator-linux-x86_64",
    mediaType: "application/octet-stream"
  }]);
  assert.equal(parsed.targets[1].mode, "finite");
  assert.equal(parsed.targets[1].presentation, null);
  assert.deepEqual(parsed.targets[1].steps.map(({ role }) => role), ["build"]);
});

test("Outputs rejects ambiguous targets and unsafe process declarations", () => {
  const invalid = [
    [...webOutputTarget(), "", ...webOutputTarget()],
    [...webOutputTarget(), "", ...webOutputTarget({ id: "admin" })],
    webOutputTarget().map((line) => line === "- Workdir: `.`" ? "- Workdir: `../outside`" : line),
    webOutputTarget().map((line) => line === "- Preferred port: `3000`" ? "- Preferred port: `80`" : line),
    webOutputTarget().map((line) => line === "- URL path: `/`" ? "- URL path: `https://example.invalid`" : line),
    webOutputTarget().filter((line) => line !== READY),
    webOutputTarget().map((line) => line.includes("--host={host}") ? "- Run `Develop`: `npm` `run` `develop` `{unknown}`" : line),
    webOutputTarget().map((line) => line === "- Runtimes: `nodejs`" ? "- Runtimes: `Node.js`" : line),
    webOutputTarget().filter((line) => line !== "- Mode: `interactive`"),
    webOutputTarget().map((line) => line === "- Kind: `web`" ? "- Kind: `desktop`" : line)
  ];
  for (const lines of invalid) {
    assert.throws(
      () => parseVibe64OutputsLines(lines),
      (error) => error?.code === "VIBE64_OUTPUTS_INVALID"
    );
  }
});

test("Outputs accepts preview identity only for web targets with the current protocol", () => {
  for (const protocol of [
    "genesis.preview-identity.command.v1",
    "vibe64.preview-identity.command.v0",
    "another.protocol"
  ]) {
    assert.throws(
      () => parseVibe64OutputsLines(webOutputTarget({ protocol })),
      (error) => error?.code === "VIBE64_OUTPUTS_INVALID"
    );
  }
});

test("Deployment Markdown normalizes the exact ordered publication recipe", () => {
  assert.deepEqual(parseVibe64DeploymentLines(deploymentLines()), {
    version: 1,
    artifact: {
      disposablePaths: ["node_modules", "packages/*/node_modules"]
    },
    workdir: ".",
    runtimeRequirements: ["nodejs"],
    generatedSecrets: [],
    setupCode: "",
    sandboxAllowances: [],
    packages: [],
    instances: { max: 1 },
    readiness: {
      kind: "http",
      method: "GET",
      path: "/api/health",
      status: 200
    },
    steps: [
      { label: "Install", argv: ["npm", "ci"], role: "prepare" },
      { label: "Build", argv: ["npm", "run", "build"], role: "build" },
      { label: "Migrate", argv: ["npm", "run", "db:prepare"], role: "migrate" },
      { label: "Start", argv: ["npm", "start"], role: "serve" }
    ],
    buildCache: [],
    machineSetup: "",
    // Without `### Service` headings, the Deployment is one public service.
    services: [{
      id: "web",
      summary: "",
      exposure: "public",
      reached: "any",
      serve: { label: "Start", argv: ["npm", "start"] },
      readyWhen: { method: "GET", path: "/api/health", status: 200 },
      instances: { min: 1, max: 1, production: 1 },
      atLeast: null,
      reaches: [],
      settings: {},
      packages: [],
      sandboxAllowances: []
    }],
    deploymentResources: {}
  });
  assert.deepEqual(parseVibe64DeploymentLines(["- Nothing."]), {
    version: 1,
    artifact: { disposablePaths: [] },
    workdir: ".",
    runtimeRequirements: [],
    generatedSecrets: [],
    setupCode: "",
    sandboxAllowances: [],
    packages: [],
    instances: { max: 1 },
    readiness: null,
    steps: [],
    buildCache: [],
    machineSetup: "",
    services: [],
    deploymentResources: {}
  });
  assert.deepEqual(parseVibe64DeploymentLines([
    "- Generated secrets: `AUTH_LOCAL_SESSION_SECRET` `OIDC_HUB_SECRET`",
    ...deploymentLines()
  ]).generatedSecrets, ["AUTH_LOCAL_SESSION_SECRET", "OIDC_HUB_SECRET"]);
  assert.deepEqual(parseVibe64DeploymentLines([
    "- Generated secrets: `SESSION_SECRET`",
    "- Setup code: `FIRST_ACCOUNT_SETUP_CODE`",
    ...deploymentLines()
  ]), {
    ...parseVibe64DeploymentLines(deploymentLines()),
    generatedSecrets: ["SESSION_SECRET"],
    setupCode: "FIRST_ACCOUNT_SETUP_CODE"
  });
  // What the application's own commands and service may do beyond an
  // ordinary sandbox, in a stable order whatever order the line names it.
  assert.deepEqual(parseVibe64DeploymentLines([
    "- Sandbox allows: `gvisor` `fuse`",
    ...deploymentLines()
  ]), {
    ...parseVibe64DeploymentLines(deploymentLines()),
    sandboxAllowances: ["fuse", "gvisor"],
    services: [{ ...parseVibe64DeploymentLines(deploymentLines()).services[0], sandboxAllowances: ["fuse", "gvisor"] }]
  });
  assert.deepEqual(parseVibe64DeploymentLines(["- Sandbox allows: `gvisor`", ...deploymentLines()]).sandboxAllowances,
    ["gvisor"]);
  // The system packages the application needs beyond its runtimes, by their nixpkgs names (an attribute, or one of
  // its outputs after ^), in the order the line names them.
  assert.deepEqual(parseVibe64DeploymentLines([
    "- Packages: `git` `gnutar` `python313Packages.pip` `gcc-unwrapped^lib` `hunspellDicts.en_GB-ise`",
    ...deploymentLines()
  ]), {
    ...parseVibe64DeploymentLines(deploymentLines()),
    packages: ["git", "gnutar", "python313Packages.pip", "gcc-unwrapped^lib", "hunspellDicts.en_GB-ise"]
  });
  const many = Array.from({ length: 200 }, (_, at) => `package${at}`);
  assert.deepEqual(parseVibe64DeploymentLines([`- Packages: ${many.map((name) => `\`${name}\``).join(" ")}`,
    ...deploymentLines()]).packages, many);
  // How many identical copies a host may run behind one address: one unless
  // the application says more, never guessed from its source.
  assert.deepEqual(parseVibe64DeploymentLines(["- Instances: up to `4`", ...deploymentLines()]), {
    ...parseVibe64DeploymentLines(deploymentLines()),
    instances: { max: 4 },
    services: [{ ...parseVibe64DeploymentLines(deploymentLines()).services[0], instances: { min: 1, max: 4, production: 1 } }]
  });
  for (const lines of [
    ["- Instances: up to `0`", ...deploymentLines()],
    ["- Instances: up to `101`", ...deploymentLines()],
    ["- Instances: up to `four`", ...deploymentLines()],
    ["- Instances: up to `2` `3`", ...deploymentLines()],
    ["- Instances: up to `2`", "- Instances: up to `3`", ...deploymentLines()]
  ]) {
    assert.throws(() => parseVibe64DeploymentLines(lines), (error) => error?.code === "VIBE64_DEPLOYMENT_INVALID", lines[0]);
  }
});

test("Deployment rejects unsafe paths, shell strings, placeholders, missing proof, and phase reordering", () => {
  const invalid = [
    deploymentLines({ workdir: "../escape" }),
    deploymentLines({ ready: false }),
    [
      "- Recreate on restore: `../node_modules`",
      READY,
      "- Prepare `Install`: `npm` `ci`",
      "- Serve `Start`: `npm` `start`"
    ],
    deploymentLines({ steps: [
      "- Build `Build`: `npm` `run` `build`",
      "- Prepare `Late install`: `npm` `ci`",
      "- Serve `Start`: `npm` `start`"
    ] }),
    deploymentLines({ steps: [
      "- Serve `Start`: `npm` `start`",
      "- Build `Late build`: `npm` `run` `build`"
    ] }),
    deploymentLines({ steps: ["- Serve `Start`: `npm start`"] }),
    ["- Generated secrets: `session_secret`", ...deploymentLines()],
    ["- Generated secrets: `A` `A`", ...deploymentLines()],
    ["- Generated secrets: `A`", "- Generated secrets: `B`", ...deploymentLines()],
    ["- Generated secrets: SESSION_SECRET", ...deploymentLines()],
    ["- Setup code: `setup_code`", ...deploymentLines()],
    ["- Setup code: `A` `B`", ...deploymentLines()],
    ["- Setup code: `A`", "- Setup code: `B`", ...deploymentLines()],
    ["- Setup code: SETUP_CODE", ...deploymentLines()],
    ["- Generated secrets: `SESSION_SECRET` `SETUP_CODE`", "- Setup code: `SETUP_CODE`", ...deploymentLines()],
    ["- Sandbox allows: `docker`", ...deploymentLines()],
    ["- Sandbox allows: `gvisor` `gvisor`", ...deploymentLines()],
    ["- Sandbox allows: `gvisor`", "- Sandbox allows: `fuse`", ...deploymentLines()],
    ["- Sandbox allows: gvisor", ...deploymentLines()],
    ["- Sandbox allows: `GVISOR`", ...deploymentLines()],
    ["- Sandbox allows: ", ...deploymentLines()],
    ["- Packages: `git` `git`", ...deploymentLines()],
    ["- Packages: `git`", "- Packages: `jq`", ...deploymentLines()],
    ["- Packages: git", ...deploymentLines()],
    ["- Packages: ", ...deploymentLines()],
    ["- Packages: `git; rm`", ...deploymentLines()],
    ["- Packages: `../git`", ...deploymentLines()],
    ["- Packages: `gcc^lib^dev`", ...deploymentLines()],
    ["- Packages: `gcc^`", ...deploymentLines()],
    [`- Packages: ${Array.from({ length: 201 }, (_, at) => `\`package${at}\``).join(" ")}`, ...deploymentLines()],
    deploymentLines({ steps: ["- Serve `Start`: `php` `artisan` `serve` `--port={port}`"] })
  ];
  for (const lines of invalid) {
    assert.throws(
      () => parseVibe64DeploymentLines(lines),
      (error) => error?.code === "VIBE64_DEPLOYMENT_INVALID"
    );
  }
});

test("Deployment leaves APP_ENV to the host and refuses SIDE_EFFECTS, which it replaced, in a step, generated secret or setup code", () => {
  const refusals = {
    APP_ENV: /Deployment never sets APP_ENV: the host gives every step the environment it deploys to\. Remove APP_ENV from Deployment\./u,
    SIDE_EFFECTS: /SIDE_EFFECTS was replaced by APP_ENV, which the host gives every step\. Remove SIDE_EFFECTS from Deployment\./u
  };
  for (const [name, refusal] of Object.entries(refusals)) {
    for (const lines of [
      deploymentLines({ steps: [`- Serve \`Start\`: \`env\` \`${name}=live\` \`node\` \`server.js\``] }),
      deploymentLines({ steps: [`- Migrate \`Seed\`: \`env\` \`${name}=staging\` \`npm\` \`run\` \`seed\``, "- Serve `Start`: `npm` `start`"] }),
      [`- Generated secrets: \`${name}\``, ...deploymentLines()],
      [`- Setup code: \`${name}\``, ...deploymentLines()]
    ]) {
      assert.throws(() => parseVibe64DeploymentLines(lines),
        (error) => error?.code === "VIBE64_DEPLOYMENT_INVALID" && refusal.test(error.message), lines.join("\n"));
    }
    // Another variable that only contains the name is the project's own.
    assert.equal(parseVibe64DeploymentLines(deploymentLines({ recreate: false,
      steps: [`- Serve \`Start\`: \`env\` \`MY_${name}=live\` \`npm\` \`start\``] })).steps.length, 1);
  }
});

test("Deployment leaves STAGING_REACHES_REAL_PEOPLE to the host, in a step, generated secret or setup code", () => {
  const refusal = /^Deployment never sets STAGING_REACHES_REAL_PEOPLE: the host gives it to a Staging only while the project's owner marks that real people use that Staging\. Remove STAGING_REACHES_REAL_PEOPLE from Deployment\./u;
  const name = "STAGING_REACHES_REAL_PEOPLE";
  for (const lines of [
    deploymentLines({ steps: [`- Serve \`Start\`: \`env\` \`${name}=true\` \`node\` \`server.js\``] }),
    deploymentLines({ steps: [`- Migrate \`Seed\`: \`env\` \`${name}=true\` \`npm\` \`run\` \`seed\``, "- Serve `Start`: `npm` `start`"] }),
    [`- Generated secrets: \`${name}\``, ...deploymentLines()],
    [`- Setup code: \`${name}\``, ...deploymentLines()]
  ]) {
    assert.throws(() => parseVibe64DeploymentLines(lines), (error) => {
      assert.equal(error?.code, "VIBE64_DEPLOYMENT_INVALID", lines.join("\n"));
      assert.match(error.message, refusal, lines.join("\n"));
      return true;
    });
  }
});

test("all Vibe64 operation parsers reject the retired JSON representation", () => {
  const json = ["```json vibe64.retired.v1", "{\"version\":1}", "```"];
  for (const [parse, code] of [
    [parseVibe64WorkspaceSetupLines, "VIBE64_WORKSPACE_SETUP_INVALID"],
    [parseVibe64OutputsLines, "VIBE64_OUTPUTS_INVALID"],
    [parseVibe64DeploymentLines, "VIBE64_DEPLOYMENT_INVALID"]
  ]) {
    assert.throws(() => parse(json), (error) => error?.code === code);
  }
});
