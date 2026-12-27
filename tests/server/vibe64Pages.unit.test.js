import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import Fastify from "fastify";
import { createInstalledRuntime } from "@jskit-ai/kernel/server/platform";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { createVibe64ActionPolicy, registerVibe64ActionContext } from "@local/vibe64-core/server/actionContext";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { createPagesChangedPublisher } from "../../packages/vibe64-pages/src/server/pagesChangedPublisher.js";
import { createPagesActions } from "../../packages/vibe64-pages/src/server/pagesActions.js";
import { registerRoutes } from "../../packages/vibe64-pages/src/server/registerRoutes.js";
import { createPagesService } from "../../packages/vibe64-pages/src/server/service.js";
import { pageContentSecurityPolicy, requestOrigin } from "../../packages/vibe64-pages/src/server/pageSandbox.js";
import { pageAppPath, pageFromAppPath, pageLinksInText } from "../../packages/vibe64-pages/src/shared/pageLinks.js";
import { pagesChangedPayloadMatches } from "../../packages/vibe64-pages/src/shared/index.js";
import { isPageFilesRequest, PAGE_FILES_ROUTE_PATH } from "@local/vibe64-pages/server/link-authority";
import { findRegisteredRoute, testRouteApp } from "./vibe64RouteTestHelpers.js";

const SLUG = "unit_project";
const alice = { id: "alice", name: "Alice" };
const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };
const files = (html, extra = {}) => [
  { path: "index.html", base64: Buffer.from(html).toString("base64") },
  ...Object.entries(extra).map(([filePath, content]) => ({ path: filePath, base64: Buffer.from(content).toString("base64") }))
];

async function withPages(operation, { clock, savedProject = {}, ...dependencies } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-pages-"));
  const projectRuntimeRoot = path.join(root, "state", "projects", SLUG);
  await mkdir(projectRuntimeRoot, { recursive: true });
  let tick = 0;
  const inProject = (run) => runWithProjectRequestContext({ projectRuntimeRoot, slug: SLUG }, run);
  // A project with no saved version: these tests never run a refresh's script.
  const project = {
    runInProjectContext: (_slug, run) => inProject(run),
    listProjects: async () => ({ projects: [{ slug: SLUG }] }),
    readCurrentProject: async () => ({ slug: SLUG, ...savedProject })
  };
  const pages = createPagesService({
    now: () => new Date(Date.UTC(2026, 10, 6, 9, 0, tick++)).toISOString(),
    clock: clock || Date.now,
    project,
    logger: quietLogger,
    publishPagesChanged: async () => null,
    ...dependencies
  });
  try {
    await operation({ pages, inProject, projectRuntimeRoot, root });
  } finally {
    // Stops the scheduler and waits for a run under way (a second close is harmless), so a failed test leaves no timer or run behind.
    await pages.closeRefreshes();
    await rm(root, { force: true, recursive: true });
  }
}

function captureReply() {
  return {
    statusCode: 200, sent: {}, payload: undefined,
    code(status) { this.statusCode = status; return this; },
    headers(values) { Object.assign(this.sent, values); return this; },
    send(payload) { this.payload = payload; return this; }
  };
}

test("pages live in project state with their maker, session and last ten versions, never in the repository", async () => {
  await withPages(async ({ pages, inProject, projectRuntimeRoot }) => {
    const published = await inProject(() => pages.publishPage({
      files: files("<!doctype html><title>Test results</title><p>All green</p>", { "data.json": "{\"passed\":3}" }),
      by: alice,
      sessionId: "session-1"
    }));
    const page = published.page;
    assert.match(page.id, /^test-results-[0-9a-f]{6}$/u);
    assert.equal(page.title, "Test results", "the page's own <title> names it");
    assert.deepEqual(page.createdBy, alice);
    assert.equal(page.sessionId, "session-1");
    assert.equal(page.link, pageAppPath(SLUG, page.id));
    assert.equal(page.archived, false);
    const folder = path.join(projectRuntimeRoot, "pages", page.id);
    assert.equal(await readFile(path.join(folder, "versions", "1", "data.json"), "utf8"), "{\"passed\":3}");
    const record = JSON.parse(await readFile(path.join(folder, "page.json"), "utf8"));
    assert.equal(record.contract, "vibe64.page.v1");
    assert.equal(record.createdAt, "2026-11-06T09:00:00.000Z");

    for (let version = 2; version <= 12; version += 1) {
      const retitle = version === 12 ? { title: "Test results, run 12" } : {};
      await inProject(() => pages.updatePage({ pageId: page.id, ...retitle, files: files(`<p>Run ${version}</p>`), by: { id: "bob", name: "Bob" }, sessionId: "session-2" }));
    }
    const updated = (await inProject(() => pages.readPage({ pageId: page.id }))).page;
    assert.equal(updated.version, 12);
    assert.equal(updated.versions.at(-2).title, "Test results", "an update without a title keeps the page's");
    assert.equal(updated.title, "Test results, run 12");
    assert.deepEqual(updated.versions.map((version) => version.number), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.deepEqual(updated.updatedBy, { id: "bob", name: "Bob" });
    assert.deepEqual((await readdir(path.join(folder, "versions"))).sort((a, b) => a - b), ["3", "4", "5", "6", "7", "8", "9", "10", "11", "12"]);

    const restored = (await inProject(() => pages.restorePageVersion({ pageId: page.id, version: 4, by: alice }))).page;
    assert.equal(restored.version, 13);
    assert.equal(restored.versions.at(-1).restoredFrom, 4);
    assert.equal(restored.title, "Test results", "a version brought back brings back its title");
    assert.equal(await readFile(path.join(folder, "versions", "13", "index.html"), "utf8"), "<p>Run 4</p>");
    await assert.rejects(inProject(() => pages.restorePageVersion({ pageId: page.id, version: 1, by: alice })), { code: "vibe64_pages_version_not_found" });

    const second = (await inProject(() => pages.publishPage({ title: "Plan", files: files("<p>Plan</p>"), by: alice, sessionId: "session-1" }))).page;
    const listed = (await inProject(() => pages.listPages())).pages;
    assert.deepEqual(listed.map((entry) => entry.id), [second.id, page.id], "newest update first");
  });
});

test("archiving guards a page: no updates while archived, and deletion only after archiving", async () => {
  await withPages(async ({ pages, inProject, projectRuntimeRoot }) => {
    const { page } = await inProject(() => pages.publishPage({ fallbackTitle: "status board", files: files("<p>Status</p>"), by: alice, sessionId: "s" }));
    assert.equal(page.title, "status board", "without a title or <title>, the file or folder name names it");
    await assert.rejects(inProject(() => pages.deletePage({ pageId: page.id })), { code: "vibe64_pages_delete_requires_archive", status: 409 });
    const archived = (await inProject(() => pages.archivePage({ pageId: page.id }))).page;
    assert.equal(archived.archived, true);
    assert.ok(archived.archivedAt);
    await assert.rejects(inProject(() => pages.updatePage({ pageId: page.id, files: files("<p>x</p>"), by: alice, sessionId: "s" })), { code: "vibe64_pages_archived" });
    assert.equal((await inProject(() => pages.restorePage({ pageId: page.id }))).page.archived, false);
    await inProject(() => pages.archivePage({ pageId: page.id }));
    const { viewPath } = await inProject(() => pages.openPageView({ pageId: page.id }));
    assert.deepEqual(await inProject(() => pages.deletePage({ pageId: page.id })), { ok: true, pageId: page.id });
    assert.deepEqual(await readdir(path.join(projectRuntimeRoot, "pages")), []);
    assert.equal(await pages.viewedPage(viewPath.split("/").at(-1)), null, "deleting a page ends its viewing links");
    await assert.rejects(inProject(() => pages.readPage({ pageId: page.id })), { code: "vibe64_pages_not_found", status: 404 });
    await assert.rejects(inProject(() => pages.readPage({ pageId: "../escape" })), { code: "vibe64_pages_not_found" });
  });
});

test("a page's files must stay inside it, within its limits, and leave Vibe64's folder alone", async () => {
  await withPages(async ({ pages, inProject }) => {
    const publish = (pageFiles) => inProject(() => pages.publishPage({ title: "Bad", files: pageFiles, by: alice, sessionId: "s" }));
    for (const badPath of ["../escape.html", "/abs.html", ".hidden/x.js", "a/../b.js", "a\\b.js", "_vibe64/page.css", "a//b.js", "x\u0000.js"]) {
      await assert.rejects(publish(files("<p>x</p>", { [badPath]: "x" })), { code: "vibe64_pages_files_invalid" }, badPath);
    }
    await assert.rejects(publish([{ path: "about.html", base64: "eA==" }]), { code: "vibe64_pages_files_invalid" }, "index.html is required");
    await assert.rejects(publish(files("<p>x</p>", { "a": "file", "a/b.js": "nested" })), { code: "vibe64_pages_files_invalid" });
    await assert.rejects(publish(files("<p>x</p>", Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`f${index}.txt`, "x"])))), { code: "vibe64_pages_files_invalid" });
    await assert.rejects(inProject(() => pages.publishPage({ title: "x".repeat(121), files: files("<p>x</p>"), by: alice, sessionId: "s" })), { code: "vibe64_pages_title_too_long" });
  });
});

