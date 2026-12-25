import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  access,
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { saveEnvUserValues } from "@local/vibe64-core/server/envUserValues";
import { privateProjectRoot } from "@local/vibe64-core/server/privateStores";
import { archiveBytes, archiveLimitMs } from "@local/vibe64-execution/server/archiveProgress";
import { removeTree } from "@local/vibe64-execution/server/removeTree";
import { sessionTempPath } from "@local/vibe64-core/server/sessionSourcePath";
import { prepareSessionTempFolder } from "@local/vibe64-runtime/server/sessionTempFolder";
import { createProjectArchiveService } from "../../packages/vibe64-project/src/server/projectArchive.js";
import { createStudioProjectContext } from "../../packages/vibe64-core/src/server/studioProjectContext.js";
import { runVibe64Command } from "../../packages/vibe64-execution/src/server/index.js";

// The project lifecycle (see genesis/program/projects/project-archives.md).
// A host that adds managed databases or resource profiles tests them itself.

const execFileAsync = promisify(execFile);

// A file's ACL is set and read through tar's own ACL support, the archive's (tar --acls), so the rehearsal needs no ACL
// tools, which a host may lack (12 Dec 2026: no setfacl or getfacl where the editor ran its tests).
function tarHeader(name, size, type) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write("0000600\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136);
  header.write("        ", 148);
  header.write(type, 156);
  header.write("ustar\0", 257);
  header.write("00", 263);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

function tarBlocks(buffer) {
  return Buffer.concat([buffer, Buffer.alloc((512 - (buffer.length % 512)) % 512)]);
}

/** Writes `text` to `file` with an ACL entry giving `group` read and write, as tar --acls restores one. */
async function writeFileWithGroupAcl(file, text, group) {
  const acl = `user::rw-,group::r--,group:${group}:rw-,mask::rw-,other::---`;
  const body = ` SCHILY.acl.access=${acl}\n`;
  let length = body.length + 1;
  while (String(length).length + body.length !== length) length = String(length).length + body.length;
  const pax = Buffer.from(`${length}${body}`);
  const data = Buffer.from(text);
  const name = path.basename(file);
  const archive = path.join(path.dirname(file), `.${name}.acl.tar`);
  await writeFile(archive, Buffer.concat([tarHeader(`PaxHeaders/${name}`, pax.length, "x"), tarBlocks(pax),
    tarHeader(name, data.length, "0"), tarBlocks(data), Buffer.alloc(1024)]));
  try {
    await execFileAsync("tar", ["--acls", "-xf", archive, "-C", path.dirname(file)]);
  } finally {
    await rm(archive, { force: true });
  }
}

/** The file's access ACL as tar --acls archives it, one entry a line. */
async function accessAclOf(file) {
  const { stdout } = await execFileAsync("tar", ["--acls", "--format=pax", "-cf", "-", "-C", path.dirname(file),
    path.basename(file)], { encoding: "latin1", maxBuffer: 16 * 1024 * 1024 });
  const key = " SCHILY.acl.access=";
  const at = stdout.indexOf(key);
  if (at === -1) return "";
  // A pax record is "<its length> <key>=<value>\n", the length counting its own digits.
  const digits = /\d+$/u.exec(stdout.slice(Math.max(0, at - 20), at))?.[0] || "";
  return stdout.slice(at + key.length, at - digits.length + Number(digits) - 1);
}

async function withArchiveTest(callback) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-project-delete-"));
  try {
    const projectContext = createStudioProjectContext({
      env: {},
      explicitProjectsRoot: path.join(tempRoot, "projects"),
      explicitSystemRoot: path.join(tempRoot, "state"),
      home: tempRoot
    });
    await callback({ projectContext, tempRoot });
  } finally {
    // A tree a test leaves read-only (leaveReadOnlyTree) goes too.
    await removeTree(tempRoot);
  }
}

// A tree a tool left read-only, the incident's shape (removeTree.unit.test.js): a composition's .jskit folder 0550 with
// 0440 files, and a Go module cache 2500. A plain recursive rm stops half way in it with EACCES.
async function leaveReadOnlyTree(root) {
  const jskit = path.join(root, "app-composition", ".jskit");
  const goCache = path.join(root, "go", "pkg", "mod", "example.com", "lib@v1.0.0");
  await mkdir(path.join(jskit, "state"), { recursive: true });
  await mkdir(goCache, { recursive: true });
  await writeFile(path.join(jskit, "state", "entry.json"), "{}\n");
  await writeFile(path.join(goCache, "lib.go"), "package lib\n");
  for (const file of [path.join(jskit, "state", "entry.json"), path.join(goCache, "lib.go")]) await chmod(file, 0o440);
  for (const folder of [path.join(jskit, "state"), jskit]) await chmod(folder, 0o550);
  for (const folder of [goCache, path.dirname(goCache)]) await chmod(folder, 0o2500);
}

function practiceTraining(learnerUid = 42) {
  return {
    schemaVersion: 2,
    learnerKey: Buffer.from(String(learnerUid)).toString("base64url"),
    practiceId: "12345678-1234-4234-8234-123456789abc",
    pin: {
      course: { courseId: "intro-course", release: "0.1.0" },
      topic: { schemaVersion: 1, topicId: "intro-topic", release: "0.1.0", repository: "example/learn-intro",
        commit: "b".repeat(40), topicHash: "a".repeat(64) },
      lesson: { code: "LESSON-01", hash: "c".repeat(64) }
    },
    exercise: { kind: "bundled", sourcePath: "." }
  };
}

const PRACTICE_SLUG = "training-12345678123442348234123456789abc";

// A practice project in the learner's learning space, through the real local
// project context (standalone space under the managed source root). inScope
// runs an operation inside its practice scope, as the Learning owner does.
async function withPracticeTest(callback) {
  await withArchiveTest(async ({ tempRoot }) => {
    const projectContext = createStudioProjectContext({ env: {}, explicitSystemRoot: path.join(tempRoot, "state"),
      explicitManagedSourceRoot: path.join(tempRoot, "managed-source"), home: tempRoot,
      runtimeProfile: { local: true, mode: "local" } });
    const { learningSpaceRoot } = projectContext;
    assert.equal(learningSpaceRoot, path.join(tempRoot, "managed-source", ".learning"));
    const actor = { uid: 42, username: "learner" };
    const training = practiceTraining();
    const slug = PRACTICE_SLUG;
    const inScope = (operation, access = "write") => projectContext.runWithPracticeProjectScope(
      { actor, training, access, ...(access === "write" ? { allowDeleting: true } : {}) }, operation);
    await inScope(() => projectContext.createWorkspaceProjectRecord({ slug, training }), "create");
    const { projectContextRoot, projectRuntimeRoot } = await inScope(() => projectContext.readWorkspaceProjectState({ slug }));
    assert.equal(projectContextRoot, path.join(learningSpaceRoot, training.learnerKey, training.practiceId, slug));
    await callback({ actor, inScope, learningSpaceRoot, projectContext, projectContextRoot, projectRuntimeRoot, slug,
      tempRoot, training });
  });
}

