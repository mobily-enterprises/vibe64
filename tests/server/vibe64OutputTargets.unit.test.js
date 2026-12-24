import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  parseVibe64OutputsLines,
  resolveVibe64OutputParameters,
  vibe64OutputsInspection
} from "../../packages/vibe64-genesis/src/server/outputs.js";
import {
  __testables as vibe64OutputTargetsTestables,
  createVibe64OutputTargetTerminalSpec,
  inspectVibe64OutputsForContext,
  inspectVibe64WorkspaceSetupForContext,
  listVibe64OutputTargets,
  vibe64RuntimePacks
} from "../../packages/vibe64-terminals/src/server/vibe64OutputTargets.js";
import {
  SESSION_SOURCE_PATH_AUTHORITY_MANAGED
} from "../../packages/vibe64-core/src/server/sessionSourcePath.js";
import { __testables as runtimePacksTestables } from "../../packages/vibe64-execution/src/server/runtime/runtimePacks.js";
import {
  addGenesisStack,
  initializeGenesisProject,
  inspectVibe64Outputs,
  inspectVibe64WorkspaceSetup
} from "../../packages/vibe64-genesis/src/server/index.js";
import { createProjectRepositories } from "../../packages/vibe64-project/src/server/projectRepositories.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { recordChildProcessStarts } from "./childProcessStarts.js";
import {
  __testables as outputTargetLaunchContextTestables,
  listOutputTargets,
  managedPreviewLaunchPlan
} from "../../packages/vibe64-terminals/src/server/outputTargetLaunchContext.js";

const { vibe64OutputCommand, vibe64OutputTargetView, vibe64WebOutputDescriptor } = vibe64OutputTargetsTestables;
const { runtimePackManagedCommands } = runtimePacksTestables;
const { workspaceSetupLaunchDisabledReason } = outputTargetLaunchContextTestables;

function outputsInspection(targets = []) {
  return {
    components: ["unit"],
    diagnostics: [],
    resources: [],
    runtimeRequirements: [...new Set(targets.flatMap((target) => target.runtimeRequirements || []))],
    stackHash: "sha256:unit",
    status: targets.length ? "ready" : "unconfigured",
    targets
  };
}

function webOutputTarget(overrides = {}) {
  return {
    available: true,
    default: true,
    disabledReason: null,
    downloads: [],
    id: "app",
    label: "Run app",
    mode: "interactive",
    presentation: {
      kind: "web",
      // Random among files run at once, below every host's ephemeral range (portBelowEphemeralRange's reason).
      preferredPort: 24_000 + crypto.randomInt(8_000),
      readiness: {
        kind: "http",
        method: "GET",
        path: "/api/health",
        status: 200
      },
      urlPath: "/catalogue"
    },
    runtimeRequirements: ["nodejs"],
    source: "project",
    steps: [{
      argv: ["npm", "run", "dev", "--", "--host={host}", "--port={port}"],
      label: "Start app",
      role: "run"
    }],
    workdir: ".",
    ...overrides
  };
}

test("the C and C++ pack owns every advertised compiler, build, binary, and debugger command", () => {
  assert.deepEqual(runtimePackManagedCommands("cpp"), [
    "addr2line",
    "ar",
    "as",
    "c++",
    "c++filt",
    "cc",
    "clang",
    "clang++",
    "cmake",
    "cpack",
    "cpp",
    "ctest",
    "g++",
    "gcc",
    "gcore",
    "gdb",
    "gdb-add-index",
    "gdbserver",
    "gprof",
    "gstack",
    "ld",
    "ld.bfd",
    "ld.gold",
    "ld.lld",
    "ld64.lld",
    "lld",
    "lld-link",
    "lldb",
    "lldb-dap",
    "lldb-server",
    "make",
    "ninja",
    "nm",
    "objcopy",
    "objdump",
    "pkg-config",
    "ranlib",
    "readelf",
    "size",
    "strings",
    "strip",
    "wasm-ld"
  ]);
});

function outputTargetView(overrides = {}) {
  return {
    available: true,
    default: true,
    disabledReason: "",
    downloads: [],
    id: "app",
    label: "Run app",
    mode: "interactive",
    presentation: { kind: "web" },
    ...overrides
  };
}

async function outputContext(t) {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-genesis-output-"));
  t.after(() => rm(temporaryRoot, {
    force: true,
    recursive: true
  }));
  const projectContextRoot = path.join(temporaryRoot, "namespace");
  const sourceRoot = path.join(
    projectContextRoot,
    "sessions",
    "active",
    "session-unit",
    "source"
  );
  await mkdir(sourceRoot, { recursive: true });
  return {
    projectEnvironment: {
      DB_PASSWORD: "managed-project-value"
    },
    runtime: {
      adapter: null,
      async resolvePromptEnvironment() {
        return { DB_PASSWORD: "do-not-return-this" };
      }
    },
    session: {
      metadata: {
        repository_mode: "local_source",
        source_kind: "session_clone",
        source_path: sourceRoot,
        source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
      },
      projectContextRoot,
      sessionId: "session-unit",
      sessionRoot: path.join(temporaryRoot, "state", "session-unit")
    },
    targetRoot: projectContextRoot
  };
}

