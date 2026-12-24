import assert from "node:assert/strict";
import test from "node:test";

import { createProjectDevelopmentDatabase } from "../../packages/vibe64-project/src/server/projectDevelopmentDatabase.js";

// The managed project database's name comes from the host; a host that answers nothing never lets an empty name
// become a project's database.
function developmentDatabase(nameForProject) {
  return createProjectDevelopmentDatabase({
    projectContext: {},
    resourceEnvironmentProvider: { managedDevelopmentDatabase: true, developmentDatabaseNameForProject: nameForProject },
    selection: { serviceDataRoot: () => "/service-data" },
    sessionWork: {}
  });
}

const input = { projectContextRoot: "/projects/notes", slug: "notes" };

test("a managed project database name the host leaves empty is refused, never saved", async () => {
  for (const answer of ["", "   ", undefined, null]) {
    await assert.rejects(
      developmentDatabase(async () => answer).managedDevelopmentDatabaseDefaults(input),
      (error) => error.code === "vibe64_managed_development_database_name_empty" && error.message === "The managed project database name is empty.",
      JSON.stringify(answer)
    );
  }
});

test("the host's managed project database name is used, with what it was asked", async () => {
  const asked = [];
  const defaults = await developmentDatabase(async (request) => {
    asked.push(request);
    return "  notes_db ";
  }).managedDevelopmentDatabaseDefaults(input);
  assert.deepEqual(defaults, { developmentDatabaseName: "notes_db", developmentDatabaseScope: "project" });
  assert.deepEqual(asked, [{ projectContextRoot: "/projects/notes", serviceDataRoot: "/service-data", slug: "notes" }]);
});