// The tar run that writes a project's namespace archive (source.tgz, through the atomic writer's temporary file): it
// archives from the catalogue folder, where the state archive archives from the runtime roots' folder.
function namespaceArchiveRun(input, projectsRoot) {
  const args = input.args.map(String);
  return input.command === "tar" && args.includes("-czf") && path.resolve(args[args.indexOf("-C") + 1]) === path.resolve(projectsRoot);
}

// An ordinary catalogue project named like a practice project: created before
// the name was reserved (moved into place, since creation now refuses it).
async function createLegacyPracticeNamedProject(projectContext) {
  await projectContext.createWorkspaceProjectRecord({ slug: "legacy" });
  await rename(path.join(projectContext.projectsRoot, "legacy"), path.join(projectContext.projectsRoot, PRACTICE_SLUG));
  const legacyRuntimeRoot = projectContext.projectRuntimeRootForSlug("legacy");
  const practiceRuntimeRoot = projectContext.projectRuntimeRootForSlug(PRACTICE_SLUG);
  await rename(legacyRuntimeRoot, practiceRuntimeRoot);
  // Its record is in its private folder (Core's projectState.js), which goes with it.
  await rename(privateProjectRoot(legacyRuntimeRoot), privateProjectRoot(practiceRuntimeRoot));
  return path.join(projectContext.projectsRoot, PRACTICE_SLUG);
}

test("project deletion resumes after namespace removal failure without repeating completed steps", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    await projectContext.createWorkspaceProjectRecord({
      slug: "retry-project"
    });
    const projectContextRoot = path.join(projectContext.projectsRoot, "retry-project");
    const projectRuntimeRoot = projectContext.projectRuntimeRootForSlug("retry-project");
    await writeFile(path.join(projectContextRoot, "namespace-marker.json"), "{}\n", "utf8");
    let archiveInspections = 0;
    let closeAttempts = 0;
    let resourceRemovalAttempts = 0;
    let namespaceRemovalAttempts = 0;
    const service = createProjectArchiveService({
      clock: () => new Date("2026-06-19T09:00:00.000Z"),
      closeProjectRuntime: async () => {
        closeAttempts += 1;
        return {
          ok: true
        };
      },
      projectContext,
      hostResources: {
        remove: async () => {
          resourceRemovalAttempts += 1;
        }
      },
      // The namespace archive is created once: count its tar runs.
      runCommand: async (input) => {
        if (namespaceArchiveRun(input, projectContext.projectsRoot)) {
          archiveInspections += 1;
        }
        return runVibe64Command(input);
      },
      removePath: async (targetPath, options) => {
        if (path.resolve(targetPath) === path.resolve(projectContextRoot)) {
          namespaceRemovalAttempts += 1;
          if (namespaceRemovalAttempts === 1) {
            throw Object.assign(new Error("namespace busy"), {
              code: "namespace_busy"
            });
          }
        }
        return rm(targetPath, options);
      }
    });

    await assert.rejects(
      () => service.archiveProject({
        slug: "retry-project"
      }),
      {
        code: "namespace_busy"
      }
    );
    assert.equal(closeAttempts, 1);
    assert.equal(namespaceRemovalAttempts, 1);
    assert.equal(resourceRemovalAttempts, 1);
    assert.equal(archiveInspections, 1);
    await access(projectContextRoot);
    await access(projectRuntimeRoot);
    const interrupted = await projectContext.readWorkspaceProjectState({
      slug: "retry-project"
    });
    assert.ok(interrupted.metadata.deletion.steps["runtime-closed"]);
    assert.ok(interrupted.metadata.deletion.steps["source-archived"]);
    assert.ok(interrupted.metadata.deletion.steps["state-archived"]);
    assert.ok(interrupted.metadata.deletion.steps["resources-archived"]);
    assert.ok(interrupted.metadata.deletion.steps["bundle-validated"]);
    assert.ok(interrupted.metadata.deletion.steps["resources-removed"]);
    assert.equal(interrupted.metadata.deletion.steps["source-removed"], undefined);
    // The failure's reason stays with the project, for the Projects page's Retry deletion.
    assert.deepEqual(interrupted.metadata.deletion.failure, {
      code: "namespace_busy",
      message: "namespace busy",
      at: "2026-06-19T09:00:00.000Z"
    });
    await assert.rejects(
      () => projectContext.readWorkspaceProject({
        slug: "retry-project"
      }),
      {
        code: "vibe64_project_deleting"
      }
    );

    const completed = await service.archiveProject({
      slug: "retry-project"
    });

    assert.equal(completed.ok, true);
    // Bundle records are written atomically and privately, leaving no temporary file.
    const bundleEntries = await readdir(completed.bundlePath);
    assert.deepEqual(bundleEntries.filter((name) => /\.(?:partial|tmp)$/u.test(name)), []);
    for (const name of bundleEntries.filter((entry) => entry.endsWith(".json"))) {
      assert.equal((await stat(path.join(completed.bundlePath, name))).mode & 0o777, 0o600, name);
    }
    assert.equal(closeAttempts, 1);
    assert.equal(namespaceRemovalAttempts, 2);
    assert.equal(resourceRemovalAttempts, 1);
    assert.equal(archiveInspections, 1);
    await assert.rejects(() => access(projectContextRoot), {
      code: "ENOENT"
    });
    await assert.rejects(() => access(projectRuntimeRoot), {
      code: "ENOENT"
    });

    const replayed = await service.archiveProject({
      slug: "retry-project"
    });
    assert.equal(replayed.bundlePath, completed.bundlePath);
    assert.equal(closeAttempts, 1);
    assert.equal(namespaceRemovalAttempts, 2);
    assert.equal(resourceRemovalAttempts, 1);
  });
});

test("one uninterrupted deletion lists each archive once when created and once when validated", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    await projectContext.createWorkspaceProjectRecord({ slug: "single-run" });
    const listings = new Map();
    const service = createProjectArchiveService({
      closeProjectRuntime: async () => ({ ok: true }),
      projectContext,
      runCommand: async (input) => {
        if (input.args[0] === "-tzf") {
          const name = path.basename(input.args[1]);
          listings.set(name, (listings.get(name) || 0) + 1);
        }
        return runVibe64Command(input);
      }
    });
    const completed = await service.archiveProject({ slug: "single-run" });
    assert.equal(completed.ok, true);
    assert.deepEqual(Object.fromEntries(listings), { "source.tgz": 2, "runtime-state.tgz": 2 });
  });
});