test("Vibe64 abstract runtimes map only through Vibe64-owned pinned packs", () => {
  assert.deepEqual(vibe64RuntimePacks(["nodejs", "php", "composer", "cpp", "awsebcli"]), {
    available: true,
    disabledReason: "",
    runtimes: ["node26", "php", "composer", "cpp", "awsebcli"],
    unsupported: []
  });
  assert.deepEqual(vibe64RuntimePacks([
    "python", "ruby", "go", "java", "kotlin", "csharp", "rust", "sqlite", "shell"
  ]), {
    available: true,
    disabledReason: "",
    runtimes: ["python", "ruby", "go", "java", "kotlin", "csharp", "rust", "cpp", "sqlite"],
    unsupported: []
  });
  assert.deepEqual(vibe64RuntimePacks(["future-runtime"]), {
    available: false,
    disabledReason: "Vibe64 does not provide a pinned runtime for: future-runtime.",
    runtimes: [],
    unsupported: ["future-runtime"]
  });
});

test("Vibe64 output argv substitution remains shell-safe", () => {
  assert.equal(
    vibe64OutputCommand([
      "tool",
      "--host={host}",
      "--port",
      "{port}",
      "$(touch /tmp/not-run)",
      "it's-safe"
    ], {
      host: "127.0.0.1",
      port: 4123
    }),
    "tool --host=127.0.0.1 --port 4123 '$(touch /tmp/not-run)' 'it'\\''s-safe'"
  );
});

test("web output descriptors retain web-only identity and readiness details", () => {
  const previewIdentity = {
    command: [".vibe64/preview-identity"],
    identityTypes: ["user"],
    runtimes: ["nodejs"]
  };
  const descriptor = vibe64WebOutputDescriptor(webOutputTarget({ previewIdentity }), {
    port: 4123,
    worktreePath: "/tmp/vibe64-genesis-output"
  });

  assert.deepEqual(descriptor.previewIdentity, {
    ...previewIdentity,
    runtimes: ["node26"]
  });
  // Agents validate managed app identity types against these declared types.
  assert.deepEqual(vibe64OutputTargetView(webOutputTarget({ previewIdentity })).identityTypes, ["user"]);
  assert.equal(Object.hasOwn(vibe64OutputTargetView(webOutputTarget()), "identityTypes"), false);
  assert.deepEqual(descriptor.readiness, {
    kind: "http",
    method: "GET",
    path: "/api/health",
    status: 200
  });
});

test("neutral sessions list output targets without exposing resource values or source paths", async (t) => {
  const context = await outputContext(t);
  let received = null;
  const targets = await listVibe64OutputTargets(context, {
    inspect(input) {
      received = input;
      return outputsInspection([
        webOutputTarget({
          downloads: [{
            id: "bundle",
            mediaType: "application/zip",
            name: "bundle.zip",
            path: "dist/bundle.zip"
          }]
        }),
        webOutputTarget({
          available: false,
          default: false,
          disabledReason: "MySQL needs one of: DB_PASSWORD.",
          id: "blocked",
          label: "Blocked app"
        })
      ]);
    }
  });

  assert.equal(received.projectRoot, context.session.metadata.source_path);
  assert.equal(received.environment.DB_PASSWORD, "managed-project-value");
  assert.deepEqual(targets, [outputTargetView({
    downloads: [{
      id: "bundle",
      mediaType: "application/zip",
      name: "bundle.zip"
    }]
  }), {
    available: false,
    disabledReason: "MySQL needs one of: DB_PASSWORD.",
    downloads: [],
    id: "blocked",
    label: "Blocked app",
    mode: "interactive",
    presentation: { kind: "web" }
  }]);
  assert.doesNotMatch(JSON.stringify(targets), /dist\/bundle|do-not-return-this/u);
});

test("blocked empty Outputs preserve their actionable inspection diagnostic", async (t) => {
  const context = await outputContext(t);
  const diagnostic = {
    code: "STACK_SECTION_AMBIGUOUS",
    message: "Selected Stack components provide competing `Outputs` sections: component:jskit, component:laravel. Add one project `## Outputs` section to select the exact declaration.",
    details: {
      name: "Outputs",
      sources: ["component:jskit", "component:laravel"]
    }
  };
  const outputs = vibe64OutputsInspection({
    environment: { diagnostics: [], stackHash: "sha256:unit" },
    section: {
      diagnostics: [diagnostic],
      lines: [],
      stackHash: "sha256:unit",
      status: "blocked"
    }
  });
  assert.equal(outputs.status, "blocked");
  assert.deepEqual(outputs.targets, []);
  const options = { inspect: () => outputs };
  const expectedError = { code: diagnostic.code, message: diagnostic.message };

  await t.test("context inspection", async () => {
    await assert.rejects(inspectVibe64OutputsForContext(context, options), expectedError);
  });
  await t.test("target listing", async () => {
    await assert.rejects(listVibe64OutputTargets(context, options), expectedError);
  });
  await t.test("target specification", async () => {
    await assert.rejects(createVibe64OutputTargetTerminalSpec({
      context,
      outputTargetId: "app"
    }, options), expectedError);
  });
});

test("genuinely unconfigured Outputs remain an empty target list", async (t) => {
  const context = await outputContext(t);
  for (const section of [
    { lines: [], status: "unconfigured" },
    { lines: ["- Nothing."], status: "ready" }
  ]) {
    const outputs = vibe64OutputsInspection({
      environment: { diagnostics: [], stackHash: "sha256:unit" },
      section: { ...section, diagnostics: [], stackHash: "sha256:unit" }
    });
    const options = { inspect: () => outputs };
    const inspection = await inspectVibe64OutputsForContext(context, options);
    assert.equal(inspection.status, "unconfigured");
    assert.deepEqual(inspection.targets, []);
    assert.deepEqual(await listVibe64OutputTargets(context, options), []);
  }
});

