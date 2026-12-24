import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  __testables,
  SESSION_SOURCE_PATH_AUTHORITY_MANAGED,
  explicitPathIsManagedSessionSource,
  sessionHasSource,
  sessionPathFromUnit,
  sessionSourcePath,
  sessionTempPath
} from "@local/vibe64-core/server/sessionSourcePath";

const { explicitSessionSourcePath } = __testables;

test("session source path rejects explicit source metadata under private session state", () => {
  const sessionRoot = "/workspace/vibe64-local-editor/state/projects/app-test/sessions/active/session-1";
  const sourcePath = path.join(sessionRoot, "source");
  const session = {
    completedSteps: ["session_created", "source_created"],
    metadata: {
      source_path: sourcePath
    },
    sessionRoot
  };

  assert.equal(explicitSessionSourcePath(session), "");
  assert.equal(sessionSourcePath(session), "");
  assert.equal(sessionHasSource(session), false);
});

test("session source path does not synthesize private-state source paths from creation flags", () => {
  const sessionRoot = "/workspace/vibe64-local-editor/state/projects/app-test/sessions/active/session-1";
  const session = {
    completedSteps: ["session_created", "source_created"],
    metadata: {
      source_path: "/old-workspace/vibe64-local-editor/state/projects/app-test/sessions/active/session-1/source"
    },
    sessionRoot
  };

  assert.equal(explicitSessionSourcePath(session), "");
  assert.equal(sessionSourcePath(session), "");
  assert.equal(sessionHasSource(session), false);
});

test("session source path rejects a standalone authority folder presented as session source", () => {
  const sourceRoot = "/workspace/app";
  const sessionRoot = "/home/user/.local/share/vibe64-local-editor/state/projects/app-test/sessions/active/session-1";
  const session = {
    metadata: {
      repository_mode: "local_source",
      source_path: sourceRoot
    },
    projectContextRoot: sourceRoot,
    sessionRoot,
  };

  assert.equal(explicitSessionSourcePath(session), "");
  assert.equal(sessionSourcePath(session), "");
  assert.equal(sessionHasSource(session), false);
});

test("session source path rejects a catalogue namespace presented as direct source", () => {
  const hostedNamespace = "/srv/vibe64/kim/projects/app";
  const session = {
    metadata: {
      repository_mode: "github",
      source_path: hostedNamespace
    },
    projectContextRoot: hostedNamespace,
    sessionId: "session-1",
    sessionRoot: "/home/kim/.local/state/vibe64/projects/app/sessions/active/session-1"
  };

  assert.equal(explicitSessionSourcePath(session), "");
});

test("session source path rejects a standalone root when the session state is inside it", () => {
  const projectContextRoot = "/srv/vibe64/kim/projects/app";
  const session = {
    completedSteps: ["session_created", "source_created"],
    metadata: {
      repository_mode: "local_source",
      source_path: projectContextRoot
    },
    projectContextRoot,
    sessionRoot: path.join(projectContextRoot, "sessions", "active", "session-1")
  };

  assert.equal(explicitSessionSourcePath(session), "");
  assert.equal(sessionSourcePath(session), "");
});

test("session source path rejects a standalone root inside private session state", () => {
  const sessionRoot = "/home/user/.local/state/vibe64/projects/app-test/sessions/active/session-1";
  const projectContextRoot = path.join(sessionRoot, "source");
  const session = {
    completedSteps: ["session_created", "source_created"],
    metadata: {
      repository_mode: "local_source",
      source_path: projectContextRoot
    },
    projectContextRoot,
    sessionRoot,
  };

  assert.equal(explicitSessionSourcePath(session), "");
  assert.equal(sessionSourcePath(session), "");
});

test("session source path accepts marked managed session source metadata outside private state", () => {
  const sessionRoot = "/home/user/.local/state/vibe64/projects/app-test/sessions/active/session-1";
  const sourcePath = "/srv/vibe64/user/projects/app-test/sessions/active/session-1/source";
  const session = {
    completedSteps: ["session_created", "source_created"],
    sessionId: "session-1",
    metadata: {
      source_path: sourcePath,
      source_kind: "session_clone",
      source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
    },
    projectContextRoot: "/home/user/code/app",
    sessionRoot,
  };

  assert.equal(explicitPathIsManagedSessionSource(session, sourcePath), true);
  assert.equal(explicitSessionSourcePath(session), sourcePath);
  assert.equal(sessionSourcePath(session), sourcePath);
  assert.equal(sessionHasSource(session), true);
});