const ada = { username: "ada" };
const ben = { username: "ben" };
const starredIds = async (pages, inProject, user) => (await inProject(() => pages.starredPages({ vibe64User: user }))).pages.map((page) => page.id);
// A person's stars as stored: starredPages hides a page that is gone, while a stale id still counts toward the limit.
const storedStarIds = async (projectRuntimeRoot, user) => JSON.parse(await readFile(
  path.join(projectRuntimeRoot, "pages", ".stars", `${createHash("sha256").update(user.username).digest("hex")}.json`), "utf8")).pageIds;

test("a starred page is one person's, in one project, kept with its pages and shown in every session", async () => {
  await withPages(async ({ pages, inProject, projectRuntimeRoot, root }) => {
    const publish = (title, sessionId) => inProject(() => pages.publishPage({ title, files: files(`<p>${title}</p>`), by: alice, sessionId }));
    const plan = (await publish("Plan", "session-1")).page;
    const status = (await publish("Status", "session-2")).page;
    assert.deepEqual(await starredIds(pages, inProject, ada), [], "nothing is starred at first");
    const starred = await inProject(() => pages.setPageStar({ pageId: status.id, starred: true, vibe64User: ada }));
    assert.deepEqual(starred.pages.map((page) => page.id), [status.id], "a star answers with the starred pages");
    assert.equal(starred.pages[0].title, "Status");
    await inProject(() => pages.setPageStar({ pageId: plan.id, starred: true, vibe64User: ada }));
    assert.deepEqual(await starredIds(pages, inProject, ada), [status.id, plan.id], "in the order they were starred");
    assert.deepEqual(await starredIds(pages, inProject, ben), [], "another person's stars are their own");

    const record = path.join(projectRuntimeRoot, "pages", ".stars", `${createHash("sha256").update("ada").digest("hex")}.json`);
    assert.deepEqual(JSON.parse(await readFile(record, "utf8")), { pageIds: [status.id, plan.id] });
    assert.equal((await stat(record)).mode & 0o777, 0o600, "only Vibe64 reads a person's stars");
    assert.deepEqual((await inProject(() => pages.listPages())).pages.map((page) => page.id).sort(), [plan.id, status.id].sort(),
      "the stars folder is not a page");

    const otherProject = path.join(root, "state", "projects", "other_project");
    await mkdir(otherProject, { recursive: true });
    const inOther = (run) => runWithProjectRequestContext({ projectRuntimeRoot: otherProject, slug: "other_project" }, run);
    assert.deepEqual(await starredIds(pages, inOther, ada), [], "stars stay in their project");

    await inProject(() => pages.setPageStar({ pageId: status.id, starred: false, vibe64User: ada }));
    assert.deepEqual(await starredIds(pages, inProject, ada), [plan.id]);
    await assert.rejects(inProject(() => pages.setPageStar({ pageId: "missing-page-123abc", starred: true, vibe64User: ada })),
      { code: "vibe64_pages_not_found" }, "a star needs a page to name");
    assert.deepEqual((await inProject(() => pages.setPageStar({ pageId: "missing-page-123abc", starred: false, vibe64User: ada }))).pages
      .map((page) => page.id), [plan.id], "unstarring what is not starred changes nothing");
  });
});

