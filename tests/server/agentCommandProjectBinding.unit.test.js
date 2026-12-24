import assert from "node:assert/strict";
import test from "node:test";

import {
  currentProjectRequestContext,
  runWithProjectRequestContext
} from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { createAgentCommandProjectBinding } from "../../packages/vibe64-terminals/src/server/agentCommandProjectBinding.js";

const ERRORS = Object.freeze({
  sessionRequired: ["A session id is required.", "test_session_required"],
  projectRequired: ["A project is required.", "test_project_required"],
  unbound: ["This session is not bound here.", "test_unbound"],
  changed: ["The bound project changed.", "test_changed"]
});

const inProject = (slug, operation) => runWithProjectRequestContext({ slug }, operation);

// The project service answers with the project its request runs in, as the editor's does.
function projectService() {
  const ran = [];
  return {
    ran,
    async readCurrentProject() {
      const slug = currentProjectRequestContext()?.slug;
      return slug ? { projectRoot: `/srv/projects/${slug}`, slug } : null;
    },
    runInProjectContext(slug, operation) {
      ran.push(slug);
      return inProject(slug, operation);
    }
  };
}

const projectOf = (_binding, project) => project.slug;

test("two projects' sessions of one id each keep their own binding, and closing one leaves the other's", async () => {
  const project = projectService();
  const bindings = createAgentCommandProjectBinding(project, ERRORS);
  await inProject("shop", () => bindings.bind("same-second"));
  await inProject("blog", () => bindings.bind("same-second"));

  // A request through a project's own command server names that project; one in a project's request runs there.
  assert.equal(await bindings.run("same-second", projectOf, { projectSlug: "shop" }), "shop");
  assert.equal(await bindings.run("same-second", projectOf, { projectSlug: "blog" }), "blog");
  assert.equal(await inProject("shop", () => bindings.run("same-second", projectOf)), "shop");
  // Named by its id alone, outside any project, the session could be either project's: neither is taken.
  await assert.rejects(bindings.run("same-second", projectOf), { code: "test_unbound" });

  assert.equal((await inProject("shop", () => bindings.forget("same-second")))?.projectSlug, "shop");
  await assert.rejects(bindings.run("same-second", projectOf, { projectSlug: "shop" }), { code: "test_unbound" });
  assert.equal(await bindings.run("same-second", projectOf, { projectSlug: "blog" }), "blog");
  // With one project's binding left, the id alone finds it.
  assert.equal(await bindings.run("same-second", projectOf), "blog");
  assert.deepEqual(project.ran, ["shop", "blog", "shop", "blog", "blog"]);
});

// 23 Dec 2026: a close outside any project, with one id bound in two projects, closed both projects' command servers and
// forgot neither binding. Env, database and pages commands all close through closeSession.
test("closing a session closes only its own project's command servers, and refuses when it cannot tell which project", async () => {
  const project = projectService();
  const bindings = createAgentCommandProjectBinding(project, ERRORS);
  const closes = [];
  const commandServers = { async closeForSession(sessionId, { projectSlug }) { closes.push([sessionId, projectSlug]); return 1; } };
  await inProject("shop", () => bindings.bind("same-second"));
  await inProject("blog", () => bindings.bind("same-second"));

  // Named by its id alone, outside any project, the closing session could be either project's: nothing is closed.
  await assert.rejects(bindings.closeSession("same-second", commandServers), { code: "vibe64_agent_command_close_ambiguous" });
  assert.deepEqual(closes, []);
  assert.equal(await bindings.run("same-second", projectOf, { projectSlug: "shop" }), "shop");
  assert.equal(await bindings.run("same-second", projectOf, { projectSlug: "blog" }), "blog");

  // Closed in its project's request: that project's servers and binding only.
  assert.deepEqual(await inProject("shop", () => bindings.closeSession("same-second", commandServers)), { closed: 1, ok: true });
  assert.deepEqual(closes, [["same-second", "shop"]]);
  await assert.rejects(bindings.run("same-second", projectOf, { projectSlug: "shop" }), { code: "test_unbound" });
  assert.equal(await bindings.run("same-second", projectOf, { projectSlug: "blog" }), "blog");
  // The one binding left is found by its id alone, so its close knows its project.
  assert.deepEqual(await bindings.closeSession("same-second", commandServers), { closed: 1, ok: true });
  assert.deepEqual(closes, [["same-second", "shop"], ["same-second", "blog"]]);
  await assert.rejects(bindings.run("same-second", projectOf), { code: "test_unbound" });
});
