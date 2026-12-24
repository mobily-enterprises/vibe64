import assert from "node:assert/strict";
import test from "node:test";

import {
  moveOpenSessionsToGithub,
  sourceExclusiveOnSessionAuthority
} from "../../packages/vibe64-terminals/src/server/sessionAuthorityMove.js";
import { sessionRequiresGithubActor } from "../../packages/vibe64-terminals/src/server/sessionGitCommandActor.js";

function managedProject() {
  return {
    canonicalRepositoryPath: "/projects/shop/canonical-repository/repository.git",
    repository: { defaultBranch: "main", mode: "managed_git" },
    repositoryMode: "managed_git",
    slug: "shop"
  };
}

function githubProject() {
  const github = { cloneUrl: "https://github.com/example/shop.git", fullName: "example/shop" };
  return {
    githubRepository: github,
    repository: { defaultBranch: "main", github, mode: "github" },
    repositoryMode: "github",
    slug: "shop"
  };
}

/** A project whose source lock is held by a move to GitHub until `move` is called. */
function movingProjectService() {
  let current = managedProject();
  let lockTail = Promise.resolve();
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const service = {
    async readCurrentProject() {
      return current;
    },
    async runProjectSourceExclusive(operation) {
      const previous = lockTail;
      let done;
      lockTail = new Promise((resolve) => {
        done = resolve;
      });
      await previous;
      try {
        return await operation();
      } finally {
        done();
      }
    }
  };
  const movingLock = service.runProjectSourceExclusive(() => held);
  return {
    move() {
      current = githubProject();
      release();
      return movingLock;
    },
    service
  };
}

test("Save or Update that read the project before a move to GitHub held the lock is refused under it, running no Git", async () => {
  const { move, service } = movingProjectService();
  const session = { metadata: {}, sessionId: "first" };
  let ran = false;
  const waiting = sourceExclusiveOnSessionAuthority(service, managedProject(), session)(async () => {
    ran = true;
  });
  await move();
  await assert.rejects(waiting, {
    code: "vibe64_session_repository_moved",
    message: "This project's repository changed while this work waited for it. Nothing was changed; run it again to use the new repository."
  });
  assert.equal(ran, false);

  // Read after the move, the same work runs.
  assert.equal(await sourceExclusiveOnSessionAuthority(service, githubProject(), session)(async () => "ran"), "ran");
});

test("a session the runtime can't read stops the move before any session changes", async () => {
  const writes = [];
  const runtime = {
    async listSessionSummaries(options) {
      assert.deepEqual(options, { includeUnavailable: true, statusGroup: "open" });
      return [
        { metadata: { repository_mode: "managed_git" }, sessionId: "first", sourcePath: "" },
        { sessionId: "broken", sessionName: "Broken chat", unavailable: { code: "unsupported" } }
      ];
    },
    store: {
      async mutateSession(_id, operation) {
        return operation();
      },
      async writeMetadataValue(...args) {
        writes.push(args);
      }
    }
  };
  await assert.rejects(moveOpenSessionsToGithub({ github: githubProject().githubRepository, runtime }), {
    code: "vibe64_session_authority_move_session_unreadable",
    message: "Vibe64 can't read session Broken chat, so it can't move it with the project. Nothing was changed."
  });
  assert.deepEqual(writes, []);
});

test("only sessions that save to Vibe64 Git move, and restore puts their records back as they were", async () => {
  const records = {
    first: { repository_mode: "managed_git", repository_update_check: "{\"checkedAt\":\"then\"}", source_remote_url: "/canonical" },
    github: { repository_mode: "github", source_remote_url: "https://github.com/example/other.git" }
  };
  const before = structuredClone(records);
  const runtime = {
    async listSessionSummaries() {
      return Object.entries(records).map(([sessionId, metadata]) => ({ metadata: { ...metadata }, sessionId, sourcePath: "" }));
    },
    store: {
      async deleteMetadataValue(id, name) {
        delete records[id][name];
      },
      async mutateSession(_id, operation) {
        return operation();
      },
      async readMetadataValue(id, name) {
        return records[id][name] || "";
      },
      async writeMetadataValue(id, name, value) {
        records[id][name] = value;
      }
    }
  };
  const moved = await moveOpenSessionsToGithub({
    github: githubProject().githubRepository,
    managedRepositoryPath: "/canonical",
    runtime
  });
  assert.deepEqual(moved.sessions, ["first"]);
  assert.deepEqual(records.first, { repository_mode: "github", source_remote_url: "https://github.com/example/shop.git" });
  // Its Git now needs the GitHub sign-in of the person who works in it, as a GitHub project's session does.
  assert.equal(sessionRequiresGithubActor({ metadata: before.first }), false);
  assert.equal(sessionRequiresGithubActor({ metadata: records.first }), true);
  assert.deepEqual(records.github, before.github);
  await moved.restore();
  assert.deepEqual(records, before);
});

// Each metadata value is its own file write: a move that fails after a session's first write leaves that session
// half-moved (its record says GitHub, its origin and the project still Vibe64 Git) unless the move puts it back too.
test("a session whose record fails partway through its move is put back with the sessions moved before it", async () => {
  const records = {
    first: { repository_mode: "managed_git", repository_update_check: "{\"checkedAt\":\"then\"}", source_remote_url: "/canonical" },
    second: { repository_mode: "managed_git", source_remote_url: "/canonical" }
  };
  const before = structuredClone(records);
  const refused = Object.assign(new Error("The disk refused the write."), { code: "EIO" });
  const runtime = {
    async listSessionSummaries() {
      return Object.entries(records).map(([sessionId, metadata]) => ({ metadata: { ...metadata }, sessionId, sourcePath: "" }));
    },
    store: {
      async deleteMetadataValue(id, name) {
        delete records[id][name];
      },
      async mutateSession(_id, operation) {
        return operation();
      },
      async readMetadataValue(id, name) {
        return records[id][name] || "";
      },
      async writeMetadataValue(id, name, value) {
        if (id === "second" && name === "source_remote_url" && value !== "/canonical") throw refused;
        records[id][name] = value;
      }
    }
  };
  const failure = await moveOpenSessionsToGithub({
    github: githubProject().githubRepository,
    managedRepositoryPath: "/canonical",
    runtime
  }).then(() => assert.fail("the move went on past a failed write"), (error) => error);
  assert.equal(failure, refused);
  assert.equal(failure.restoreError, undefined);
  assert.deepEqual(records, before);
  assert.equal(sessionRequiresGithubActor({ metadata: records.second }), false);
});