test("an archived page leaves the starred pages until it is restored, and a deleted page loses its stars", async () => {
  await withPages(async ({ pages, inProject, projectRuntimeRoot }) => {
    const publish = (title) => inProject(() => pages.publishPage({ title, files: files(`<p>${title}</p>`), by: alice, sessionId: "s" }));
    const first = (await publish("First")).page;
    const second = (await publish("Second")).page;
    for (const user of [ada, ben]) {
      for (const page of [first, second]) await inProject(() => pages.setPageStar({ pageId: page.id, starred: true, vibe64User: user }));
    }
    await inProject(() => pages.archivePage({ pageId: first.id }));
    assert.deepEqual(await starredIds(pages, inProject, ada), [second.id], "an archived page drops out");
    await inProject(() => pages.restorePage({ pageId: first.id }));
    assert.deepEqual(await starredIds(pages, inProject, ada), [first.id, second.id], "a restored page comes back in its place");

    await inProject(() => pages.archivePage({ pageId: first.id }));
    await inProject(() => pages.deletePage({ pageId: first.id }));
    for (const user of [ada, ben]) {
      assert.deepEqual(await starredIds(pages, inProject, user), [second.id]);
      assert.deepEqual(await storedStarIds(projectRuntimeRoot, user), [second.id], "the deleted page's id leaves each person's stars");
    }
    const again = (await publish("First")).page;
    await inProject(() => pages.setPageStar({ pageId: again.id, starred: true, vibe64User: ada }));
    assert.deepEqual(await starredIds(pages, inProject, ada), [second.id, again.id], "the deleted page left no star behind");
  });
});

test("a person's unreadable stars never stop a page's deletion, nor the other people's stars going with it", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const { publishPagesChanged, pageChanges } = recordedAnnouncements();
  await withPages(async ({ pages, inProject, projectRuntimeRoot }) => {
    const { page } = await inProject(() => pages.publishPage({ title: "Board", files: files("<p>Board</p>"), by: alice, sessionId: "s" }));
    for (const user of [ada, ben]) await inProject(() => pages.setPageStar({ pageId: page.id, starred: true, vibe64User: user }));
    const starsFolder = path.join(projectRuntimeRoot, "pages", ".stars");
    // Damaged in each way a read refuses: not JSON, JSON null, and a list that is not one.
    const damaged = { carl: "{ not json", dora: "null", eve: JSON.stringify({ pageIds: page.id }) };
    for (const [person, text] of Object.entries(damaged)) {
      await writeFile(path.join(starsFolder, `${createHash("sha256").update(person).digest("hex")}.json`), text);
    }
    await inProject(() => pages.archivePage({ pageId: page.id }));
    assert.deepEqual(await inProject(() => pages.deletePage({ pageId: page.id })), { ok: true, pageId: page.id });
    assert.deepEqual(pageChanges().at(-1), { pageId: page.id, version: 1, action: "deleted" }, "the deletion is announced");
    for (const user of [ada, ben]) {
      assert.deepEqual(await starredIds(pages, inProject, user), []);
      assert.deepEqual(await storedStarIds(projectRuntimeRoot, user), [], "the deleted page's id leaves each readable file");
    }
    for (const [person, text] of Object.entries(damaged)) {
      assert.equal(await readFile(path.join(starsFolder, `${createHash("sha256").update(person).digest("hex")}.json`), "utf8"), text,
        "a damaged file is left as it is");
    }
    assert.equal(warn.mock.calls.filter(call => String(call.arguments[0]).includes("could not read")).length, 3, "each one is logged");
  }, { publishPagesChanged });
});

test("stars made at once are all kept, and a star past the limit is refused with the saved stars kept", async () => {
  await withPages(async ({ pages, inProject, projectRuntimeRoot }) => {
    const made = [];
    for (let index = 0; index < 5; index += 1) {
      made.push((await inProject(() => pages.publishPage({ title: `Page ${index}`, files: files("<p>x</p>"), by: alice, sessionId: "s" }))).page.id);
    }
    await Promise.all(made.map((pageId) => inProject(() => pages.setPageStar({ pageId, starred: true, vibe64User: ada }))));
    assert.deepEqual((await starredIds(pages, inProject, ada)).sort(), [...made].sort());

    const record = path.join(projectRuntimeRoot, "pages", ".stars", `${createHash("sha256").update("ben").digest("hex")}.json`);
    const full = Array.from({ length: 100 }, (_, index) => `page-${index}-abcdef`);
    await writeFile(record, JSON.stringify({ pageIds: full }));
    await assert.rejects(inProject(() => pages.setPageStar({ pageId: made[0], starred: true, vibe64User: ben })),
      { code: "vibe64_pages_star_limit", status: 400, message: "You can star up to 100 pages per project." });
    assert.deepEqual(JSON.parse(await readFile(record, "utf8")).pageIds, full);
  });
});

// A member's AI update and a scheduled or pressed refresh can reach one page at the same moment: each reads the page's
// version and writes the next, so only the page's own one-at-a-time keeps every version distinct and the right ones kept.
test("updates and data refreshes of one page made at once each take their own version, and the kept ones are on disk", async () => {
  await withPages(async ({ pages, inProject, projectRuntimeRoot }) => {
    const { page } = await inProject(() => pages.publishPage({ title: "Race", files: files("<p>v1</p>", { "data.json": "{\"n\":1}" }), by: alice, sessionId: "s" }));
    const writes = Array.from({ length: 12 }, (_, index) => index % 2
      ? inProject(() => pages.updatePageData({ pageId: page.id, data: Buffer.from(`{"n":${index + 2}}`).toString("base64"), by: alice, sessionId: "s" }))
      : inProject(() => pages.updatePage({ pageId: page.id, files: files(`<p>v${index + 2}</p>`), by: alice, sessionId: "s" })));
    const versions = (await Promise.all(writes)).map((result) => result.page.version);
    assert.deepEqual([...versions].sort((a, b) => a - b), Array.from({ length: 12 }, (_, index) => index + 2), "each write took its own version");
    const current = (await inProject(() => pages.readPage({ pageId: page.id }))).page;
    assert.equal(current.version, 13);
    const record = JSON.parse(await readFile(path.join(projectRuntimeRoot, "pages", page.id, "page.json"), "utf8"));
    assert.deepEqual([record.versions.filter((version) => !version.dataOnly).length, record.versions.filter((version) => version.dataOnly).length],
      [7, 5], "the page's seven layout versions and its last five refreshes");
    assert.equal(record.versions.at(-1).number, 13);
    assert.deepEqual((await readdir(path.join(projectRuntimeRoot, "pages", page.id, "versions"))).map(Number).sort((a, b) => a - b),
      record.versions.map((version) => version.number));
  });
});