test("the namespace archive leaves out rebuildable output at each session source root, exactly once", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    await projectContext.createWorkspaceProjectRecord({ slug: "lean" });
    const root = path.join(projectContext.projectsRoot, "lean");
    const source = path.join(root, "sessions", "active", "s1", "source");
    for (const dir of ["node_modules/pkg", "src/build", "dist"]) await mkdir(path.join(source, dir), { recursive: true });
    for (const file of ["node_modules/pkg/index.js", "src/build/keep.js", "dist/app.js"]) await writeFile(path.join(source, file), "x\n");
    // The project's setup cache is rebuildable too: Workspace setup works when it is empty.
    await mkdir(path.join(root, "setup-cache", "npm"), { recursive: true });
    await writeFile(path.join(root, "setup-cache", "npm", "index-v5"), "x\n");
    let createArgs = [];
    const service = createProjectArchiveService({
      closeProjectRuntime: async () => ({ ok: true }),
      projectContext,
      runCommand: async (input) => {
        if (namespaceArchiveRun(input, projectContext.projectsRoot)) createArgs = input.args;
        return runVibe64Command(input);
      }
    });
    const completed = await service.archiveProject({ slug: "lean" });
    const excludes = createArgs.flatMap((entry, index) => (createArgs[index - 1] === "--exclude" ? [entry] : []));
    assert.equal(excludes.length, 22);
    assert.deepEqual(excludes.slice(-2), ["lean/setup-cache", "lean/setup-cache/*"]);
    assert.deepEqual(excludes.slice(0, 2), ["lean/sessions/*/*/source/.jskit/cache", "lean/sessions/*/*/source/.jskit/cache/*"]);
    assert.ok(excludes.includes("lean/sessions/*/*/source/node_modules"));
    assert.ok(excludes.slice(0, -2).every((pattern) => pattern.startsWith("lean/sessions/*/*/source/") &&
      !pattern.slice("lean/".length).includes("sessions/*/*/source/sessions")), "the session prefix appears once");
    const { stdout } = await execFileAsync("tar", ["-tzf", path.join(completed.bundlePath, "source.tgz")]);
    assert.ok(stdout.includes("lean/sessions/active/s1/source/src/build/keep.js"), "nested source directories are kept");
    assert.ok(!stdout.includes("node_modules"));
    assert.ok(!stdout.includes("source/dist"));
    assert.ok(!stdout.includes("setup-cache"));
  });
});

test("the state archive leaves out each session's Drop Zone, usage recordings and architecture caches", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    await projectContext.createWorkspaceProjectRecord({ slug: "kept" });
    const runtimeRoot = projectContext.projectRuntimeRootForSlug("kept");
    for (const state of ["active", "closing"]) {
      const session = path.join(runtimeRoot, "sessions", state, `${state}-one`);
      for (const file of ["drop-zone/upload.txt", "usage-recordings/rec_aaaaaaaaaaaaaaaaaaaa/recording.json",
        "architecture-cache/jskit/jskit-calls.json", "notes.txt"]) {
        await mkdir(path.dirname(path.join(session, file)), { recursive: true });
        await writeFile(path.join(session, file), "x\n");
      }
    }
    const service = createProjectArchiveService({ closeProjectRuntime: async () => ({ ok: true }), projectContext, runCommand: runVibe64Command });
    const completed = await service.archiveProject({ slug: "kept" });
    const listing = String((await execFileAsync("tar", ["-tzf", path.join(completed.bundlePath, "runtime-state.tgz")])).stdout);
    for (const state of ["active", "closing"]) assert.ok(listing.includes(`sessions/${state}/${state}-one/notes.txt`));
    for (const name of ["drop-zone", "usage-recordings", "architecture-cache"]) assert.equal(listing.includes(`/${name}/`), false, name);
  });
});

test("archive recovery rehearsal restores session source and conversation ACLs and detects corruption", async () => {
  await withArchiveTest(async ({ projectContext, tempRoot }) => {
    const slug = "restore-rehearsal";
    await projectContext.createWorkspaceProjectRecord({
      slug
    });
    const projectContextRoot = path.join(projectContext.projectsRoot, slug);
    const projectRuntimeRoot = projectContext.projectRuntimeRootForSlug(slug);
    const sessionSourceFile = path.join(
      projectContextRoot,
      "sessions",
      "active",
      "session-one",
      "source",
      "src",
      "city.js"
    );
    const conversationFile = path.join(
      projectRuntimeRoot,
      "sessions",
      "active",
      "session-one",
      "conversations",
      "conversation-one",
      "messages.jsonl"
    );
    await Promise.all([
      mkdir(path.dirname(sessionSourceFile), {
        recursive: true
      }),
      mkdir(path.dirname(conversationFile), {
        recursive: true
      })
    ]);
    const currentGroup = String((await execFileAsync("id", ["-gn"])).stdout || "").trim();
    await Promise.all([
      writeFileWithGroupAcl(sessionSourceFile, "export const city = 'recoverable';\n", currentGroup),
      writeFileWithGroupAcl(conversationFile, "{\"role\":\"user\",\"content\":\"recover me\"}\n", currentGroup)
    ]);
    for (const file of [sessionSourceFile, conversationFile]) {
      assert.match(await accessAclOf(file), new RegExp(`^group:${currentGroup}:rw-$`, "mu"), "the source has the ACL");
    }
    const service = createProjectArchiveService({
      clock: () => new Date("2026-08-16T12:34:56.789Z"),
      closeProjectRuntime: async () => ({
        ok: true
      }),
      projectContext
    });

    const archived = await service.archiveProject({
      slug
    });
    const restoredSourceParent = path.join(tempRoot, "restored-source");
    const restoredStateParent = path.join(tempRoot, "restored-state");
    await Promise.all([
      mkdir(restoredSourceParent),
      mkdir(restoredStateParent)
    ]);
    await Promise.all([
      execFileAsync("tar", [
        "--acls",
        "--xattrs",
        "-xzf",
        path.join(archived.bundlePath, "source.tgz"),
        "-C",
        restoredSourceParent
      ]),
      execFileAsync("tar", [
        "--acls",
        "--xattrs",
        "-xzf",
        path.join(archived.bundlePath, "runtime-state.tgz"),
        "-C",
        restoredStateParent
      ])
    ]);
    const restoredSessionSourceFile = path.join(
      restoredSourceParent,
      slug,
      "sessions",
      "active",
      "session-one",
      "source",
      "src",
      "city.js"
    );
    const restoredConversationFile = path.join(
      restoredStateParent,
      slug,
      "sessions",
      "active",
      "session-one",
      "conversations",
      "conversation-one",
      "messages.jsonl"
    );
    assert.equal(
      await readFile(restoredSessionSourceFile, "utf8"),
      "export const city = 'recoverable';\n"
    );
    assert.equal(
      await readFile(restoredConversationFile, "utf8"),
      "{\"role\":\"user\",\"content\":\"recover me\"}\n"
    );
    for (const restoredFile of [restoredSessionSourceFile, restoredConversationFile]) {
      assert.match(await accessAclOf(restoredFile), new RegExp(`^group:${currentGroup}:rw-$`, "mu"));
    }

    await appendFile(path.join(archived.bundlePath, "runtime-state.tgz"), "corrupt", "utf8");
    await assert.rejects(
      () => service.archiveProject({
        slug
      }),
      {
        code: "vibe64_project_archive_artifact_changed"
      }
    );
  });
});