test("a missing Stack resource says what to set and where, or that Vibe64 is still preparing it", () => {
  const section = { diagnostics: [], stackHash: "sha256:unit", status: "ready", source: "project",
    lines: ["### Target `app`: Run app", "- Default.", "- Mode: `interactive`", "- Runtimes: `nodejs`", "- Run `Start`: `npm` `run` `dev`",
      "#### Presentation", "- Kind: `web`", "- Ready when: `GET` `/` returns `200`"] };
  const missing = (details) => ({ diagnostics: [{ code: "STACK_RESOURCE_MISSING", message: "Stack component project requires database: DB_DATABASE.",
    details: { component: "project", resource: "database", ...details } }], stackHash: "sha256:unit" });
  const reason = (environment, options = {}) => vibe64OutputsInspection({ environment, section, ...options }).targets[0].disabledReason;
  assert.equal(reason(missing({ alternatives: ["DB_DATABASE"], missing: [["DB_DATABASE"]] })),
    "This app needs its database before Preview can start: set DB_DATABASE in Dash → Dev Env, then press Check again.");
  assert.equal(reason(missing({ alternatives: ["DB_NAME + DB_HOST + DB_PASSWORD", "DATABASE_URL"], missing: [["DB_PASSWORD"], ["DATABASE_URL"]] })),
    "This app needs its database before Preview can start: set DB_PASSWORD, or DATABASE_URL in Dash → Dev Env, then press Check again.");
  assert.equal(reason(missing({ alternatives: ["DB_DATABASE"], missing: [["DB_DATABASE"]] }), { resourcesPreparing: true }),
    "Vibe64 is still setting up this app's database. Preview can start when workspace setup finishes; then press Check again.");
});

test("a missing bucket leaves Outputs runnable in development, while a missing database still blocks them", async (t) => {
  const context = await outputContext(t);
  const section = { diagnostics: [], stackHash: "sha256:unit", status: "ready", source: "project",
    lines: ["### Target `app`: Run app", "- Default.", "- Mode: `interactive`", "- Runtimes: `nodejs`", "- Run `Start`: `npm` `run` `dev`",
      "#### Presentation", "- Kind: `web`", "- Ready when: `GET` `/` returns `200`"] };
  const declaration = (id, kind, bindings) => ({ component: "project", resource: { id, kind, optionalBindings: {},
    environmentAlternatives: [{ allowEmpty: [], bindings, preferred: true }] } });
  const files = declaration("files", "bucket", { accessKeyId: "SHOP_FILES_S3_ACCESS_KEY_ID", bucket: "SHOP_FILES_S3_BUCKET",
    endpoint: "SHOP_FILES_S3_ENDPOINT", region: "SHOP_FILES_S3_REGION", secretAccessKey: "SHOP_FILES_S3_SECRET_ACCESS_KEY" });
  const database = declaration("database", "postgresql", { url: "DATABASE_URL" });
  // Genesis's STACK_RESOURCE_MISSING for a declaration none of whose names is set.
  const missing = ({ component, resource }) => {
    const names = Object.values(resource.environmentAlternatives[0].bindings);
    return { code: "STACK_RESOURCE_MISSING", message: `Stack component ${component} requires ${resource.id}: ${names.join(" + ")}.`,
      details: { alternatives: [names.join(" + ")], component, missing: [names], resource: resource.id } };
  };
  const inspect = (resources, diagnostics = resources.map(missing)) => vibe64OutputsInspection({
    environment: { diagnostics, resources, stackHash: "sha256:unit" },
    section
  });

  const withoutBucket = inspect([files]);
  assert.equal(withoutBucket.status, "ready");
  assert.deepEqual(withoutBucket.diagnostics, []);
  assert.equal(withoutBucket.targets[0].available, true);
  assert.equal(withoutBucket.targets[0].disabledReason, null);
  assert.deepEqual(withoutBucket.resources, [files], "the bucket is still declared");
  assert.deepEqual(await listVibe64OutputTargets(context, { inspect: () => withoutBucket }), [outputTargetView()]);

  const databaseDisabledReason = "This app needs its database before Preview can start: set DATABASE_URL in Dash → Dev Env, then press Check again.";
  for (const resources of [[database], [database, files], [files, database]]) {
    const blocked = inspect(resources);
    assert.equal(blocked.status, "blocked");
    assert.deepEqual(blocked.diagnostics.map(({ details }) => details.resource), ["database"]);
    assert.equal(blocked.targets[0].available, false);
    assert.equal(blocked.targets[0].disabledReason, databaseDisabledReason, "the reason names the database alone");
    assert.deepEqual(await createVibe64OutputTargetTerminalSpec({ context, outputTargetId: "app" }, { inspect: () => blocked }),
      { ok: false, message: databaseDisabledReason });
  }

  // Only a missing bucket is dropped: another diagnostic naming its id still blocks.
  const other = { code: "UNIT_OTHER_DIAGNOSTIC", message: "Something else about files.", details: { resource: "files" } };
  assert.deepEqual(inspect([files], [other]).diagnostics, [other]);
});

