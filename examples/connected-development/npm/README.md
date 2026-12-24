# npm connected development

Proves Vibe64's own `npm` treatment: a Node application uses a connected
checkout of a dependency instead of the published package, without changing
any tracked file.

## Layout

- `library/` — `@example/library` 1.0.0; its `files` publish only `index.js`.
- `app/` — depends on `@example/library` 1.0.0, with a lockfile recording it,
  and `index.js` printing the library's marker. `genesis/stack.md` declares
  only `- Default package type: `npm``: Vibe64 itself puts the connection in
  effect; the project writes no Prepare or Verify command.
- `prove.sh` — the reproducible acceptance run. It calls
  `../vibe64-adapter.mjs apply` and `proof`, the adapter steps workspace
  preparation runs.

## Vibe64's npm treatment

`packages/vibe64-project/src/server/connectedAdapters/npm.js`. Every installed
copy of a connected package, in the session source and in each connected copy,
nested copies included, becomes exactly the files `npm pack` would publish
from the connected checkout, in place. The package keeps resolving its own
dependencies from the tree it is installed in (one Vue, one knex), which a
link into the checkout would not.

**Apply** (after the last Prepare step, and after an earlier one that undid it):

1. Finds the installed copies of the connection's packages in the session's
   trees.
2. Installs a dependency the connected package needs and the tree lacks with
   `npm install --no-save`, so `package.json` and the lockfile stay as they
   are.
3. Refuses a tree that tracks its `node_modules`, and keeps the installed
   copies out of Git with its own exclude block where the tree does not
   ignore them.
4. Lists each package's files with `npm pack --dry-run --json` and swaps each
   copy to them. The published copy is kept aside in
   `node_modules/.vibe64-connected/`, recorded in its `npm-swaps.json`, for a
   disconnection to put back. Repeating apply changes nothing.

**Proof** (after preparation, and from files alone in session status): each
installed copy is a copy, not a link, holds exactly the files last swapped
from the connected checkout and no other, the checkout has not changed since,
and each dependency the package needs resolves from where it is installed.

While the session runs, a file saved in the checkout is copied into each of
its copies; a change to what npm publishes (a file added or removed,
`package.json`) applies again.

**Save** (`locked` and `bump`): `locked` reads the checkout's version beside
the lockfile's, which is what Staging and Production install. `bump` asks the
registry (`npm view`) whether the checkout's version is published; only then
it moves `package.json` and the lockfile to it
(`npm install --package-lock-only`). An unpublished version changes nothing.

**Restore**: a connection that is gone gets the published copy back wherever
it was swapped. An ordinary `npm ci` also restores the published dependency.

## Limitations

- Only the `dependency` relationship is handled. A `composition` (the
  connected repository is part of the application rather than a library) needs
  a project-specific treatment; Public Vibe64's own `tooling/development/compose.mjs`
  is one example of such a composition.
- A copy is not the checkout: an edit reaches the application through the
  session's watcher, not by itself.

## Evidence

`./prove.sh` copies both packages to a temporary directory, commits the app,
installs the published 1.0.0 as npm installs it from a registry (a copy, from
`npm pack`), edits the library and adds a file it does not publish, runs apply
twice and proof, and runs the app. It checks that the installed package is a
copy, not a link, that the unpublished file was not copied and that
`git status` is clean, then overwrites the installed copy and checks that the
proof refuses it.

It needs `node`, `npm`, `tar` and `git`. A run on a test machine
(23 Dec 2026, Node v26.15.1, temp path shortened to `$WORK`), which took 3 s:

```
[Connected] Library: @example/library 1.0.0 in effect in 1 installed copy.
[Connected] Library: @example/library 1.0.0 in effect in 1 installed copy.
[Connected] Library is in effect.
[Connected] Library: this session runs the connected @example/library; Staging and Production use the published 1.0.0, and the connected copy has unreleased changes at the same version: publish a new version, which Save then moves this project to.
app prints: library 1.0.0 + local change
proof refused: connected proof: Connected Library is not in effect: $WORK/app/node_modules/@example/library/index.js no longer holds the connected source.
PASS npm
```