test("a deletion failure whose reason cannot be recorded is logged, and the deletion's own error is still thrown", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    await projectContext.createWorkspaceProjectRecord({ slug: "unrecorded" });
    const deletionError = Object.assign(new Error("runtime would not close"), { code: "runtime_busy" });
    const warnings = [];
    const service = createProjectArchiveService({
      closeProjectRuntime: async () => { throw deletionError; },
      logger: { info() {}, error() {}, debug() {}, warn: (fields, message) => warnings.push({ fields, message }) },
      projectContext: {
        ...projectContext,
        async recordWorkspaceProjectDeletionFailure() {
          throw Object.assign(new Error("disk full\nsecond line"), { code: "ENOSPC" });
        }
      }
    });

    await assert.rejects(service.archiveProject({ slug: "unrecorded" }), (error) => error === deletionError);
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0].fields, {
      event: "vibe64.project.delete.failure-not-recorded",
      slug: "unrecorded",
      code: "ENOSPC",
      message: "disk full",
      failureCode: "runtime_busy"
    });
  });
});

test("project deletion refuses a state path that is not the slug's exact runtime root", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    await projectContext.createWorkspaceProjectRecord({
      slug: "safe-project"
    });
    const actualState = await projectContext.readWorkspaceProjectState({
      slug: "safe-project"
    });
    const unsafeContext = {
      ...projectContext,
      async readWorkspaceProjectState() {
        return {
          ...actualState,
          projectRuntimeRoot: path.join(projectContext.systemRoot, "projects", "another-project")
        };
      }
    };
    const service = createProjectArchiveService({
      closeProjectRuntime: async () => ({
        ok: true
      }),
      projectContext: unsafeContext
    });

    await assert.rejects(
      () => service.archiveProject({
        slug: "safe-project"
      }),
      {
        code: "vibe64_project_state_outside_system_root"
      }
    );
    await access(path.join(projectContext.projectsRoot, "safe-project"));
    await access(projectContext.projectRuntimeRootForSlug("safe-project"));
  });
});

test("a pinned source blocks deletion before deletion state or resources change", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    await projectContext.createWorkspaceProjectRecord({ slug: "pinned-project" });
    const sessions = path.join(projectContext.projectSessionSourceRootForSlug("pinned-project"), "sessions");
    await mkdir(sessions, { recursive: true });
    await symlink("active/main-session", path.join(sessions, "pinned"));
    const before = await projectContext.readWorkspaceProjectState({ slug: "pinned-project" });
    const service = createProjectArchiveService({ projectContext,
      closeProjectRuntime: async () => { throw new Error("must not close"); },
      hostResources: {
        archive: async () => { throw new Error("must not archive"); },
        remove: async () => { throw new Error("must not remove"); }
      }
    });
    await assert.rejects(service.archiveProject({ slug: "pinned-project",
      beforeRemove: async () => { throw new Error("the owner's step must not run after a refusal"); } }), { code: "vibe64_project_pinned" });
    assert.deepEqual((await projectContext.readWorkspaceProjectState({ slug: "pinned-project" })).metadata, before.metadata);
  });
});

test("deleting a project whose session source and state hold a tree a tool left read-only removes both whole", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    await projectContext.createWorkspaceProjectRecord({ slug: "tools" });
    const projectContextRoot = path.join(projectContext.projectsRoot, "tools");
    const projectRuntimeRoot = projectContext.projectRuntimeRootForSlug("tools");
    await leaveReadOnlyTree(path.join(projectContextRoot, "sessions", "active", "s1", "source"));
    await leaveReadOnlyTree(path.join(projectRuntimeRoot, "sessions", "active", "s1", "tools"));
    const service = createProjectArchiveService({ closeProjectRuntime: async () => ({ ok: true }), projectContext,
      runCommand: runVibe64Command });
    assert.equal((await service.archiveProject({ slug: "tools" })).ok, true);
    await assert.rejects(access(projectContextRoot), { code: "ENOENT" });
    await assert.rejects(access(projectRuntimeRoot), { code: "ENOENT" });
  });
});

test("removing a practice project whose session source and state hold a tree a tool left read-only removes both whole", async () => {
  await withPracticeTest(async ({ inScope, projectContext, projectContextRoot, projectRuntimeRoot, slug }) => {
    await leaveReadOnlyTree(path.join(projectContextRoot, "sessions", "active", "s1", "source"));
    await leaveReadOnlyTree(path.join(projectRuntimeRoot, "sessions", "active", "s1", "tools"));
    const service = createProjectArchiveService({ projectContext, closeProjectRuntime: async () => ({ ok: true }) });
    assert.equal((await inScope(() => service.removeProject({ slug }))).removed, true);
    await assert.rejects(access(projectContextRoot), { code: "ENOENT" });
    await assert.rejects(access(projectRuntimeRoot), { code: "ENOENT" });
  });
});

test("light practice deletion resumes after namespace removal failure", async () => {
  await withPracticeTest(async ({ actor, inScope, projectContext, projectContextRoot, slug, training }) => {
    let closeAttempts = 0;
    let resourceRemovalAttempts = 0;
    let namespaceRemovalAttempts = 0;
    const service = createProjectArchiveService({ projectContext,
      closeProjectRuntime: async () => { closeAttempts += 1; return { ok: true }; },
      hostResources: {
        archive: async () => { throw new Error("must not archive"); },
        remove: async () => { resourceRemovalAttempts += 1; }
      },
      removePath: async (targetPath, options) => {
        if (path.resolve(targetPath) === path.resolve(projectContextRoot) && ++namespaceRemovalAttempts === 1) {
          throw Object.assign(new Error("namespace busy"), { code: "namespace_busy" });
        }
        return rm(targetPath, options);
      } });
    // The owner's step runs under the lock before the deletion marker, and again on a resume.
    const steps = [];
    const beforeRemove = async () => { steps.push(Boolean((await projectContext.readWorkspaceProjectState({ slug })).metadata.deletion)); };
    await assert.rejects(inScope(() => service.removeProject({ slug, beforeRemove })), { code: "namespace_busy" });
    const interrupted = await inScope(() => projectContext.readWorkspaceProjectState({ slug }));
    assert.ok(interrupted.metadata.deletion.steps["runtime-closed"]);
    assert.ok(interrupted.metadata.deletion.steps["resources-removed"]);
    assert.equal(interrupted.metadata.deletion.steps["source-archived"], undefined);
    assert.equal(interrupted.metadata.deletion.steps["source-removed"], undefined);
    // An open page on a practice project being deleted gets core's clean not-found.
    await assert.rejects(() => projectContext.runWithPracticeProjectScope({ actor, training, requireProject: true }, () => assert.fail()),
      { code: "vibe64_practice_project_deleted", statusCode: 404 });
    assert.equal(await inScope(() => service.projectExists({ slug })), true, "an interrupted removal stays listed for the retry");
    assert.equal((await inScope(() => service.removeProject({ slug, beforeRemove }))).removed, true);
    assert.deepEqual(steps, [false, true]);
    assert.equal(closeAttempts, 1);
    assert.equal(resourceRemovalAttempts, 1);
    assert.equal(namespaceRemovalAttempts, 2);
    await assert.rejects(() => access(projectContext.projectRuntimeRootForSlug(slug)), { code: "ENOENT" });
    await assert.rejects(() => access(path.dirname(projectContextRoot)), { code: "ENOENT" },
      "the empty practice directory goes with its namespace");
    assert.equal(await inScope(() => service.projectExists({ slug })), false);
    assert.deepEqual(await inScope(() => service.removeProject({ slug, beforeRemove })), { ok: true, slug, removed: false },
      "a completed removal replays without effects");
    assert.deepEqual(steps, [false, true]);
  });
});