// Data pass answers, 27 Dec 2026 (c113-F3): a refresh's data-only versions took the places of the ten kept layout versions
// (a refresh every 15 minutes left none of the AI's within 2.5 hours), and each refresh wrote every file of the page again.
test("a page keeps its last ten layout versions and, apart from them, its last five refreshes, each writing only data.json", async () => {
  await withPages(async ({ pages, inProject, projectRuntimeRoot }) => {
    const pageFiles = (count, run) => files(`<p>Layout ${run}</p>`, {
      "data.json": "{}",
      ...Object.fromEntries(Array.from({ length: count }, (_, index) => [`parts/part-${index}.js`, `// part ${index} of run ${run}\n`]))
    });
    const atSize = async ({ layouts, refreshes, extra }) => {
      const { page } = await inProject(() => pages.publishPage({ title: `Board ${extra}`, files: pageFiles(extra, 1), by: alice, sessionId: "s" }));
      for (let run = 2; run <= layouts; run += 1) {
        await inProject(() => pages.updatePage({ pageId: page.id, files: pageFiles(extra, run), by: alice, sessionId: "s" }));
      }
      for (let run = 1; run <= refreshes; run += 1) {
        await inProject(() => pages.updatePageData({ pageId: page.id, data: Buffer.from(`{"run":${run}}`).toString("base64"), by: alice, sessionId: "s" }));
      }
      const folder = path.join(projectRuntimeRoot, "pages", page.id);
      const record = JSON.parse(await readFile(path.join(folder, "page.json"), "utf8"));
      const inodes = async (number) => Object.fromEntries(await Promise.all(["index.html", "data.json", ...Array.from({ length: extra },
        (_, index) => `parts/part-${index}.js`)].map(async (file) => [file, (await stat(path.join(folder, "versions", String(number), file))).ino])));
      const [before, after] = [await inodes(record.version - 1), await inodes(record.version)];
      return {
        folders: (await readdir(path.join(folder, "versions"))).map(Number).sort((a, b) => a - b),
        kept: record.versions.map((version) => [version.number, Boolean(version.dataOnly)]),
        latestData: await readFile(path.join(folder, "versions", String(record.version), "data.json"), "utf8"),
        rewritten: Object.keys(after).filter((file) => after[file] !== before[file])
      };
    };

    const few = await atSize({ layouts: 3, refreshes: 4, extra: 3 });
    assert.deepEqual(few.kept, [[1, false], [2, false], [3, false], [4, true], [5, true], [6, true], [7, true]], "a few: every one");
    assert.deepEqual(few.folders, [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual([few.rewritten, few.latestData], [["data.json"], "{\"run\":4}"], "a refresh writes its data.json alone");

    const many = await atSize({ layouts: 12, refreshes: 30, extra: 200 });
    const layoutKept = Array.from({ length: 10 }, (_, index) => [index + 3, false]);
    const refreshesKept = Array.from({ length: 5 }, (_, index) => [index + 38, true]);
    assert.deepEqual(many.kept, [...layoutKept, ...refreshesKept], "many: the last ten layout versions and the last five refreshes");
    assert.deepEqual(many.folders, many.kept.map(([number]) => number), "each kept version's folder, and no other");
    assert.deepEqual(many.rewritten, few.rewritten, "a refresh of a page of 202 files writes what one of 5 does");
  });
});

test("page links are the app path of the page, found in chat text on this origin only", () => {
  const origin = "http://127.0.0.1:4173";
  const link = pageAppPath("demo", "status-0a1b2c");
  assert.equal(link, "/app/project/demo/dashboard/pages/status-0a1b2c");
  assert.deepEqual(pageLinksInText(`See [Status](${link}) and ${origin}${link} and https://elsewhere.test${pageAppPath("demo", "other-000000")}.`, { origin }), [
    { projectSlug: "demo", pageId: "status-0a1b2c", path: link }
  ]);
  assert.deepEqual(pageLinksInText(`${origin}${pageAppPath("demo", "other-000000")}`, { origin }).map((entry) => entry.pageId), ["other-000000"]);
  assert.deepEqual(pageLinksInText("/app/project/demo/dashboard/pages/Not_A_Page"), []);
  assert.deepEqual(pageFromAppPath(link), { projectSlug: "demo", pageId: "status-0a1b2c" }, "an address names its page");
  assert.deepEqual(pageFromAppPath(`${link}/`), { projectSlug: "demo", pageId: "status-0a1b2c" });
  for (const other of ["/app/project/demo/dashboard/pages", "/app/project/demo/dashboard/pages/", `${link}/more`,
    "/app/project/demo/dashboard/pages/Not_A_Page", "/app/project/demo/dashboard/files/status-0a1b2c", "", null]) {
    assert.equal(pageFromAppPath(other), null, String(other));
  }
});

test("project members' page routes run their actions behind the project access check, never as AI tools", async () => {
  await withPages(async ({ pages, inProject, projectRuntimeRoot, root }) => {
    const { page } = await inProject(() => pages.publishPage({ title: "Routes", files: files("<p>Routes</p>"), by: alice, sessionId: "s" }));
    await inProject(() => pages.updatePage({ pageId: page.id, files: files("<p>Routes 2</p>"), by: alice, sessionId: "s" }));
    const projectContext = {
      projectsRoot: path.join(root, "projects"),
      currentPracticeProjectScope: () => null,
      readWorkspaceProject: async ({ slug }) => ({ project: { path: path.join(root, "projects", slug), projectRuntimeRoot }, projectsRoot: path.join(root, "projects") })
    };
    await mkdir(path.join(root, "projects", SLUG), { recursive: true });
    let allowed = true;
    const member = { username: "carol", displayName: "Carol", role: "member" };
    const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
    actions.register({ contributorId: "pages", domain: "pages", actions: createPagesActions({ pages })
      .map((action) => ({ channels: ["api", "automation"], surfaces: ["app"], ...action })) });
    registerVibe64ActionContext(actions, { projectContext, resolveUser: async () => member,
      authorizeProject: async () => { if (!allowed) throw Object.assign(new Error("Revoked"), { statusCode: 403 }); } });
    assert.deepEqual(createServiceToolCatalog(actions).resolveToolSet({ surface: "app" }).tools.map(({ actionId }) => actionId), []);
    const app = testRouteApp();
    registerRoutes(app.http, { localhostCheckBypassed: true, projectContext, pages });
    const call = async (method, suffix, params = {}, body = {}) => {
      const route = findRegisteredRoute(app, { method, path: `/api/app/:slug/vibe64${suffix}` });
      assert.ok(route, `${method} ${suffix}`);
      const request = {
        params: { slug: SLUG, ...params },
        input: { body },
        body,
        vibe64User: member,
        executeAction: ({ actionId, input }) => actions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request } } })
      };
      const reply = captureReply();
      await route.handler(request, reply);
      return reply;
    };
    assert.deepEqual((await call("GET", "/pages")).payload.pages.map((entry) => entry.id), [page.id]);
    assert.equal((await call("GET", "/pages/:pageId", { pageId: page.id })).payload.page.version, 2);
    const view = (await call("POST", "/pages/:pageId/view", { pageId: page.id }, { theme: "dark" })).payload;
    assert.match(view.viewPath, /^\/api\/vibe64\/pages\/view\/[A-Za-z0-9_-]{43}$/u);
    const brought = (await call("POST", "/pages/:pageId/versions/:version/restore", { pageId: page.id, version: "1" })).payload.page;
    assert.equal(brought.version, 3);
    assert.deepEqual(brought.updatedBy, { id: "carol", name: "Carol" }, "a member's own action is theirs");
    const starred = (await call("POST", "/pages/:pageId/star", { pageId: page.id }, { starred: true })).payload;
    assert.deepEqual(starred.pages.map((entry) => entry.id), [page.id]);
    assert.deepEqual((await call("GET", "/pages/stars")).payload.pages.map((entry) => entry.id), [page.id], "the member's own stars");
    assert.deepEqual((await inProject(() => pages.starredPages({ vibe64User: { username: "dan" } }))).pages, []);
    // A refresh the session's AI set: members pause, resume, run and cancel it, and read its log.
    await inProject(() => pages.setPageRefresh({ pageId: page.id, kind: "prompt", every: "2h", prompt: "Recount the files", by: alice, sessionId: "s" }));
    const paused = (await call("POST", "/pages/:pageId/refresh/pause", { pageId: page.id })).payload.page.refresh;
    assert.deepEqual([paused.paused, paused.pausedReason], [true, "Paused by Carol."]);
    const resumed = (await call("POST", "/pages/:pageId/refresh/resume", { pageId: page.id })).payload.page.refresh;
    assert.deepEqual([resumed.paused, resumed.scheduledBy], [false, { id: "carol", name: "Carol" }], "it runs as the member who resumed it");
    assert.ok((await call("POST", "/pages/:pageId/refresh/run", { pageId: page.id })).payload.page.refresh.running);
    await call("POST", "/pages/:pageId/refresh/cancel", { pageId: page.id });
    // Stopping the scheduler waits for the run under way to record how it ended; this page refreshes no more here.
    await pages.closeRefreshes();
    const { runs } = (await call("GET", "/pages/:pageId/refresh/runs", { pageId: page.id })).payload;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].message, "AI refreshes are unavailable here.", "without the AI task window an AI refresh fails and says so");
    // The shared schema reads "yes", "on" and 1 as true; anything else, or nothing, is refused.
    for (const body of [{ starred: "perhaps" }, {}]) {
      await assert.rejects(call("POST", "/pages/:pageId/star", { pageId: page.id }, body), { statusCode: 400, code: "ACTION_VALIDATION_FAILED" });
    }
    assert.equal((await call("POST", "/pages/:pageId/archive", { pageId: page.id })).payload.page.archived, true);
    assert.equal((await call("POST", "/pages/:pageId/restore", { pageId: page.id })).payload.page.archived, false);
    await assert.rejects(call("DELETE", "/pages/:pageId", { pageId: page.id }), { code: "vibe64_pages_delete_requires_archive" });
    allowed = false;
    await assert.rejects(call("GET", "/pages"), { statusCode: 403 });
    await assert.rejects(call("POST", "/pages/:pageId/view", { pageId: page.id }), { statusCode: 403 });
    allowed = true;
    await call("POST", "/pages/:pageId/archive", { pageId: page.id });
    assert.equal((await call("DELETE", "/pages/:pageId", { pageId: page.id })).payload.pageId, page.id);
  });
});