test("configured blocked Outputs keep disabled targets without exposing private inputs", async (t) => {
  const context = await outputContext(t);
  const disabledReason = "MySQL needs one of: DB_PASSWORD.";
  const outputs = vibe64OutputsInspection({
    environment: {
      diagnostics: [{ code: "STACK_RESOURCE_MISSING", message: disabledReason }],
      stackHash: "sha256:unit"
    },
    section: {
      diagnostics: [],
      lines: [
        "### Target `app`: Run app",
        "- Default.",
        "- Mode: `interactive`",
        "- Workdir: `private-workdir`",
        "- Runtimes: `nodejs`",
        "- Run `Start app`: `npm` `run` `dev`",
        "#### Presentation",
        "- Kind: `web`",
        "- Ready when: `GET` `/api/health` returns `200`",
        "#### Download `bundle`",
        "- Path: `dist/bundle.zip`",
        "- Name: `bundle.zip`",
        "- Media type: `application/zip`"
      ],
      source: "component:jskit",
      stackHash: "sha256:unit",
      status: "ready"
    }
  });
  const received = [];
  const options = {
    inspect(input) {
      received.push(input);
      return outputs;
    }
  };
  assert.equal((await inspectVibe64OutputsForContext(context, options)).status, "blocked");
  const targets = await listVibe64OutputTargets(context, options);
  assert.deepEqual(targets, [outputTargetView({
    available: false,
    disabledReason,
    downloads: [{ id: "bundle", mediaType: "application/zip", name: "bundle.zip" }]
  })]);
  assert.deepEqual(await createVibe64OutputTargetTerminalSpec({
    context,
    outputTargetId: "app"
  }, options), { ok: false, message: disabledReason });
  assert.equal(received.length, 3);
  for (const input of received) {
    assert.equal(input.projectRoot, context.session.metadata.source_path);
    assert.equal(input.environment.DB_PASSWORD, "managed-project-value");
  }
  assert.doesNotMatch(
    JSON.stringify(targets),
    /private-workdir|dist\/bundle|component:jskit|do-not-return-this|managed-project-value/u
  );
});

test("missing Genesis Stack leaves Outputs and workspace setup unconfigured", async (t) => {
  const context = await outputContext(t);
  const inspect = async () => {
    const error = new Error("Run genesis init first.");
    error.code = "STACK_REQUIRED";
    throw error;
  };

  assert.deepEqual(await inspectVibe64OutputsForContext(context, { inspect }), {
    status: "unconfigured",
    targets: []
  });
  assert.deepEqual(await inspectVibe64WorkspaceSetupForContext({ ...context, project: { inspectWorkspaceSetup: inspect } }), {
    recipeHash: "",
    status: "unconfigured",
    steps: []
  });
});

// Preview's status and Project settings read them on every poll and load, and each process a request starts holds up
// the whole server.
test("a session's Outputs, workspace setup and connected inputs read its source as Genesis's root, starting no process", async (t) => {
  const context = await outputContext(t);
  const projectRoot = context.session.metadata.source_path;
  execFileSync("git", ["init", "-q", "--initial-branch=main"], { cwd: projectRoot });
  await initializeGenesisProject({ projectRoot });
  await addGenesisStack({ pieces: ["jskit"], projectRoot });
  const environment = { ...(await context.runtime.resolvePromptEnvironment()), ...context.projectEnvironment };
  const [expectedOutputs, expectedSetup] = await Promise.all([
    inspectVibe64Outputs({ environment, projectRoot }),
    inspectVibe64WorkspaceSetup({ environment, projectRoot })
  ]);
  const project = createProjectRepositories({ env: {}, logger: silentLogger, publishProjectChanged: async () => {}, selection: {} });
  const processes = recordChildProcessStarts();
  let outputs;
  let setup;
  let adapters;
  try {
    [outputs, setup, adapters] = await Promise.all([
      inspectVibe64OutputsForContext(context),
      inspectVibe64WorkspaceSetupForContext({ ...context, project }),
      project.inspectConnectedAdapters({ environment, session: context.session })
    ]);
  } finally {
    processes.stop();
  }
  assert.deepEqual(processes.starts, []);
  assert.deepEqual(adapters, []);
  assert.deepEqual([outputs.status, outputs.stackHash], [expectedOutputs.status, expectedOutputs.stackHash]);
  assert.deepEqual([setup.status, setup.recipeHash], [expectedSetup.status, expectedSetup.recipeHash]);
});

test("workspace setup disables outputs only for a failed current recipe", () => {
  assert.equal(workspaceSetupLaunchDisabledReason({
    workspaceSetup: {
      diagnostic: "npm install failed",
      recipeHash: "sha256:recipe",
      status: "failed"
    }
  }, {
    recipeHash: "sha256:recipe",
    status: "ready"
  }), "npm install failed");
  assert.equal(workspaceSetupLaunchDisabledReason({
    workspaceSetup: {
      diagnostic: "stale failure",
      recipeHash: "sha256:old",
      status: "failed"
    }
  }, {
    recipeHash: "sha256:new",
    status: "ready"
  }), "");
});

test("a stop recorded before any recipe holds Preview back even when inspection says ready", () => {
  const ready = { recipeHash: "sha256:recipe", status: "ready" };
  assert.equal(workspaceSetupLaunchDisabledReason({
    workspaceSetup: { diagnostic: "Two workspace recipes match.", recipeHash: "", status: "ambiguous" }
  }, ready), "Two workspace recipes match.");
  assert.equal(workspaceSetupLaunchDisabledReason({
    workspaceSetup: { diagnostic: "Connected project vibe64: not ready", recipeHash: "", status: "failed" }
  }, ready), "Connected project vibe64: not ready");
  const waiting = "Select Prepare workspace to copy this session's connected repositories with your GitHub account.";
  assert.equal(workspaceSetupLaunchDisabledReason({
    workspaceSetup: { currentLabel: "Prepare connected repositories", diagnostic: waiting, recipeHash: "", status: "required" }
  }, ready), waiting, "connected preparation waiting for a person holds Preview back");
  assert.equal(workspaceSetupLaunchDisabledReason({
    workspaceSetup: { currentLabel: "", diagnostic: "Run this session's declared setup steps after updating its source.", recipeHash: "", status: "required" }
  }, ready), "", "preparation required after a source change stays the launch's to run");
});