test("a pinned session blocks light practice deletion before deletion state changes", async () => {
  await withPracticeTest(async ({ inScope, projectContext, slug }) => {
    const sessions = path.join(await inScope(() => projectContext.projectSessionSourceRootForSlug(slug)), "sessions");
    await mkdir(sessions, { recursive: true });
    await symlink("active/main-session", path.join(sessions, "pinned"));
    const before = await inScope(() => projectContext.readWorkspaceProjectState({ slug }));
    const service = createProjectArchiveService({ projectContext,
      closeProjectRuntime: async () => { throw new Error("must not close"); },
      hostResources: {
        archive: async () => { throw new Error("must not archive"); },
        remove: async () => { throw new Error("must not remove"); }
      } });
    await assert.rejects(inScope(() => service.removeProject({ slug,
      beforeRemove: async () => { throw new Error("the owner's step must not run after a refusal"); } })),
      { code: "vibe64_project_pinned", statusCode: 409, message: "Unpin session main-session before deleting this practice project." });
    assert.deepEqual((await inScope(() => projectContext.readWorkspaceProjectState({ slug }))).metadata, before.metadata);
    assert.deepEqual(await inScope(() => service.canRemoveProject({ slug })),
      { ok: false, code: "vibe64_project_pinned", reason: "Unpin session main-session before deleting this practice project." });
    assert.deepEqual((await inScope(() => projectContext.readWorkspaceProjectState({ slug }))).metadata, before.metadata,
      "the preflight writes nothing");
  });
});

test("light deletion refuses a catalogue project, which keeps archive-only deletion", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    await projectContext.createWorkspaceProjectRecord({ slug: "ordinary" });
    const before = await projectContext.readWorkspaceProjectState({ slug: "ordinary" });
    const service = createProjectArchiveService({ projectContext,
      closeProjectRuntime: async () => { throw new Error("must not close"); } });
    await assert.rejects(service.removeProject({ slug: "ordinary" }), { code: "vibe64_project_not_practice", statusCode: 409 });
    assert.deepEqual(await service.canRemoveProject({ slug: "ordinary" }), { ok: false, code: "vibe64_project_not_practice",
      reason: "Only practice projects can be deleted without an archive. Use Delete project instead." });
    assert.deepEqual((await projectContext.readWorkspaceProjectState({ slug: "ordinary" })).metadata, before.metadata);
    await access(path.join(projectContext.projectsRoot, "ordinary"));
  });
});

test("a practice slug is archived or removed only inside its practice scope, refused before any deletion marker", async () => {
  await withPracticeTest(async ({ inScope, projectContext, projectContextRoot, slug }) => {
    const before = await inScope(() => projectContext.readWorkspaceProjectState({ slug }));
    const service = createProjectArchiveService({ projectContext,
      closeProjectRuntime: async () => { throw new Error("must not close"); } });
    await assert.rejects(service.archiveProject({ slug }), { code: "vibe64_practice_scope_required", statusCode: 409 });
    await assert.rejects(service.removeProject({ slug }), { code: "vibe64_practice_scope_required", statusCode: 409 });
    assert.deepEqual((await inScope(() => projectContext.readWorkspaceProjectState({ slug }))).metadata, before.metadata);
    await access(projectContextRoot);
  });
});

test("a catalogue project named like a practice project, without a practice marker, is still archived", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    const namespace = await createLegacyPracticeNamedProject(projectContext);
    const service = createProjectArchiveService({ projectContext, closeProjectRuntime: async () => ({ ok: true }) });
    const archived = await service.archiveProject({ slug: PRACTICE_SLUG });
    assert.equal(archived.ok, true);
    assert.equal(path.dirname(path.dirname(archived.bundlePath)), path.join(projectContext.systemRoot, "editor-private", "project-archives"));
    await assert.rejects(() => access(namespace), { code: "ENOENT" });
  });
});

test("a catalogue project named like a practice project resumes after its namespace is gone and replays its archive", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    const namespace = await createLegacyPracticeNamedProject(projectContext);
    const projectRuntimeRoot = projectContext.projectRuntimeRootForSlug(PRACTICE_SLUG);
    let stateRemovalAttempts = 0;
    const service = createProjectArchiveService({ projectContext, closeProjectRuntime: async () => ({ ok: true }),
      removePath: async (targetPath, options) => {
        if (path.resolve(targetPath) === path.resolve(projectRuntimeRoot) && ++stateRemovalAttempts === 1) {
          throw Object.assign(new Error("state busy"), { code: "state_busy" });
        }
        return rm(targetPath, options);
      } });
    await assert.rejects(service.archiveProject({ slug: PRACTICE_SLUG }), { code: "state_busy" });
    await assert.rejects(() => access(namespace), { code: "ENOENT" }, "the namespace was removed before the interruption");
    const interrupted = await projectContext.readWorkspaceProjectState({ slug: PRACTICE_SLUG });
    assert.ok(interrupted.metadata.deletion.steps["source-removed"]);
    const completed = await service.archiveProject({ slug: PRACTICE_SLUG });
    assert.equal(completed.ok, true);
    assert.equal(stateRemovalAttempts, 2);
    await assert.rejects(() => access(projectRuntimeRoot), { code: "ENOENT" });
    const replayed = await service.archiveProject({ slug: PRACTICE_SLUG });
    assert.equal(replayed.bundlePath, completed.bundlePath);
    assert.deepEqual(replayed.artifacts, completed.artifacts);
  });
});