test("a viewing link serves only its page's files, sandboxed to them, and nothing once it ends", async () => {
  let now = Date.UTC(2026, 10, 6, 9);
  await withPages(async ({ pages, inProject, projectRuntimeRoot, root }) => {
    const { page } = await inProject(() => pages.publishPage({ title: "Chart <&>", files: files("<p>Chart</p>", { "js/app.js": "console.log(1)", "data.json": "[1]" }), by: alice, sessionId: "s" }));
    const other = (await inProject(() => pages.publishPage({ title: "Other", files: files("<p>Other secret</p>"), by: alice, sessionId: "s" }))).page;
    await symlink(path.join(projectRuntimeRoot, "pages", other.id, "versions", "1", "index.html"),
      path.join(projectRuntimeRoot, "pages", page.id, "versions", "1", "linked.html"));
    const app = testRouteApp();
    registerRoutes(app.http, { localhostCheckBypassed: true, projectContext: { projectsRoot: root, currentPracticeProjectScope: () => null }, pages });
    const frameRoute = findRegisteredRoute(app, { method: "GET", path: "/api/vibe64/pages/view/:token" });
    const filesRoute = findRegisteredRoute(app, { method: "GET", path: "/api/vibe64/pages/files/:token/*" });
    const token = (await inProject(() => pages.openPageView({ pageId: page.id, theme: "dark" }))).viewPath.split("/").at(-1);
    const headers = { host: "127.0.0.1:4173" };
    const get = async (route, params, requestHeaders = headers) => {
      const reply = captureReply();
      // Sandboxed requests carry no cookie and no user: the token is all they have.
      await route.handler({ params, headers: requestHeaders, protocol: "http" }, reply);
      // A page's file is sent as a stream of its bytes.
      if (typeof reply.payload?.pipe === "function") reply.payload = Buffer.concat(await reply.payload.toArray());
      return reply;
    };
    const filesBase = `http://127.0.0.1:4173/api/vibe64/pages/files/${token}/`;

    const frame = await get(frameRoute, { token });
    assert.equal(frame.statusCode, 200);
    assert.match(frame.sent["content-security-policy"], new RegExp(`^default-src 'none'; style-src 'unsafe-inline'; frame-src ${filesBase.replaceAll(".", "\\.")}; form-action 'none'; base-uri 'none'; sandbox allow-scripts allow-forms allow-modals$`, "u"));
    assert.equal(frame.sent["cache-control"], "no-store");
    assert.equal(frame.sent["referrer-policy"], "no-referrer");
    assert.match(frame.payload, /<title>Chart &lt;&amp;&gt;<\/title>/u);
    assert.match(frame.payload, new RegExp(`<iframe src="/api/vibe64/pages/files/${token}/index.html" sandbox="allow-scripts allow-forms allow-modals"`, "u"));
    assert.doesNotMatch(frame.payload, /<script/u);

    const index = await get(filesRoute, { token, "*": "index.html" });
    assert.equal(index.payload.toString(), "<p>Chart</p>");
    assert.equal(index.sent["content-type"], "text/html; charset=utf-8");
    assert.equal(index.sent["content-length"], Buffer.byteLength("<p>Chart</p>"));
    assert.equal(index.sent["content-security-policy"], pageContentSecurityPolicy(filesBase));
    assert.match(index.sent["content-security-policy"], /connect-src http:\/\/127\.0\.0\.1:4173\/api\/vibe64\/pages\/files\/[^/]+\/;/u);
    assert.match(index.sent["content-security-policy"], /sandbox allow-scripts allow-forms allow-modals$/u);
    assert.equal(index.sent["access-control-allow-origin"], "*");
    assert.equal((await get(filesRoute, { token, "*": "" })).payload.toString(), "<p>Chart</p>", "a folder serves its index.html");
    assert.equal((await get(filesRoute, { token, "*": "js/app.js" })).sent["content-type"], "text/javascript; charset=utf-8");
    const stylesheet = await get(filesRoute, { token, "*": "_vibe64/page.css" });
    assert.match(String(stylesheet.payload), /--v64-background: #111318;/u, "the dark viewer gets the dark stylesheet");
    for (const escape of ["../index.html", `../${other.id}/versions/1/index.html`, "linked.html", ".hidden", "%2e%2e/index.html", "missing.html"]) {
      const refused = await get(filesRoute, { token, "*": escape });
      assert.equal(refused.statusCode, 404, escape);
      assert.doesNotMatch(String(refused.payload), /secret/u, escape);
    }
    assert.equal((await get(filesRoute, { token: "x".repeat(43), "*": "index.html" })).statusCode, 404);
    assert.equal((await get(filesRoute, { token, "*": "index.html" }, {})).statusCode, 400, "no Host, no origin to confine it to");
    assert.equal(requestOrigin({ headers: { host: "evil.test/x" } }), "");
    // The scheme a proxy in front reports is believed only from a proxy the server trusts (loopback by default): a
    // page's sender naming https itself is still the plain HTTP it arrived as (security pass, 24 Dec 2026).
    const forwarded = (remoteAddress) => ({ headers: { host: "vibe64.example", "x-forwarded-proto": "https" }, socket: { remoteAddress } });
    assert.equal(requestOrigin(forwarded("127.0.0.1")), "https://vibe64.example");
    assert.equal(requestOrigin(forwarded("203.0.113.9")), "http://vibe64.example", "a visitor's own X-Forwarded-Proto is not believed");
    assert.equal(requestOrigin({ ...forwarded("127.0.0.1"), protocol: "http" }), "http://vibe64.example",
      "Fastify's request.protocol, whose trustProxy has decided, answers");

    now += 16 * 60 * 1000;
    const lapsed = await get(filesRoute, { token, "*": "index.html" });
    assert.equal(lapsed.statusCode, 404, "a link lapses after 15 idle minutes");
    assert.match(String(lapsed.payload), /link has ended\. Press Reload page above the page in Vibe64/u, "it names the viewer's Reload, which makes a new link");
  }, { clock: () => now });
});

test("a viewing link stays its member's: once they may no longer open the project, it ends within a minute", async () => {
  let now = Date.UTC(2026, 10, 6, 9);
  await withPages(async ({ pages, inProject }) => {
    const asked = [];
    let refusal = "";
    let unanswered = false;
    pages.setRefreshHost({
      async runAs(person, slug) {
        asked.push([person.id, slug]);
        if (unanswered) throw new Error("The access check did not answer.");
        return { user: null, blocked: refusal };
      },
      scriptRefusal: ""
    });
    const { page } = await inProject(() => pages.publishPage({ title: "Board", files: files("<p>Board</p>"), by: alice, sessionId: "s" }));
    const token = (await inProject(() => pages.openPageView({ pageId: page.id, vibe64User: { username: "carol", displayName: "Carol" } })))
      .viewPath.split("/").at(-1);
    assert.ok(await pages.viewedPage(token), "the member who opened it sees the page");
    assert.deepEqual(asked, [], "within a minute of the check that opened it, nothing is asked again");

    now += 2 * 60 * 1000;
    unanswered = true;
    assert.equal(await pages.viewedPage(token), null, "an access check that cannot answer shows nothing");
    unanswered = false;
    assert.ok(await pages.viewedPage(token), "and is asked again on the next use");
    assert.deepEqual(asked, [["carol", SLUG], ["carol", SLUG]], "asked about the member who opened it, in its project");

    // Carol is removed from the project: the link she kept ends.
    refusal = "Carol can no longer open this project.";
    now += 2 * 60 * 1000;
    assert.equal(await pages.viewedPage(token), null, "a member who lost access sees nothing through the link they kept");
    refusal = "";
    now += 2 * 60 * 1000;
    assert.equal(await pages.viewedPage(token), null, "the link ended for good");
    assert.equal(asked.length, 3, "an ended link asks nothing more");
  }, { clock: () => now });
});

test("in production a published page reaches its viewer byte for byte, past the server's page hooks", async () => {
  await withPages(async ({ pages, inProject, root }) => {
    const html = "<!doctype html><html><head><title>Chart</title></head><body><p>Chart</p></body></html>";
    const { page } = await inProject(() => pages.publishPage({ title: "Chart", files: files(html), by: alice, sessionId: "s" }));
    const routes = testRouteApp();
    registerRoutes(routes.http, { localhostCheckBypassed: true, projectContext: { projectsRoot: root, currentPracticeProjectScope: () => null }, pages });
    const filesRoute = findRegisteredRoute(routes, { method: "GET", path: "/api/vibe64/pages/files/:token/*" });
    const token = (await inProject(() => pages.openPageView({ pageId: page.id, theme: "dark" }))).viewPath.split("/").at(-1);
    // The editor's server as a host starts it: JSKIT's runtime in production, whose hooks name the environment in
    // every page the server sends.
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "pages-viewer", private: true }));
    const app = Fastify();
    try {
      await createInstalledRuntime({ appRoot: root, env: { APP_ENV: "production", NODE_ENV: "production" }, logger: quietLogger, fastify: app });
      app.get(filesRoute.path, filesRoute.handler);
      const response = await app.inject({ method: "GET", url: `/api/vibe64/pages/files/${token}/index.html`, headers: { host: "127.0.0.1:4173" } });
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(response.body, html, "the page is the person's own bytes");
      assert.equal(response.headers["content-length"], String(Buffer.byteLength(html)));
    } finally {
      await app.close();
    }
  });
});

