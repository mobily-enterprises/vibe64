import assert from "node:assert/strict";
import test from "node:test";
import { vibe64Driver } from "../../packages/vibe64-genesis/src/server/promptContext.js";

// What the AI is told about its session's temporary folder (TMPDIR) is a host fact: Vibe64 removes what goes unused
// there for a day and empties it on archive, so nothing a later turn or a long run reads again belongs there (a
// workspace's Master pass, release 60: its briefs, findings and locks lived in /tmp/mp). /tmp is that same folder in a session's
// own units, and the computer's shared one elsewhere.
test("the session's temporary folder guidance says what Vibe64 removes there, what never goes there, and what /tmp is", () => {
  const guidance = vibe64Driver({ conversationKind: "main", scope: "session", session: { managedDatabaseRefresh: true, managedEnvironment: true, managedGit: true, managedPreview: true } });
  assert.match(guidance, /TMPDIR is this session's own temporary folder/u);
  assert.match(guidance, /Vibe64 removes what has gone unused there for a day and empties it when the session is archived/u);
  assert.match(guidance, /keep nothing there that must last or that a later turn or a long run reads again/u);
  assert.match(guidance, /Where Vibe64 runs the session's commands in units of their own, \/tmp in them is this same folder; elsewhere \/tmp is the computer's, shared with everything on it, and the same holds there/u);
});