test("a Preview start names an available declared web target", () => {
  const web = (id, overrides = {}) => ({ id, available: true, presentation: { kind: "web" }, ...overrides });
  const unavailable = (outputTargetId, outputTargets) => managedPreviewLaunchPlan({ outputTargetId, outputTargets });
  const refusal = (outputTargetId) => ({
    code: "vibe64_preview_target_unavailable",
    error: `Preview target ${outputTargetId} must be an available declared web target.`,
    ready: false
  });
  assert.deepEqual(unavailable("missing", [web("app")]), refusal("missing"));
  assert.deepEqual(unavailable("app", [web("app", { available: false, disabledReason: "Fix setup." })]), refusal("app"));
  assert.deepEqual(unavailable("cli", [web("app"), { id: "cli", available: true, presentation: { kind: "terminal" } }]),
    refusal("cli"));
  assert.deepEqual(unavailable("app", [web("app")]), { forceRestart: false, outputTargetId: "app", ready: false });
});

test("a Preview restart needs its previous target still available, and says why it is not", () => {
  const web = (id, overrides = {}) => ({ id, available: true, presentation: { kind: "web" }, ...overrides });
  const restart = (outputTargets) => managedPreviewLaunchPlan({
    outputTargets, previewStatus: { lastOutputTarget: { id: "app" } }, restart: true
  });
  assert.deepEqual(restart([web("admin")]), {
    error: "The previous managed preview output target is no longer available.",
    ready: false
  }, "a restart never starts another target in place of one that is gone");
  assert.deepEqual(restart([
    web("app", { available: false, disabledReason: "Fix setup." }),
    web("admin", { available: false, disabledReason: "Admin needs its database." })
  ]), { error: "Fix setup.", ready: false }, "a restart says why its own target is unavailable");
  assert.deepEqual(restart([web("app")]), { forceRestart: true, outputTargetId: "app", ready: false });
});

test("a pending workspace recipe remains runnable so the request can prepare it", async (t) => {
  const context = await outputContext(t);
  context.session.workspaceSetup = { status: "unconfigured" };

  context.project = {
    inspectWorkspaceSetup: () => ({
      recipeHash: "sha256:install",
      status: "ready",
      steps: [{
        argv: ["npm", "install"],
        label: "Install dependencies",
        runtimeRequirements: ["nodejs"],
        workdir: "."
      }]
    })
  };

  assert.deepEqual(await listOutputTargets(context, {
    inspectOutputs: () => outputsInspection([webOutputTarget()])
  }), [outputTargetView()]);
});

test("an Outputs inspection already made serves the launch views without composing the Stack again", async (t) => {
  const context = await outputContext(t);
  context.session.workspaceSetup = { status: "unconfigured" };
  context.project = { inspectWorkspaceSetup: () => ({ recipeHash: "", status: "unconfigured", steps: [] }) };
  const inspection = Promise.resolve(outputsInspection([webOutputTarget()]));
  assert.deepEqual(await listOutputTargets(context, {
    inspectOutputs: () => assert.fail("The Outputs were already inspected."),
    outputs: inspection
  }), [outputTargetView()]);
});

test("web outputs translate through the existing private web-preview terminal seam", async (t) => {
  const context = await outputContext(t);
  const sourceSubdirectory = path.join(context.session.metadata.source_path, "web");
  await mkdir(sourceSubdirectory);
  const target = webOutputTarget({
    steps: [{
      argv: ["npm", "run", "prepare"],
      label: "Prepare app",
      role: "prepare"
    }, {
      argv: ["npm", "run", "dev", "--", "--host={host}", "--port={port}"],
      label: "Start app",
      role: "run"
    }],
    workdir: "web"
  });
  const spec = await createVibe64OutputTargetTerminalSpec({
    context,
    outputTargetId: target.id
  }, {
    inspect: () => outputsInspection([target])
  });
  t.after(() => spec.releasePortReservation?.());

  assert.equal(spec.ok, true);
  assert.equal(spec.stackHash, "sha256:unit");
  assert.equal(spec.cwd, sourceSubdirectory);
  assert.deepEqual(spec.runtimes, ["node26"]);
  assert.equal(spec.metadata.vibe64OutputsSource, "project");
  assert.equal(spec.metadata.outputPresentationKind, "web");
  assert.equal(spec.metadata.urlPath, "/catalogue");
  assert.match(spec.commandPreview, /npm run prepare/u);
  assert.match(spec.commandPreview, /--host=127\.0\.0\.1/u);
  assert.match(spec.commandPreview, new RegExp(`--port=${spec.metadata.port}`, "u"));
  assert.match(spec.args().join(" "), /VIBE64_LAUNCH_READY_V1/u);
  assert.match(spec.args().join(" "), /VIBE64_OUTPUT_RESULTS_READY_V1/u);
  assert.deepEqual(spec.metadata.readiness, target.presentation.readiness);
});