test("a host's sign-in lets through a viewing link's files alone, which the page's sandboxed frame asks for without a cookie", async () => {
  await withPages(async ({ pages, inProject, root }) => {
    const { page } = await inProject(() => pages.publishPage({ title: "Progress", files: files("<p>Progress</p>"), by: alice, sessionId: "s" }));
    const routes = testRouteApp();
    registerRoutes(routes.http, { localhostCheckBypassed: true, projectContext: { projectsRoot: root, currentPracticeProjectScope: () => null }, pages });
    const filesRoute = findRegisteredRoute(routes, { method: "GET", path: PAGE_FILES_ROUTE_PATH });
    const frameRoute = findRegisteredRoute(routes, { method: "GET", path: "/api/vibe64/pages/view/:token" });
    assert.ok(filesRoute, "the route Pages names is the files route it registers");
    const token = (await inProject(() => pages.openPageView({ pageId: page.id, theme: "light" }))).viewPath.split("/").at(-1);
    // A host that admits its API by a session cookie, as a hosted editor's sign-in does, asking Pages what to let through.
    const app = Fastify();
    try {
      app.addHook("preHandler", async (request, reply) => {
        if (isPageFilesRequest(request) || request.headers.cookie === "session=member") return;
        return reply.code(401).send({ ok: false, code: "vibe64_auth_required" });
      });
      app.get(filesRoute.path, filesRoute.handler);
      app.get(frameRoute.path, frameRoute.handler);
      app.post(filesRoute.path, async () => ({ ok: true }));
      app.get("/api/vibe64/pages/files/:token", async () => ({ ok: true }));
      const ask = (method, url, cookie = "") => app.inject({ method, url, headers: { host: "127.0.0.1:4173", ...(cookie ? { cookie } : {}) } });
      const filesUrl = `/api/vibe64/pages/files/${token}/index.html`;

      const index = await ask("GET", filesUrl);
      assert.equal(index.statusCode, 200, "the files, without a cookie, by their link alone");
      assert.equal(index.body, "<p>Progress</p>");
      assert.equal((await ask("HEAD", filesUrl)).statusCode, 200);
      assert.equal((await ask("GET", `/api/vibe64/pages/files/${"x".repeat(43)}/index.html`)).statusCode, 404, "an unknown link meets the route's own refusal");

      assert.equal((await ask("GET", `/api/vibe64/pages/view/${token}`)).statusCode, 401, "the frame host stays signed in: the editor and a tab open it with the cookie");
      assert.equal((await ask("GET", `/api/vibe64/pages/view/${token}`, "session=member")).statusCode, 200);
      assert.equal((await ask("POST", filesUrl)).statusCode, 401, "only reads of the files");
      assert.equal((await ask("GET", `/api/vibe64/pages/files/${token}`)).statusCode, 401, "a route beside the files is not them");
      assert.equal((await ask("GET", "/api/vibe64/pages/files")).statusCode, 401, "nor a path with no route");
      assert.equal(isPageFilesRequest({ method: "GET", url: filesUrl }), false, "a path the server did not route to the files is not them");
      assert.equal(isPageFilesRequest(null), false);
    } finally {
      await app.close();
    }
  });
});

