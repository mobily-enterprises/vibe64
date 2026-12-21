import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createStudioProjectContext } from "../../packages/vibe64-core/src/server/studioProjectContext.js";
import {
  developmentDatabaseNameFromInput,
  normalizeDevelopmentDatabaseName,
  projectMetadataFromInput,
  writeProjectMetadata
} from "../../packages/vibe64-core/src/server/studioProjectRecords.js";
import { createService } from "../../packages/vibe64-project/src/server/service.js";
import { projectServiceCollaborators, withTemporaryRoot } from "./vibe64TestHelpers.js";

// A project's metadata as a save writes it (projectMetadataFromInput), its repository given by the defaults.
const repositoryDefaults = { defaultRepositoryBranch: "main", defaultRepositoryMode: "managed_git" };
const saved = (developmentDatabaseName) => projectMetadataFromInput({ developmentDatabaseName }, repositoryDefaults);

const refusal = { code: "vibe64_development_database_name_reserved", message: /kept for Vibe64's test databases/u };

// Test databases are named v64t_<hash> and v64b_<hash>, so a saved development database name never takes either prefix.
test("a development database name starting v64t_ or v64b_ is refused at save, as kept for Vibe64's test databases", () => {
  for (const name of ["v64t_x", "v64b_x"]) {
    assert.throws(() => developmentDatabaseNameFromInput(name), refusal, name);
    assert.throws(() => saved(name), refusal, name);
  }
});

test("names that only look alike are accepted", () => {
  for (const name of ["v64_x", "v64tx", "v64_t_x", "shop_v64t_x"]) {
    assert.equal(developmentDatabaseNameFromInput(name), name);
    assert.equal(saved(name).developmentDatabaseName, name);
  }
});

// A record saved before the refusal (or written by hand) may already hold such a name. Reading it never throws, so
// the catalogue still lists every project; the host's provisioning explains the name when it is used.
test("a stored reserved name is read as it is, the catalogue lists every project, and saving it is still refused", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-reserved-database-name-"));
  try {
    const context = createStudioProjectContext({
      explicitProjectsRoot: path.join(root, "projects"),
      env: {},
      home: root
    });
    for (const slug of ["alpha-app", "held-app", "zulu-app"]) {
      await context.createWorkspaceProjectRecord({ slug });
    }
    const recordPath = context.projectRecordPathForSlug("held-app");
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    await writeFile(recordPath, `${JSON.stringify({ ...record, developmentDatabaseName: "v64t_x" }, null, 2)}\n`, "utf8");

    const listed = await context.listWorkspaceProjects();
    assert.deepEqual(listed.projects.map((project) => project.slug), ["alpha-app", "held-app", "zulu-app"]);
    assert.equal(listed.projects.find((project) => project.slug === "held-app").developmentDatabaseName, "v64t_x");
    assert.equal((await context.readWorkspaceProject({ slug: "held-app" })).project.developmentDatabaseName, "v64t_x");
    assert.equal(normalizeDevelopmentDatabaseName("v64t_x"), "v64t_x");

    // Another change to the project keeps the stored name; only a name given as input is refused.
    await context.updateWorkspaceProjectMetadata({ developmentDatabaseScope: "project", slug: "held-app" });
    assert.equal((await context.readWorkspaceProjectState({ slug: "held-app" })).metadata.developmentDatabaseName, "v64t_x");
    for (const slug of ["held-app", "alpha-app"]) {
      await assert.rejects(() => context.updateWorkspaceProjectMetadata({ developmentDatabaseName: "v64b_y", slug }), refusal);
    }
    await assert.rejects(() => context.createWorkspaceProjectRecord({ developmentDatabaseName: "v64t_z", slug: "new-app" }), refusal);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// A record is read as it is only inside the catalogue: no option of a save reaches that reading.
test("a save refuses a reserved name whatever options it is given", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-reserved-database-name-write-"));
  try {
    const recordPath = path.join(root, "project.json");
    const options = { ...repositoryDefaults, stored: true };
    await assert.rejects(() => writeProjectMetadata(recordPath, { developmentDatabaseName: "v64t_x" }, options), refusal);
    await assert.rejects(() => readFile(recordPath, "utf8"), { code: "ENOENT" }, "nothing is written");
    assert.throws(() => projectMetadataFromInput({ developmentDatabaseName: "v64b_x" }, options), refusal);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

/**
 * A project service on a managed host whose provider names project databases `name`, with one project, Held, as
 * current; `requests` counts the provider's answers.
 */
async function managedProject(temporaryRoot, name) {
  const projectContext = createStudioProjectContext({
    env: process.env,
    explicitManagedSourceRoot: path.join(temporaryRoot, "managed-source"),
    explicitProjectsRoot: path.join(temporaryRoot, "projects"),
    explicitSystemRoot: path.join(temporaryRoot, "system"),
    home: temporaryRoot
  });
  const requests = [];
  const service = createService({ ...projectServiceCollaborators(), logger: console,
    env: {},
    projectContext,
    resourceEnvironmentProvider: {
      developmentDatabaseNameForProject(input) {
        requests.push(input.slug);
        return name;
      },
      async environmentForResources() {
        return { environment: {} };
      },
      managedDevelopmentDatabase: true
    }
  });
  assert.equal((await service.createProject({ name: "Held" })).ok, true);
  return { projectContext, requests, service };
}

// A project saved before the refusal keeps its reserved name: sharing its database saves only the scope.
test("sharing a project's database keeps a stored reserved name, never saving it again", async () => {
  await withTemporaryRoot(async (temporaryRoot) => {
    const { projectContext, requests, service } = await managedProject(temporaryRoot, "unit_held");
    const recordPath = projectContext.projectRecordPathForSlug("held");
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    await writeFile(recordPath, `${JSON.stringify({ ...record, developmentDatabaseName: "v64t_x" }, null, 2)}\n`, "utf8");

    const saved = await service.saveDevelopmentDatabaseScope({ scope: "project" });
    assert.equal(saved.ok, true, JSON.stringify(saved.errors));
    assert.equal(saved.scope, "project");
    assert.deepEqual(requests, [], "a stored name is never asked for again");
    const { metadata } = await projectContext.readWorkspaceProjectState({ slug: "held" });
    assert.deepEqual([metadata.developmentDatabaseName, metadata.developmentDatabaseScope], ["v64t_x", "project"]);
  });
});

// The provider's answer is saved through the project's record, which refuses a reserved name before writing anything.
test("a reserved name from the host's provider is refused when it is saved, and nothing is saved", async () => {
  await withTemporaryRoot(async (temporaryRoot) => {
    const { projectContext, requests, service } = await managedProject(temporaryRoot, "v64t_p");

    const saved = await service.saveDevelopmentDatabaseScope({ scope: "project" });
    assert.equal(saved.ok, false);
    assert.equal(saved.errors[0].code, refusal.code);
    assert.deepEqual(requests, ["held"]);
    const { metadata } = await projectContext.readWorkspaceProjectState({ slug: "held" });
    assert.equal(Object.hasOwn(metadata, "developmentDatabaseName"), false);
    assert.notEqual(metadata.developmentDatabaseScope, "project");

    const defaults = await service.managedDevelopmentDatabaseDefaults({
      projectContextRoot: path.join(temporaryRoot, "projects", "other"),
      slug: "other"
    });
    const created = await service.createProject({ ...defaults, name: "Other" });
    assert.equal(created.ok, false);
    assert.equal(created.errors[0].code, refusal.code);
    assert.deepEqual((await projectContext.listWorkspaceProjects()).projects.map((project) => project.slug), ["held"]);
  });
});