test("marked managed source metadata cannot point a session at another session's source or a non-clone", () => {
  const ownSource = "/srv/vibe64/user/projects/app-test/sessions/active/session-1/source";
  const marked = (metadata) => ({
    completedSteps: ["session_created", "source_created"],
    sessionId: "session-1",
    metadata: {
      source_path: ownSource,
      source_kind: "session_clone",
      source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED,
      ...metadata
    },
    projectContextRoot: "/home/user/code/app",
    sessionRoot: "/home/user/.local/state/vibe64/projects/app-test/sessions/active/session-1"
  });
  const otherSessions = marked({ source_path: "/srv/vibe64/user/projects/app-test/sessions/active/session-2/source" });
  assert.equal(explicitPathIsManagedSessionSource(otherSessions, otherSessions.metadata.source_path), false);
  assert.equal(sessionSourcePath(otherSessions), "");
  assert.equal(sessionHasSource(otherSessions), false);

  const notAClone = marked({ source_kind: "local_source" });
  assert.equal(explicitPathIsManagedSessionSource(notAClone, ownSource), false);
  assert.equal(sessionSourcePath(notAClone), "");
  assert.equal(sessionHasSource(notAClone), false);
});

test("session source path rejects unmarked managed-looking source metadata outside private state", () => {
  const sessionRoot = "/home/user/.local/state/vibe64/projects/app-test/sessions/active/session-1";
  const sourcePath = "/srv/vibe64/user/projects/app-test/sessions/active/session-1/source";
  const session = {
    completedSteps: ["session_created", "source_created"],
    sessionId: "session-1",
    metadata: {
      source_path: sourcePath
    },
    projectContextRoot: "/home/user/code/app",
    sessionRoot,
  };

  assert.equal(explicitPathIsManagedSessionSource(session, sourcePath), false);
  assert.equal(explicitSessionSourcePath(session), "");
  assert.equal(sessionSourcePath(session), "");
});

test("session source path requires source metadata after source creation", () => {
  const sessionRoot = "/workspace/vibe64-local-editor/state/projects/app-test/sessions/active/session-1";
  const session = {
    completedSteps: ["session_created", "source_created"],
    metadata: {},
    sessionRoot
  };

  assert.equal(sessionSourcePath(session), "");
  assert.equal(sessionHasSource(session), false);
});

test("session source path rejects private-state explicit metadata before creation state exists", () => {
  const metadataPath = "/workspace/vibe64-local-editor/state/projects/app-test/sessions/active/session-1/source";
  const session = {
    metadata: {
      source_path: metadataPath
    },
    sessionRoot: "/workspace/vibe64-local-editor/state/projects/app-test/sessions/active/session-1"
  };

  assert.equal(explicitSessionSourcePath(session), "");
  assert.equal(sessionSourcePath(session), "");
  assert.equal(sessionHasSource(session), false);
});

test("session source path rejects unqualified explicit metadata when no session root is available", () => {
  const metadataPath = "/workspace/vibe64-local-editor/state/projects/app-test/sessions/active/session-1/source";
  const session = {
    metadata: {
      source_path: metadataPath
    }
  };

  assert.equal(explicitSessionSourcePath(session), "");
  assert.equal(sessionSourcePath(session), "");
  assert.equal(sessionHasSource(session), false);
});

test("session source path treats removed source metadata as authoritative", () => {
  const sessionRoot = "/workspace/vibe64-local-editor/state/projects/app-test/sessions/active/session-1";
  const session = {
    completedSteps: ["session_created", "source_created"],
    metadata: {
      source_path: path.join(sessionRoot, "source"),
      source_removed: "yes"
    },
    sessionRoot,
    sourceReady: true
  };

  assert.equal(explicitSessionSourcePath(session), "");
  assert.equal(sessionSourcePath(session), "");
  assert.equal(sessionHasSource(session), false);
});

test("a session's path under /tmp is its temporary folder's, and no other path changes", () => {
  const sourcePath = "/workspace/projects/app/sessions/active/session-1/source";
  const tempPath = sessionTempPath(sourcePath);

  assert.equal(sessionPathFromUnit("/tmp", sourcePath), tempPath);
  assert.equal(sessionPathFromUnit("/tmp/", sourcePath), `${tempPath}/`);
  assert.equal(sessionPathFromUnit("/tmp/a/b", sourcePath), `${tempPath}/a/b`);
  // Each part after /tmp resolves from the folder as it does in the session's unit.
  assert.equal(sessionPathFromUnit("/tmp/link/../x", sourcePath), `${tempPath}/link/../x`);
  for (const other of ["/tmpx", "/tmpx/a", "/var/tmp/a", "tmp/a", "/tmp/..", "/tmp/../etc", sourcePath, ""]) {
    assert.equal(sessionPathFromUnit(other, sourcePath), other);
  }
  // Without the session's source there is no folder to read it as.
  assert.equal(sessionPathFromUnit("/tmp/a", ""), "/tmp/a");
});