// The changed events Pages publishes, through its own publisher.
function recordedAnnouncements() {
  const published = [];
  const publishPagesChanged = createPagesChangedPublisher({
    events: {
      async publish(event) {
        published.push(event);
        return event;
      }
    }
  });
  const pageChanges = () => published.map((event) => event.realtime.payload.pages);
  return { published, publishPagesChanged, pageChanges };
}

test("each change to a page is announced once to its project, with the page and its new version, never its contents", async () => {
  const { published, publishPagesChanged, pageChanges } = recordedAnnouncements();
  await withPages(async ({ pages, inProject }) => {
    const { page } = await inProject(() => pages.publishPage({ title: "Board", files: files("<p>Secret board</p>"), by: alice, sessionId: "s" }));
    await inProject(() => pages.updatePage({ pageId: page.id, files: files("<p>Board 2</p>", { "data.json": "{}" }), by: alice, sessionId: "s" }));
    const data = Buffer.from(JSON.stringify({ total: 7 })).toString("base64");
    await inProject(() => pages.updatePageData({ pageId: page.id, data, by: alice, sessionId: "s" }));
    await inProject(() => pages.restorePageVersion({ pageId: page.id, version: 1, by: alice }));
    await inProject(() => pages.archivePage({ pageId: page.id }));
    await inProject(() => pages.restorePage({ pageId: page.id }));
    await inProject(() => pages.listPages());
    await inProject(() => pages.readPage({ pageId: page.id }));

    assert.deepEqual(pageChanges(), [
      { pageId: page.id, version: 1, action: "published" },
      { pageId: page.id, version: 2, action: "updated" },
      { pageId: page.id, version: 3, action: "refreshed" },
      { pageId: page.id, version: 4, action: "reverted" },
      { pageId: page.id, version: 4, action: "archived" },
      { pageId: page.id, version: 4, action: "restored" }
    ], "one announcement per change, and none for a read");
    for (const event of published) {
      // Pages' own event, so the project's other screens do not read again for a page.
      assert.equal(event.realtime.event, "vibe64.pages.changed");
      assert.equal(event.realtime.payload.projectSlug, SLUG);
      assert.equal(pagesChangedPayloadMatches(event.realtime.payload, SLUG, page.id), true);
      assert.doesNotMatch(JSON.stringify(event), /Secret board|total/u, "never the page's contents");
    }
    const payload = published[0].realtime.payload;
    assert.equal(pagesChangedPayloadMatches(payload, SLUG), true, "a change to any of the project's pages");
    assert.equal(pagesChangedPayloadMatches(payload, SLUG, "other-page-000000"), false, "not another page");
    assert.equal(pagesChangedPayloadMatches(payload, "other_project"), false, "not another project");
    assert.equal(pagesChangedPayloadMatches({ projectSlug: SLUG }, SLUG), false, "not an event without pages");

    await inProject(() => pages.archivePage({ pageId: page.id }));
    const before = published.length;
    await assert.rejects(inProject(() => pages.updatePage({ pageId: page.id, files: files("<p>x</p>"), by: alice, sessionId: "s" })), { code: "vibe64_pages_archived" });
    await assert.rejects(inProject(() => pages.updatePageData({ pageId: page.id, data: Buffer.from("not json").toString("base64"), by: alice, sessionId: "s" })),
      { code: "vibe64_pages_data_invalid", status: 400 });
    await assert.rejects(inProject(() => pages.updatePageData({ pageId: page.id, data: Buffer.alloc(5 * 1024 * 1024 + 1, "a").toString("base64"), by: alice, sessionId: "s" })),
      { code: "vibe64_pages_data_invalid", status: 400, message: "A page's data.json holds at most 5 MiB." });
    assert.equal(published.length, before, "a failed update announces nothing");

    // Deleting the archived page tells the other Pages lists and an open viewer that it is gone.
    await inProject(() => pages.deletePage({ pageId: page.id }));
    assert.deepEqual(pageChanges().slice(before), [{ pageId: page.id, version: 4, action: "deleted" }]);
    assert.equal(pagesChangedPayloadMatches(published.at(-1).realtime.payload, SLUG, page.id), true);
    const { page: current } = await inProject(() => pages.publishPage({ title: "Current", files: files("<p>Now</p>"), by: alice, sessionId: "s" }));
    const beforeRefusal = published.length;
    await assert.rejects(inProject(() => pages.deletePage({ pageId: current.id })), { code: "vibe64_pages_delete_requires_archive" });
    assert.equal(published.length, beforeRefusal, "a refused delete announces nothing");
  }, { publishPagesChanged });
});