test("a practice archive uses the learning-space namespace and replays through the unchanged bundle scan", async () => {
  await withPracticeTest(async ({ inScope, projectContext, projectContextRoot, projectRuntimeRoot, slug, training }) => {
    // The learner's code lives in the practice session source root, which the
    // learning space keeps inside the namespace on both hosts.
    const sessionSource = path.join(await inScope(() => projectContext.projectSessionSourceRootForSlug(slug)),
      "sessions", "active", "s1", "source");
    assert.ok(sessionSource.startsWith(`${projectContextRoot}${path.sep}`));
    await mkdir(path.join(sessionSource, "node_modules", "left-pad"), { recursive: true });
    await writeFile(path.join(sessionSource, "app.js"), "practice\n");
    const archiveRoot = path.join(projectContext.systemRoot, "training", "practice-archives", training.learnerKey);
    const service = createProjectArchiveService({ projectContext, clock: () => new Date("2026-10-20T10:00:00.000Z"),
      closeProjectRuntime: async () => ({ ok: true }) });
    const archived = await inScope(() => service.archiveProject({ slug, archiveRoot }));
    assert.equal(archived.bundlePath, path.join(archiveRoot, slug, `20261020T100000000Z-${slug}`));
    const listing = String((await execFileAsync("tar", ["-tzf", path.join(archived.bundlePath, "source.tgz")])).stdout)
      .split("\n").filter(Boolean);
    assert.ok(listing.includes(`${slug}/sessions/active/s1/source/app.js`));
    assert.equal(listing.some((entry) => entry.includes("node_modules")), false);
    await assert.rejects(() => access(projectContextRoot), { code: "ENOENT" });
    await assert.rejects(() => access(path.dirname(projectContextRoot)), { code: "ENOENT" });
    await assert.rejects(() => access(projectRuntimeRoot), { code: "ENOENT" });
    const replayed = await inScope(() => service.archiveProject({ slug, archiveRoot }));
    assert.equal(replayed.bundlePath, archived.bundlePath);
    assert.deepEqual(replayed.artifacts, archived.artifacts);
  });
});

test("checkHeadroom asks the host before a fresh archive and the normal archive does not", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    await projectContext.createWorkspaceProjectRecord({ slug: "tight" });
    await projectContext.createWorkspaceProjectRecord({ slug: "normal" });
    const checks = [];
    const service = createProjectArchiveService({ projectContext, closeProjectRuntime: async () => ({ ok: true }),
      assertArchiveHeadroom: async (input) => {
        checks.push(input);
        throw Object.assign(new Error("Free workspace storage first."), { code: "archive_headroom_low" });
      } });
    const before = await projectContext.readWorkspaceProjectState({ slug: "tight" });
    await assert.rejects(service.archiveProject({ slug: "tight", checkHeadroom: true }), { code: "archive_headroom_low" });
    assert.deepEqual(checks.map(({ slug, projectContextRoot }) => [slug, projectContextRoot]),
      [["tight", path.join(projectContext.projectsRoot, "tight")]]);
    assert.deepEqual((await projectContext.readWorkspaceProjectState({ slug: "tight" })).metadata, before.metadata,
      "a refusal writes no deletion marker");
    assert.equal((await service.archiveProject({ slug: "normal" })).ok, true);
    assert.equal(checks.length, 1);
  });
});

test("deleting a project removes each active session's temporary folder, with the private values it holds, and no other project's", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    await projectContext.createWorkspaceProjectRecord({ slug: "secrets" });
    await projectContext.createWorkspaceProjectRecord({ slug: "kept" });
    const sourceOf = (slug, id) => path.join(projectContext.projectsRoot, slug, "sessions", "active", id, "source");
    const sources = [sourceOf("secrets", "s1"), sourceOf("secrets", "s2"), sourceOf("kept", "s1")];
    try {
      for (const source of sources) {
        await mkdir(source, { recursive: true });
        const temp = await prepareSessionTempFolder(source);
        // A value a secret question holds: 0600 in a 0700 folder of the session's temporary folder.
        await mkdir(path.join(temp, "secrets"), { mode: 0o700 });
        await writeFile(path.join(temp, "secrets", "API_TOKEN"), "value\n", { mode: 0o600 });
      }
      const service = createProjectArchiveService({ closeProjectRuntime: async () => ({ ok: true }), projectContext, runCommand: runVibe64Command });
      assert.equal((await service.archiveProject({ slug: "secrets" })).ok, true);
      for (const source of sources.slice(0, 2)) {
        await assert.rejects(access(sessionTempPath(source)), { code: "ENOENT" }, "the deleted project's session keeps no temporary folder");
      }
      assert.equal(await readFile(path.join(sessionTempPath(sources[2]), "secrets", "API_TOKEN"), "utf8"), "value\n");
    } finally {
      for (const source of sources) await rm(sessionTempPath(source), { force: true, recursive: true });
    }
  });
});

// A catalogue project's archive is built below the state root's project-archives, where the commands that write and
// list its archives run, and kept, once finished, in the editor's private state, which no session, agent or Preview
// reads: its Env values and its database dumps may hold secrets.
async function archivedInPrivateState(projectContext, slug, { runs = [], whileBuilt = async () => {} } = {}) {
  await projectContext.createWorkspaceProjectRecord({ slug });
  const { projectRuntimeRoot } = await projectContext.readWorkspaceProjectState({ slug });
  await saveEnvUserValues({ projectRuntimeRoot, environment: "dev",
    values: { API_KEY: { secret: true, value: "fixture-archived-secret" } } });
  const service = createProjectArchiveService({ projectContext, closeProjectRuntime: async () => ({ ok: true }),
    // Runs once the project's state is archived, while its bundle is still being built.
    hostResources: { archive: async (context) => (await whileBuilt(context), []), remove: async () => {}, artifactKinds: {} },
    runCommand: (input) => {
      runs.push(input.command);
      return runVibe64Command(input);
    } });
  const archived = await service.archiveProject({ slug });
  return { archived, projectRuntimeRoot, service };
}