test("PHP web outputs receive the readiness probe runtime without changing their application contract", async (t) => {
  const context = await outputContext(t);
  const target = webOutputTarget({
    runtimeRequirements: ["php"],
    steps: [{
      argv: ["php", "artisan", "serve", "--host={host}", "--port={port}"],
      label: "Start Laravel",
      role: "run"
    }]
  });
  const spec = await createVibe64OutputTargetTerminalSpec({
    context,
    outputTargetId: target.id
  }, {
    inspect: () => outputsInspection([target])
  });
  t.after(() => spec.releasePortReservation?.());

  assert.equal(spec.ok, true);
  assert.deepEqual(spec.runtimes, ["php", "node26"]);
  assert.deepEqual(spec.metadata.vibe64RuntimeRequirements, ["php"]);
  assert.match(spec.commandPreview, /php artisan serve/u);
  assert.match(spec.args().join(" "), /VIBE64_LAUNCH_READY_V1/u);
});

test("terminal outputs use a generic PTY spec and exact declared runtimes", async (t) => {
  const context = await outputContext(t);
  const target = webOutputTarget({
    id: "cli",
    label: "Run CLI",
    presentation: { kind: "terminal" },
    runtimeRequirements: ["cpp"],
    steps: [{
      argv: ["./build/example"],
      label: "Run example",
      role: "run"
    }]
  });
  const spec = await createVibe64OutputTargetTerminalSpec({
    context,
    outputTargetId: target.id
  }, {
    inspect: () => outputsInspection([target])
  });

  assert.equal(spec.ok, true);
  assert.equal(spec.stackHash, "sha256:unit");
  assert.equal(spec.command, "bash");
  assert.deepEqual(spec.runtimes, ["cpp"]);
  assert.equal(spec.metadata.outputPresentationKind, "terminal");
  assert.equal(spec.reuseRunning, true);
  assert.match(spec.args[1], /exec \.\/build\/example/u);
  // A login shell can reorder PATH; the script restores the tool PATH Vibe64 resolved.
  assert.equal(spec.args[1].split("\n")[1], "if [ -n \"${VIBE64_TOOL_PATH:-}\" ]; then export PATH=\"$VIBE64_TOOL_PATH\"; fi");
});

for (const kind of ["terminal", "web"]) {
  test(`${kind} output specs accept '..build' and reject outside workdirs`, async (t) => {
    const context = await outputContext(t);
    const sourceRoot = context.session.metadata.source_path;
    const buildDirectory = path.join(sourceRoot, "..build");
    const outsideDirectory = path.resolve(sourceRoot, "../outside");
    await mkdir(buildDirectory);
    await mkdir(outsideDirectory);
    const outputs = vibe64OutputsInspection({
      environment: { diagnostics: [], stackHash: "sha256:unit" },
      section: {
        diagnostics: [],
        lines: [
          "### Target `app`: Run app",
          "- Mode: `interactive`",
          "- Workdir: `..build`",
          "- Runtimes: `nodejs`",
          "- Run `Start app`: `npm` `run` `dev`",
          "#### Presentation",
          `- Kind: \`${kind}\``,
          ...(kind === "web" ? ["- Ready when: `GET` `/api/health` returns `200`"] : [])
        ],
        source: "project",
        stackHash: "sha256:unit",
        status: "ready"
      }
    });
    assert.equal(outputs.status, "ready");
    assert.equal(outputs.targets[0].workdir, "..build");

    await t.test("accepts a declared ..build directory", async (t) => {
      const spec = await createVibe64OutputTargetTerminalSpec({
        context,
        outputTargetId: "app"
      }, { inspect: () => outputs });
      t.after(() => spec.releasePortReservation?.());

      assert.equal(spec.ok, true, spec.message);
      assert.equal(spec.cwd, buildDirectory);
    });

    // Bypass the parser's rejection to exercise each terminal-spec containment guard.
    for (const [label, workdir] of [
      ["parent directory", ".."],
      ["relative outside directory", "../outside"],
      ["absolute outside directory", outsideDirectory]
    ]) {
      await t.test(`rejects ${label}`, async (t) => {
        const spec = await createVibe64OutputTargetTerminalSpec({
          context,
          outputTargetId: "app"
        }, {
          inspect: () => outputsInspection([{ ...outputs.targets[0], workdir }])
        });
        t.after(() => spec.releasePortReservation?.());

        assert.equal(spec.ok, false);
        assert.match(spec.message, /workdir is outside the session source\./u);
      });
    }
  });
}

test("finite outputs build once and declare immutable result inputs", async (t) => {
  const context = await outputContext(t);
  const target = webOutputTarget({
    downloads: [{
      id: "binary",
      mediaType: "application/octet-stream",
      name: "hello",
      path: "build/hello"
    }],
    id: "build",
    label: "Build binary",
    mode: "finite",
    presentation: null,
    runtimeRequirements: ["cpp"],
    steps: [{
      argv: ["cmake", "--build", "build"],
      label: "Build binary",
      role: "build"
    }]
  });
  const spec = await createVibe64OutputTargetTerminalSpec({
    context,
    outputTargetId: target.id
  }, {
    inspect: () => outputsInspection([target])
  });

  assert.equal(spec.ok, true);
  assert.equal(spec.stackHash, "sha256:unit");
  assert.equal(spec.reuseRunning, false);
  assert.deepEqual(spec.metadata.outputDownloads, target.downloads);
  assert.match(spec.args[1], /cmake --build build/u);
  assert.match(spec.args[1], /VIBE64_OUTPUT_RESULTS_READY_V1/u);
});

test("unsupported runtimes disable a target before terminal creation", async (t) => {
  const context = await outputContext(t);
  const target = webOutputTarget({ runtimeRequirements: ["future-runtime"] });

  assert.deepEqual(await listVibe64OutputTargets(context, {
    inspect: () => outputsInspection([target])
  }), [outputTargetView({
    available: false,
    disabledReason: "Vibe64 does not provide a pinned runtime for: future-runtime."
  })]);
  assert.deepEqual(await createVibe64OutputTargetTerminalSpec({
    context,
    outputTargetId: target.id
  }, {
    inspect: () => outputsInspection([target])
  }), {
    ok: false,
    message: "Vibe64 does not provide a pinned runtime for: future-runtime."
  });
});

