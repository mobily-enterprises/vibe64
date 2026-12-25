import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DAEMON_USERNAME_PREFIX } from "../../packages/vibe64-execution/src/host/hostAccounts.js";
import { checkedSessionView, sessionViewLines } from "../../packages/vibe64-execution/src/host/sessionView.js";
import { managedServicesLines, projectServiceFolders, sessionServiceFolders } from "../../packages/vibe64-execution/src/host/workspaceHiddenFolders.js";

// A workspace's services folder holds folders sessions use directly, and some of them hold one folder per project (a
// project's SQLite databases, with the journals SQLite writes beside each file, and its speech credentials). A unit of
// one person's session sees, of those, only the folders of projects that person has sessions in (security pass, item
// 19, finding 011-3): a unit of person B's session can't reach project A's folders when B has no session of A, and a
// unit of a session of A's still reaches its own project's database.

const owner = { username: `${DAEMON_USERNAME_PREFIX}shop`, uid: 1000 };
const settings = { VIBE64_SESSION_SERVICE_FOLDERS: "sqlite voice", VIBE64_PROJECT_SERVICE_FOLDERS: "sqlite voice" };
const VOICE_SHOP = "a".repeat(64);
const VOICE_BLOG = "b".repeat(64);

async function workspace(t) {
  const managedRoot = await mkdtemp(path.join(os.tmpdir(), "session-services-view-"));
  t.after(() => rm(managedRoot, { force: true, recursive: true }));
  const root = path.join(managedRoot, "shop");
  const services = path.join(root, "services");
  const sessionFolder = (project, id) => path.join(root, "projects", project, "sessions", "active", id);
  for (const folder of [sessionFolder("shop", "a1"), sessionFolder("blog", "b1"), path.join(services, "sqlite", "shop"),
    path.join(services, "sqlite", "blog"), path.join(services, "voice", VOICE_SHOP), path.join(services, "voice", VOICE_BLOG),
    path.join(services, "opencode")]) {
    await mkdir(folder, { recursive: true });
  }
  return { managedRoot, root, services, sessionFolder };
}

// The lines root gives a unit of a session with this view, as managedExecution.js puts them together: the services
// folder's (with the folders holding a folder per project walled) and the view's.
function unitLines(place, view) {
  const checked = checkedSessionView(view, owner, { settings, managedRoot: place.managedRoot });
  return [
    ...managedServicesLines(owner, {
      sessionFolders: sessionServiceFolders(settings),
      walled: checked ? projectServiceFolders(settings) : [],
      managedRoot: place.managedRoot
    }),
    ...sessionViewLines(owner, checked, { settings, managedRoot: place.managedRoot, list: () => [] })
  ];
}

// What a unit with these lines can reach of `file`: bound back, or below an empty folder and not bound back.
function reaches(lines, file) {
  const bound = lines.filter((line) => /^BindPaths=-?/u.test(line)).map((line) => line.replace(/^BindPaths=-?/u, ""));
  if (bound.some((entry) => file === entry || file.startsWith(`${entry}/`))) return true;
  return !lines.some((line) => line.startsWith("TemporaryFileSystem=") && file.startsWith(`${line.slice(20).replace(/:ro$/u, "")}/`));
}

test("a unit of person B's session can't reach project A's SQLite or speech folder when B has no session of A", async (t) => {
  const place = await workspace(t);
  const lines = unitLines(place, {
    sessions: [{ folder: place.sessionFolder("blog", "b1") }],
    serviceFolders: ["sqlite/blog", `voice/${VOICE_BLOG}`]
  });
  const file = (...parts) => path.join(place.services, ...parts);
  assert.deepEqual({
    shopDatabase: reaches(lines, file("sqlite", "shop", "shop.sqlite")),
    shopJournal: reaches(lines, file("sqlite", "shop", "shop.sqlite-wal")),
    shopSpeech: reaches(lines, file("voice", VOICE_SHOP, "development", "a1", "speech.token")),
    flatSqliteFolder: reaches(lines, file("sqlite", "old.sqlite")),
    ownDatabase: reaches(lines, file("sqlite", "blog", "blog.sqlite")),
    ownJournal: reaches(lines, file("sqlite", "blog", "blog.sqlite-journal")),
    ownSpeech: reaches(lines, file("voice", VOICE_BLOG, "development", "b1", "speech.token")),
    openCode: reaches(lines, file("opencode", "opencode.db"))
  }, {
    shopDatabase: false,
    shopJournal: false,
    shopSpeech: false,
    flatSqliteFolder: false,
    ownDatabase: true,
    ownJournal: true,
    ownSpeech: true,
    openCode: true
  }, lines.join("\n"));
});

test("a unit of a session of project A still opens A's database and speech credential", async (t) => {
  const place = await workspace(t);
  const lines = unitLines(place, {
    sessions: [{ folder: place.sessionFolder("shop", "a1") }],
    serviceFolders: ["sqlite/shop", `voice/${VOICE_SHOP}`]
  });
  assert.equal(reaches(lines, path.join(place.services, "sqlite", "shop", "shop.sqlite")), true, lines.join("\n"));
  assert.equal(reaches(lines, path.join(place.services, "sqlite", "shop", "shop.sqlite-wal")), true);
  assert.equal(reaches(lines, path.join(place.services, "voice", VOICE_SHOP, "development", "a1", "speech.token")), true);
  assert.equal(reaches(lines, path.join(place.services, "sqlite", "blog", "blog.sqlite")), false);
});

test("a unit of no session's view keeps every project's service folders, as before the wall", async (t) => {
  const place = await workspace(t);
  const lines = unitLines(place, undefined);
  assert.equal(reaches(lines, path.join(place.services, "sqlite", "shop", "shop.sqlite")), true, lines.join("\n"));
  assert.equal(reaches(lines, path.join(place.services, "voice", VOICE_BLOG, "token")), true);
});

test("root refuses a view's service folder that is not one project's folder of a walled services folder", async (t) => {
  const place = await workspace(t);
  const check = (serviceFolders, hostSettings = settings) => checkedSessionView({
    sessions: [{ folder: place.sessionFolder("blog", "b1") }], serviceFolders
  }, owner, { settings: hostSettings, managedRoot: place.managedRoot });
  assert.deepEqual(check(["sqlite/blog", "sqlite/blog"]).serviceFolders, ["sqlite/blog"]);
  for (const bad of ["sqlite", "sqlite/blog/x", "sqlite/../voice", "opencode/x", "mariadb/data", "sqlite/.hidden", "/sqlite/blog", 7]) {
    assert.throws(() => check([bad]), /no project's folder/u, String(bad));
  }
  assert.throws(() => check("sqlite/blog"), /not a list/u);
  assert.throws(() => check(["sqlite/blog"], { VIBE64_SESSION_SERVICE_FOLDERS: "sqlite voice" }), /no project's folder/u,
    "a host that walls no folder accepts none");
  assert.throws(() => projectServiceFolders({ VIBE64_SESSION_SERVICE_FOLDERS: "voice", VIBE64_PROJECT_SERVICE_FOLDERS: "sqlite" }),
    /no folder sessions use/u);
  // A project's folder reached through a link is refused: binding it back would bind back where the link points.
  await symlink(path.join(place.services, "sqlite", "shop"), path.join(place.services, "sqlite", "linked"));
  assert.throws(() => check(["sqlite/linked"]), /not a folder/u);
});