test("a catalogue project's finished archive is kept in the editor's private state, with its Env values, and replays there", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    const slug = "private-archive";
    const runs = [];
    // While the bundle is built, its private part waits in the private state's building area, beside where the
    // finished bundle is assembled; the finish renames, never copies, what was built.
    let built = null;
    const whileBuilt = async ({ bundlePath }) => {
      const part = path.join(projectContext.systemRoot, "editor-private", "project-archives-building", slug,
        `${path.basename(bundlePath)}.private-state`);
      built = { bundlePath, part, state: await stat(path.join(bundlePath, "runtime-state.tgz")),
        partEntries: await readdir(part), bundleEntries: await readdir(bundlePath) };
    };
    const { archived, projectRuntimeRoot, service } = await archivedInPrivateState(projectContext, slug, { runs, whileBuilt });
    const kept = path.join(projectContext.systemRoot, "editor-private", "project-archives", slug);
    assert.equal(path.dirname(archived.bundlePath), kept);
    assert.deepEqual(built.partEntries, [path.basename(projectRuntimeRoot)]);
    assert.equal(built.bundleEntries.includes("private-state"), false, "nothing private is written where the bundle is built");
    const finished = await stat(path.join(archived.bundlePath, "runtime-state.tgz"));
    assert.deepEqual([finished.dev, finished.ino], [built.state.dev, built.state.ino], "the finished bundle was renamed into place");
    await assert.rejects(access(path.dirname(built.part)), { code: "ENOENT" }, "the building area is left empty");
    assert.equal(archived.manifestPath, path.join(archived.bundlePath, "manifest.json"));
    assert.equal(archived.archivePath, archived.bundlePath);
    await assert.rejects(access(path.join(projectContext.systemRoot, "project-archives", slug)), { code: "ENOENT" },
      "nothing is left where it was built");
    const entries = await readdir(archived.bundlePath);
    for (const name of ["lifecycle.json", "manifest.json", "private-state", "runtime-state.tgz", "source.tgz"]) {
      assert.ok(entries.includes(name), name);
    }
    for (const artifact of archived.artifacts) await access(path.join(archived.bundlePath, artifact.path));
    // The project's private state is kept in its bundle, and goes with the project.
    const key = path.basename(projectRuntimeRoot);
    const values = JSON.parse(await readFile(path.join(archived.bundlePath, "private-state", key, "env", "user-values.json"), "utf8"));
    assert.equal(values.environments.dev.API_KEY.value, "fixture-archived-secret");
    await assert.rejects(access(path.join(projectContext.systemRoot, "editor-private", "projects", key)), { code: "ENOENT" });
    await assert.rejects(access(projectRuntimeRoot), { code: "ENOENT" });
    // A replay reads the kept bundle in the editor alone: no command a host runs can read it there.
    const before = runs.length;
    const replayed = await service.archiveProject({ slug });
    assert.equal(replayed.bundlePath, archived.bundlePath);
    assert.deepEqual(replayed.artifacts, archived.artifacts);
    assert.equal(runs.length, before);
    // ...and still refuses a changed artifact.
    await appendFile(path.join(archived.bundlePath, "runtime-state.tgz"), "changed", "utf8");
    await assert.rejects(service.archiveProject({ slug }), { code: "vibe64_project_archive_artifact_changed" });
  });
});

test("a finished archive left where it was built, or whose finish stopped after any rename, is finished by its replay, whole", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    const { archived, service } = await archivedInPrivateState(projectContext, "built-before");
    const name = path.basename(archived.bundlePath);
    const built = path.join(projectContext.systemRoot, "project-archives", "built-before", name);
    const building = path.join(projectContext.systemRoot, "editor-private", "project-archives-building", "built-before", name);
    const part = `${building}.private-state`;
    const inode = async (bundle) => (await stat(path.join(bundle, "runtime-state.tgz"))).ino;
    const original = await inode(archived.bundlePath);
    const replayed = async () => {
      const result = await service.archiveProject({ slug: "built-before" });
      assert.equal(result.bundlePath, archived.bundlePath);
      assert.deepEqual(result.artifacts, archived.artifacts);
      assert.equal(await inode(archived.bundlePath), original, "renamed, never copied");
      await access(path.join(archived.bundlePath, "private-state"));
      for (const left of [path.dirname(built), path.dirname(building)]) await assert.rejects(access(left), { code: "ENOENT" });
    };

    // Finished by an editor before 1 Dec 2026, which kept it where it was built (no private part).
    await mkdir(path.dirname(built), { recursive: true });
    await rm(path.join(archived.bundlePath, "private-state"), { recursive: true });
    await rename(archived.bundlePath, built);
    const moved = await service.archiveProject({ slug: "built-before" });
    assert.equal(moved.bundlePath, archived.bundlePath);
    assert.equal(await inode(archived.bundlePath), original);
    await assert.rejects(access(path.dirname(built)), { code: "ENOENT" });
    await mkdir(path.join(archived.bundlePath, "private-state", "k"), { recursive: true });

    // Stopped before the finish: built where it was built, its private part waiting in the building area.
    await mkdir(path.dirname(built), { recursive: true });
    await mkdir(path.dirname(part), { recursive: true });
    await rename(path.join(archived.bundlePath, "private-state"), part);
    await rename(archived.bundlePath, built);
    await replayed();

    // Stopped after the first rename: the bundle in the building area, its private part beside it.
    await mkdir(path.dirname(building), { recursive: true });
    await rename(archived.bundlePath, building);
    await rename(path.join(building, "private-state"), part);
    await replayed();

    // Stopped after the second: the private part inside the bundle in the building area.
    await mkdir(path.dirname(building), { recursive: true });
    await rename(archived.bundlePath, building);
    await replayed();

    // A bundle in two places is never merged or replaced: the replay refuses, naming it, and changes nothing.
    await mkdir(path.dirname(built), { recursive: true });
    await mkdir(built);
    await writeFile(path.join(built, "source.tgz"), "another archive");
    await writeFile(path.join(built, "lifecycle.json"), await readFile(path.join(archived.bundlePath, "lifecycle.json")));
    await mkdir(path.dirname(building), { recursive: true });
    await rename(archived.bundlePath, building);
    await assert.rejects(service.archiveProject({ slug: "built-before" }),
      (error) => error.code === "vibe64_project_archive_private_conflict" && error.message.includes(name));
    assert.equal(await readFile(path.join(built, "source.tgz"), "utf8"), "another archive");
    assert.equal(await inode(building), original);
  });
});

test("an archive stopped after its runtime state went still removes the project's private state, and forgets it, on its replay", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    const slug = "private-left";
    await projectContext.createWorkspaceProjectRecord({ slug });
    const { projectRuntimeRoot } = await projectContext.readWorkspaceProjectState({ slug });
    await saveEnvUserValues({ projectRuntimeRoot, environment: "dev", values: { API_KEY: { secret: true, value: "fixture-left-secret" } } });
    const privateRoot = privateProjectRoot(projectRuntimeRoot);
    const forgotten = [];
    let privateRemovals = 0;
    const service = createProjectArchiveService({ projectContext, closeProjectRuntime: async () => ({ ok: true }),
      hostResources: { forget: async ({ slug: forgottenSlug }) => { forgotten.push(forgottenSlug); } },
      removePath: async (targetPath, options) => {
        if (path.resolve(targetPath) === privateRoot && ++privateRemovals === 1) {
          throw Object.assign(new Error("private state busy"), { code: "private_busy" });
        }
        return rm(targetPath, options);
      } });
    await assert.rejects(service.archiveProject({ slug }), { code: "private_busy" });
    await assert.rejects(access(projectRuntimeRoot), { code: "ENOENT" }, "stopped after the project's record went");
    await access(privateRoot);
    const completed = await service.archiveProject({ slug });
    assert.equal(completed.ok, true);
    await access(path.join(completed.bundlePath, "private-state", path.basename(projectRuntimeRoot), "env", "user-values.json"));
    await assert.rejects(access(privateRoot), { code: "ENOENT" }, "a project created later with this name inherits no Env values");
    assert.deepEqual(forgotten, [slug]);
  });
});