/**
 * The page's refresh runs once the run under way has recorded how it ended, however it ended, read until it has: a
 * failed run is reported with its message at once, never waited on to the test's time limit (5 s at most).
 */
async function endedRuns(readRuns) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const { runs } = await readRuns();
    if (runs.length || Date.now() > deadline) return runs;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("a command refresh's new data.json is announced with the page's new version", async () => {
  const { publishPagesChanged, pageChanges } = recordedAnnouncements();
  const source = await mkdtemp(path.join(tmpdir(), "vibe64-pages-saved-"));
  try {
    const git = (...args) => promisify(execFile)("git", ["-C", source, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args]);
    await git("init", "--quiet", "--initial-branch=main");
    await git("commit", "--quiet", "--allow-empty", "-m", "Saved");
    // The refresh's script, played by the command runner: it writes the page's new data where it is told to.
    const runCommand = async (request) => {
      await writeFile(request.env.VIBE64_PAGE_DATA, JSON.stringify({ total: 9 }));
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    };
    await withPages(async ({ pages, inProject }) => {
      const { page } = await inProject(() => pages.publishPage({ title: "Totals", files: files("<p>Totals</p>", { "data.json": "{}" }), by: alice, sessionId: "s" }));
      await inProject(() => pages.setPageRefresh({
        pageId: page.id, kind: "command", every: "30m", script: { name: "refresh.mjs", base64: Buffer.from("// played").toString("base64") }, by: alice, sessionId: "s"
      }));
      await inProject(() => pages.runRefreshNow({ pageId: page.id, by: alice }));
      // The run ends by recording itself, after its new version is written and announced, or as soon as it fails.
      const runs = await endedRuns(() => inProject(() => pages.refreshRuns({ pageId: page.id })));
      await pages.closeRefreshes();
      assert.equal(runs[0]?.outcome, "refreshed", runs[0]?.message ?? "no run was recorded");
      assert.deepEqual(pageChanges(), [
        { pageId: page.id, version: 1, action: "published" },
        { pageId: page.id, version: 2, action: "refreshed" }
      ]);
    }, {
      publishPagesChanged,
      runCommand,
      savedProject: { repositoryMode: "local_source", sourceRoot: source, repository: { defaultBranch: "main" } }
    });
  } finally {
    await rm(source, { force: true, recursive: true });
  }
});

test("a page needs a title: a blank one is refused, and nothing is published", async () => {
  await withPages(async ({ pages, inProject, projectRuntimeRoot }) => {
    // The title is read from the request, never from the page's own <title> or the fallback name.
    for (const title of ["   ", "\n\t"]) {
      await assert.rejects(
        inProject(() => pages.publishPage({ title, fallbackTitle: "status board", files: files("<title>Board</title><p>x</p>"), by: alice, sessionId: "s" })),
        { code: "vibe64_pages_title_required", status: 400, message: "A page needs a title." }
      );
    }
    const list = await readdir(path.join(projectRuntimeRoot, "pages")).catch((error) => (error.code === "ENOENT" ? [] : Promise.reject(error)));
    assert.deepEqual(list, [], "no page folder was made");
  });
});

test("a version folder left by a write that never finished its record does not stop the page's next versions", async () => {
  await withPages(async ({ pages, inProject, projectRuntimeRoot }) => {
    const { page } = await inProject(() => pages.publishPage({ title: "Board", files: files("<p>1</p>"), by: alice, sessionId: "s" }));
    // Version 2's files were renamed into place, then the editor stopped (or the disk filled) before page.json named
    // them: the record still says version 1.
    const stale = path.join(projectRuntimeRoot, "pages", page.id, "versions", "2");
    await mkdir(stale, { recursive: true });
    await writeFile(path.join(stale, "index.html"), "<p>never recorded</p>");
    const updated = (await inProject(() => pages.updatePage({ pageId: page.id, files: files("<p>2</p>"), by: alice, sessionId: "s" }))).page;
    assert.equal(updated.version, 2);
    assert.equal(await readFile(path.join(stale, "index.html"), "utf8"), "<p>2</p>", "version 2 holds the files its record names");
    const refreshed = (await inProject(() => pages.updatePageData({ pageId: page.id, data: Buffer.from("{\"n\":3}").toString("base64"), by: alice, sessionId: "s" }))).page;
    assert.equal(refreshed.version, 3, "and the versions after it follow");
  });
});
