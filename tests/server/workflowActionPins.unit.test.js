// The actions a workflow runs are pinned by full commit id (security pass, 24 Dec 2026). A tag can be moved by
// whoever controls the action's repository, and a moved tag runs their code in the job: in Deploy Docs, with a token
// that writes the project's Pages site and an OIDC token; in Vibe64 Verify, with the run's token. Every workflow in
// .github/workflows/ is held to it, GitHub's own actions/ included. The tag stays readable in a trailing comment.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const WORKFLOWS = new URL("../../.github/workflows/", import.meta.url);

/** Every `uses:` of a workflow: the action, the ref it runs and the comment after it. */
const actionsOf = (text) =>
  [...text.matchAll(/^\s*(?:- )?uses: ([^@\s]+)@(\S+)(.*)$/gmu)].map(([, action, ref, rest]) => ({ action, ref, rest }));

/** Refuses each action whose ref is not a full commit id with its tag in a trailing comment. */
function assertPinned(actions, file) {
  assert.ok(actions.length > 0, `${file} runs actions`);
  for (const { action, ref, rest } of actions) {
    assert.match(ref, /^[0-9a-f]{40}$/u, `${file}: ${action}@${ref} is pinned by full commit id`);
    assert.match(rest, /^ # v\d+(?:\.\d+)*$/u, `${file}: ${action} names its tag in a trailing comment`);
  }
}

test("every workflow runs every action by full commit id", async () => {
  const files = (await readdir(WORKFLOWS)).filter((name) => /\.ya?ml$/u.test(name)).sort();
  for (const expected of ["deploy-docs.yml", "jskit-verify.yml"]) {
    assert.ok(files.includes(expected), `${expected} is checked`);
  }
  for (const name of files) {
    const text = await readFile(new URL(name, WORKFLOWS), "utf8");
    // A `uses:` written another way (quoted, or as a flow mapping) would slip past actionsOf: none may exist.
    const usesLines = text.split("\n").filter((line) => /^\s*(?:- )?uses:/u.test(line));
    assert.equal(actionsOf(text).length, usesLines.length, `${name}: every uses: line is read`);
    assertPinned(actionsOf(text), `.github/workflows/${name}`);
  }
});

test("a tag-pinned action is refused", () => {
  assert.throws(() => assertPinned(actionsOf("      - uses: actions/checkout@v7\n"), "example"), /full commit id/u);
  assert.throws(() => assertPinned(actionsOf(`      - uses: actions/checkout@${"a".repeat(40)}\n`), "example"),
    /trailing comment/u);
});