test("a light removal stopped after its runtime state went still removes the project's private state on its replay", async () => {
  await withPracticeTest(async ({ inScope, projectContext, projectRuntimeRoot, slug }) => {
    await saveEnvUserValues({ projectRuntimeRoot, environment: "dev", values: { API_KEY: { secret: true, value: "fixture-left-secret" } } });
    const privateRoot = privateProjectRoot(projectRuntimeRoot);
    const forgotten = [];
    let privateRemovals = 0;
    const service = createProjectArchiveService({ projectContext, closeProjectRuntime: async () => ({ ok: true }),
      hostResources: { forget: async ({ slug: forgottenSlug }) => { forgotten.push(forgottenSlug); } },
      removePath: async (targetPath, options) => {
        if (path.resolve(targetPath) === privateRoot && ++privateRemovals === 1) {
          throw Object.assign(new Error("private state busy"), { code: "private_busy" });
        }
        return rm(targetPath, options);
      } });
    await assert.rejects(inScope(() => service.removeProject({ slug })), { code: "private_busy" });
    await access(privateRoot);
    assert.deepEqual(await inScope(() => service.removeProject({ slug })), { ok: true, slug, removed: false });
    await assert.rejects(access(privateRoot), { code: "ENOENT" });
    assert.deepEqual(forgotten, [slug]);
  });
});

test("a private-state copy an earlier run stopped inside is copied again whole, never kept torn", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    const slug = "torn-copy";
    await projectContext.createWorkspaceProjectRecord({ slug });
    const { projectRuntimeRoot } = await projectContext.readWorkspaceProjectState({ slug });
    await saveEnvUserValues({ projectRuntimeRoot, environment: "dev", values: { API_KEY: { secret: true, value: "fixture-whole-secret" } } });
    const key = path.basename(projectRuntimeRoot);
    const source = await readFile(path.join(privateProjectRoot(projectRuntimeRoot), "env", "user-values.json"));
    // What an editor stopped inside the copy left in the bundle's private part.
    const name = `20260619T090000000Z-${slug}`;
    const torn = path.join(projectContext.systemRoot, "editor-private", "project-archives-building", slug, `${name}.private-state`,
      key, "env", "user-values.json");
    await mkdir(path.dirname(torn), { recursive: true });
    await writeFile(torn, source.subarray(0, 10));
    const service = createProjectArchiveService({ projectContext, clock: () => new Date("2026-06-19T09:00:00.000Z"),
      closeProjectRuntime: async () => ({ ok: true }) });
    const archived = await service.archiveProject({ slug });
    assert.equal(path.basename(archived.bundlePath), name);
    assert.deepEqual(await readFile(path.join(archived.bundlePath, "private-state", key, "env", "user-values.json")), source);
  });
});

// Timers the test drives: the archive's watch is called on each tick the test makes, at a clock the test moves.
function drivenTimers() {
  let now = 0;
  const watches = new Set();
  return {
    now: () => now,
    timers: {
      clearInterval: (watch) => watches.delete(watch),
      now: () => now,
      setInterval: (watch) => watches.add(watch) && watch
    },
    async tick(ms = 5_000) {
      now += ms;
      for (const watch of [...watches]) await watch();
    }
  };
}

test("a project bigger than the old two minutes allows is archived", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    await projectContext.createWorkspaceProjectRecord({ slug: "large" });
    const projectRoot = path.join(projectContext.projectsRoot, "large");
    // What tar packs is measured, leaving out what it leaves out (the setup cache).
    await writeFile(path.join(projectRoot, "kept.bin"), Buffer.alloc(2.5 * 1024 * 1024, 1));
    await mkdir(path.join(projectRoot, "setup-cache"), { recursive: true });
    await writeFile(path.join(projectRoot, "setup-cache", "left-out.bin"), Buffer.alloc(3 * 1024 * 1024, 1));
    const measured = await archiveBytes(projectRoot, { exclude: ["setup-cache"] });
    const clock = drivenTimers();
    let createRequest = null;
    const service = createProjectArchiveService({
      closeProjectRuntime: async () => ({ ok: true }),
      projectContext,
      // The pack takes three fake minutes, its archive growing on each tick, then real tar writes it.
      runCommand: async (input) => {
        if (namespaceArchiveRun(input, projectContext.projectsRoot)) {
          createRequest = input;
          const target = input.args[input.args.indexOf("-czf") + 1];
          for (let tick = 0; tick < 36; tick += 1) {
            await appendFile(target, "growing");
            await clock.tick();
          }
        }
        return runVibe64Command(input);
      },
      timers: clock.timers
    });
    const completed = await service.archiveProject({ slug: "large" });
    assert.equal(completed.ok, true);
    assert.equal(clock.now(), 180_000);
    assert.equal(createRequest.timeout, archiveLimitMs(measured));
    assert.ok(createRequest.timeout > 120_000);
    assert.ok(createRequest.signal instanceof AbortSignal, "the pack can be stopped");
    assert.equal(createRequest.signal.aborted, false);
  });
});

test("a stalled pack is stopped and the deletion fails at source-archived", async () => {
  await withArchiveTest(async ({ projectContext }) => {
    await projectContext.createWorkspaceProjectRecord({ slug: "stalled" });
    const clock = drivenTimers();
    let stoppedAt = null;
    const service = createProjectArchiveService({
      closeProjectRuntime: async () => ({ ok: true }),
      projectContext,
      // The pack writes once, then never again: it ends when stopped, or after 400 fake seconds when nothing stops it.
      runCommand: async (input) => {
        if (!namespaceArchiveRun(input, projectContext.projectsRoot)) return runVibe64Command(input);
        await appendFile(input.args[input.args.indexOf("-czf") + 1], "started");
        for (let tick = 0; tick < 80 && !input.signal?.aborted; tick += 1) await clock.tick();
        if (input.signal?.aborted) stoppedAt = clock.now();
        return { ok: false, stderr: input.signal?.aborted ? "tar was stopped" : "tar never stopped" };
      },
      timers: clock.timers
    });
    await assert.rejects(service.archiveProject({ slug: "stalled" }), { code: "vibe64_archive_stalled" });
    assert.ok(stoppedAt >= 300_000 && stoppedAt <= 310_000, `stopped after five minutes without growth: ${stoppedAt}`);
    const { metadata } = await projectContext.readWorkspaceProjectState({ slug: "stalled" });
    assert.ok(metadata.deletion.steps["runtime-closed"]);
    assert.equal(metadata.deletion.steps["source-archived"], undefined);
  });
});