test("environment setup applies to terminal and finite outputs without a database or web server", async (t) => {
  const context = await outputContext(t);
  for (const mode of ["interactive", "finite"]) {
    const lines = [
      "### Target `tool`: Run tool",
      `- Mode: \`${mode}\``,
      "- Runtimes: `nodejs`",
      ...(mode === "interactive"
        ? ["- Run `Execute`: `node` `tool.js`", "#### Presentation", "- Kind: `terminal`"]
        : ["- Build `Generate`: `node` `tool.js`", "#### Download `report`", "- Path: `report.txt`", "- Name: `report.txt`", "- Media type: `text/plain`"])
    ];
    const section = {
      status: "ready",
      stackHash: "sha256:unit",
      diagnostics: [],
      source: "project",
      lines
    };
    const outputs = vibe64OutputsInspection({
      environment: {
        stackHash: "sha256:unit",
        diagnostics: [{ code: "STACK_RESOURCE_MISSING", message: "Object storage requires OBJECT_STORE_TOKEN." }]
      },
      section
    });
    const [target] = await listVibe64OutputTargets(context, { inspect: () => outputs });
    assert.equal(target.available, false);
    assert.equal(target.presentation?.kind || null, mode === "interactive" ? "terminal" : null);
    assert.equal(target.mode, mode);
    const ready = vibe64OutputsInspection({
      environment: { stackHash: "sha256:unit", diagnostics: [] },
      section
    });
    const [readyTarget] = await listVibe64OutputTargets(context, { inspect: () => ready });
    assert.equal(readyTarget.available, true);
  }
});


const parameterLines = [
  '### Target `cli`: Run CLI',
  '- Mode: `interactive`',
  '- Runtimes: `nodejs`',
  '- Run `Print`: `node` `-e` `console.log(JSON.stringify(process.argv.slice(1)))` `--` `{parameter:message}` `--label={parameter:message}`',
  '#### Parameter `message`: Message',
  '- Default: `Hello world`',
  '- Description: `Text printed by the program.`',
  '- Required.',
  '#### Presentation',
  '- Kind: `terminal`'
];

test("declared parameters validate grammar and required values independently of presentation", () => {
  const target = parseVibe64OutputsLines(parameterLines).targets[0];
  assert.deepEqual(resolveVibe64OutputParameters(target), { message: "Hello world" });
  for (const supplied of [{ unknown: "x" }, { message: " " }, { message: 3 }, { message: "a\nb" }, { message: "a\0b" }, { message: "x".repeat(4097) }, null, []]) {
    assert.throws(() => resolveVibe64OutputParameters(target, supplied), { code: "VIBE64_OUTPUT_PARAMETERS_INVALID" });
  }
  for (const lines of [
    parameterLines.map((line) => line.replace("{parameter:message}", "{parameter:unknown}")),
    parameterLines.map((line) => line.replace("{parameter:message}", "{parameter:bad.id}")),
    [...parameterLines, '#### Parameter `message`: Duplicate'],
    parameterLines.map((line) => line.replace('`node`', '`{parameter:message}`')),
    parameterLines.map((line) => line.replace('{parameter:message}', '{host}')),
    parameterLines.map((line) => line.replace('- Required.', '- Required: `yes`')),
    parameterLines.map((line) => line.replace('{parameter:message}', 'literal').replace('--label={parameter:message}', 'literal'))
  ]) {
    assert.throws(() => parseVibe64OutputsLines(lines), { code: "VIBE64_OUTPUTS_INVALID" });
  }
});

test("parameterized terminal and finite commands preserve literal argv and configuration identity", async (t) => {
  const context = await outputContext(t);
  const target = parseVibe64OutputsLines(parameterLines).targets[0];
  const value = "spaces ' quotes \" $(printf INJECTED) `printf INJECTED` ; {port} {parameter:message}";
  const inspect = async () => outputsInspection([target]);
  const views = await listVibe64OutputTargets(context, { inspect });
  assert.deepEqual(views[0].parameters, target.parameters);
  const spec = await createVibe64OutputTargetTerminalSpec({ context, outputTargetId: "cli", outputParameters: { message: value } }, { inspect });
  assert.equal(spec.ok, true);
  assert.deepEqual(spec.metadata.outputParameters, { message: value });
  assert.deepEqual(spec.resourceWorkflow.configuration.parameters, { message: value });
  const output = execFileSync(spec.command, spec.args, { cwd: spec.cwd, encoding: "utf8" });
  assert.deepEqual(JSON.parse(output.trim().split("\n").at(-1)), [value, `--label=${value}`]);
  await assert.rejects(createVibe64OutputTargetTerminalSpec({ context, outputTargetId: "cli", outputParameters: { message: "" } }, { inspect }), { code: "VIBE64_OUTPUT_PARAMETERS_INVALID" });
  const finite = { ...target, mode: "finite", presentation: null, steps: target.steps.map((step) => ({ ...step, role: "build" })) };
  const built = await createVibe64OutputTargetTerminalSpec({ context, outputTargetId: "cli", outputParameters: { message: value } }, { inspect: async () => outputsInspection([finite]) });
  const buildOutput = execFileSync(built.command, built.args, { cwd: built.cwd, encoding: "utf8" });
  assert.ok(buildOutput.includes(JSON.stringify([value, `--label=${value}`])));
});

test("web parameter substitution does not expand placeholders inside supplied values", () => {
  const target = webOutputTarget({
    parameterValues: { project: "my project/{port}/$(printf unsafe)" },
    steps: [{ role: "run", label: "Start", argv: ["node", "server.js", "--project", "{parameter:project}", "--port", "{port}"] }]
  });
  const descriptor = vibe64WebOutputDescriptor(target, { port: 4321, worktreePath: "/tmp" });
  assert.equal(descriptor.commands[0].command, "node server.js --project 'my project/{port}/$(printf unsafe)' --port 4321");
  assert.deepEqual(descriptor.metadata.outputParameters, target.parameterValues);
});

const workerLines = [
  "### Target `e2e`: Browser tests",
  "- Mode: `interactive`",
  "- Data: `test`",
  "- Runtimes: `nodejs`",
  "- Prepare `Install`: `npm` `ci`",
  "- Run `Serve`: `node` `server.mjs` `--port={port}` `--workers={workers}`",
  "#### Presentation",
  "- Kind: `web`",
  "- URL path: `/`",
  "- Ready when: `GET` `/api/health` returns `200`"
];

test("only the Run step of a web target with test data takes {workers}, and only such a target serves workers", async () => {
  const target = parseVibe64OutputsLines(workerLines).targets[0];
  const placement = {
    code: "VIBE64_OUTPUTS_INVALID",
    message: /Only the Run step of a web output target with `- Data: test` may use the \{workers\} placeholder\./u
  };
  for (const lines of [
    workerLines.map((line) => line.replace("`test`", "`development`")),
    workerLines.filter((line) => !line.startsWith("- Data:")),
    workerLines.map((line) => line.replace("`npm` `ci`", "`npm` `ci` `--jobs={workers}`")),
    [...workerLines.slice(0, 5), "- Run `Serve`: `node` `cli.mjs` `{workers}`", "#### Presentation", "- Kind: `terminal`"]
  ]) {
    assert.throws(() => parseVibe64OutputsLines(lines), placement);
  }
  assert.throws(() => parseVibe64OutputsLines(workerLines.map((line) => line.replace("{workers}", "{worker}"))),
    { message: /supports only \{host\}, \{port\}, \{workers\}, and \{parameter:id\} placeholders/u });

  const plain = parseVibe64OutputsLines(workerLines.map((line) => line.replace(" `--workers={workers}`", ""))).targets[0];
  const views = await listVibe64OutputTargets({}, {
    outputs: {
      ...outputsInspection([target, { ...plain, id: "plain", label: "Plain" }]),
      resourceEstimates: { status: "ready", outputs: [{ targetId: "e2e", running: { typicalBytes: 1, highBytes: 300 * 1024 * 1024 } }] }
    }
  });
  assert.equal(views[0].servesWorkers, true);
  assert.equal(views[0].runningHighBytes, 300 * 1024 * 1024);
  assert.equal(views[0].workdir, ".", "its folder, where its last run's servers recorded their peak");
  assert.equal(Object.hasOwn(views[1], "servesWorkers"), false);
  assert.equal(Object.hasOwn(views[1], "runningHighBytes"), false);
  assert.equal(Object.hasOwn(views[1], "workdir"), false);
});

test("a test target serving workers renders {workers}, listens on consecutive ports, waits for each and records them", async (t) => {
  const context = await outputContext(t);
  const steps = (argv) => [{ argv, label: "Serve", role: "run" }];
  const target = webOutputTarget({ id: "e2e", dataMode: "test", steps: steps(["node", "server.mjs", "--port={port}", "--workers={workers}"]) });
  const plain = webOutputTarget({ id: "plain", default: false, dataMode: "test", steps: steps(["node", "server.mjs", "--port={port}"]) });
  const spec = async (outputTargetId, workers) => {
    const made = await createVibe64OutputTargetTerminalSpec({ context, outputTargetId, workers }, {
      inspect: () => outputsInspection([target, plain])
    });
    t.after(() => made.releasePortReservation?.());
    assert.equal(made.ok, true, JSON.stringify(made));
    return made;
  };

  const three = await spec("e2e", 3);
  const { port } = three.metadata;
  assert.match(three.commandPreview, new RegExp(`--port=${port} --workers=3`, "u"));
  assert.deepEqual(three.metadata.testWorkers, [0, 1, 2].map((index) => ({
    index, url: `http://127.0.0.1:${port + index}/catalogue`
  })));
  for (const index of [0, 1, 2]) {
    assert.ok(three.args().join(" ").includes(`http://127.0.0.1:${port + index}/api/health`), `readiness waits for ${port + index}`);
  }
  assert.equal(three.resourceWorkflow.configuration.workers, 3);

  // One server: today's launch, with nothing about workers in it.
  const one = await spec("e2e", 1);
  assert.match(one.commandPreview, /--workers=1/u);
  assert.equal(Object.hasOwn(one.metadata, "testWorkers"), false);
  assert.equal(Object.hasOwn(one.resourceWorkflow.configuration, "workers"), false);
  // A target whose Run step takes no {workers} serves one, whatever a run asks.
  const unasked = await spec("plain", 3);
  assert.equal(Object.hasOwn(unasked.metadata, "testWorkers"), false);
  assert.equal(Object.hasOwn(unasked.resourceWorkflow.configuration, "workers"), false);
  assert.ok(!unasked.args().join(" ").includes(`127.0.0.1:${unasked.metadata.port + 1}/api/health`));
});
