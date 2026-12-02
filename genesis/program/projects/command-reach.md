# What the project's commands reach

Every command the Projects subsystem runs goes through the command gateway as
the workspace daemon (or a session of it), except GitHub's API in a host's
per-person mode, which runs as the person. On a managed host a daemon's job
that names no view gets `write: allowedRoots`, the folders its request names,
and nothing else of the daemon's state but the package caches, the Git
identity, the host's tools and its session's temporary folder
([Workflow accounting](../execution/workflow-accounting.md)). So each command
names exactly what it needs, never the home, the workspace, the state root, a
whole services folder or a folder that holds every project's (root refuses the
first four; the last would show every project). None of these commands names
an explicit view: once its `allowedRoots` are right, the default is its whole
need.

## Sources

- Main: `packages/vibe64-project/src/server/connectedAdapters/index.js`
- `packages/vibe64-project/src/server/connectedAdapters/gradle.js`
- `packages/vibe64-project/src/server/managedProject.js`
- `packages/vibe64-project/src/server/repositoryBranches.js`
- `packages/vibe64-project/src/server/projectArchiveBundle.js`
- `packages/vibe64-project/src/server/projectArchive.js`
- `packages/vibe64-project/src/server/connectedDevelopment.js`
- `packages/vibe64-project/src/server/localRepositoryRemote.js`
- `packages/vibe64-project/src/server/githubApi.js`
- `packages/vibe64-execution/src/server/repositoryStorage.js`

## Public contract

Each call site (all `job` units, capture mode), what its request names
(`allowedRoots`, before and after release 23), and how Git that runs a
repository's own programs (hooks, `core.fsmonitor`, filters) is kept to what
the repository's owner already reaches:

| Call site | Actor | `allowedRoots`: before → after | Default view | Git's repository programs |
|---|---|---|---|---|
| `connectedAdapters/index.js` `treesCommand`, for every adapter command below | `app` (preparation, Save), daemon (status) | the runner's session trees, or none from status → always the session's source and connected copies | enough; see the toolchain note below | run under the session's own view only |
| `npm.js` 77, 126, 303, 314, 610, 630, 671, 679; `composer.js` 158, 211, 295, 343; `pip.js` 185, 195, 247, 256, 288; `bundler.js` 156, 196, 209, 262, 370; `gomod.js` 119, 245, 284, 301; `cargo.js` 102, 119, 244, 445; `maven.js` 187, 211, 285, 361, 376, 445; `nuget.js` 112, 257, 505, 514; `gradle.js` 276, 290, 461, 500; `derivedFiles.js` 32; `publishedSource.js` 16 (Git three times) | through `treesCommand` | as above; each working folder is in the trees | enough | as above |
| `gradle.js` 142, the default Gradle home | through `treesCommand` | ran beside the source, outside the runner's roots, which the gateway refused → asked in the source | enough | none |
| `connectedDevelopment.js` 178, `git ls-files` | `app` | the session's source (unchanged) | enough | the session's own view only |
| `managedProject.js` 42, materializing (`git init`, `add`, `commit`) | daemon | temporary checkout and the project's whole runtime state → the checkout | enough | a checkout the editor made; no repository programs |
| `managedProject.js` 42, proving the source (`verifyManagedProjectSource`) | daemon | runtime state, canonical storage and repository → storage and repository | enough | read only (`--no-filters`) |
| `managedProject.js` 74 and 100, the canonical repository's scripts | daemon | checkout, runtime state, storage, repository → checkout, storage, repository | enough | Vibe64's own pre-receive hook, which writes in the storage |
| `repositoryBranches.js` 37, a managed project's branches | daemon | the repository for all → the repository for reads, its storage folder for the push | enough; the push's pre-receive hook takes its lock and keeps backups beside the repository | Vibe64's own pre-receive hook |
| `projectArchiveBundle.js` 73, `tar -czf` | daemon | the folder above the project (every project's) and the bundle → the project's folder and the bundle; tar enters the folder above itself (`-C`) | enough | none |
| `projectArchiveBundle.js` 113, `tar -tzf` | daemon | the bundle (unchanged) | enough | none |
| `projectArchive.js` 291, the archive's runner | daemon | adds the project's own folder (its namespace, else its runtime state) to every archive command and a host's resource commands | enough | none |
| `localRepositoryRemote.js` 47, an opened folder's remote | daemon | the opened folder (unchanged) | not needed: a hosted project cannot be an opened folder, so this runs only in a standalone editor, which has no units | the person's own folder and hooks, on their own computer |
| `githubApi.js` 45, `gh api` | a person in per-person mode; daemon in single-account mode | the credential home (unchanged) | not needed: a person's unit has no view, and single-account mode is a standalone editor's | none |

The toolchain note: an adapter's toolchain sees what the session's own
commands see. Caches under `~/.cache` and `~/.npm` stay; homes kept elsewhere
(`~/go`, `~/.cargo`, `~/.m2`, `~/.gradle`, `~/.nuget`, a Ruby gem folder) are
the unit's own and go with it, so the toolchain downloads again, and a gem that
`bundle install` puts in the home is gone for the next command unless the
project keeps its bundle in its tree. Registry credentials in the daemon's home
are not seen, on purpose: these toolchains run the project's and its
dependencies' own code. A host lends sessions such a folder only through
`VIBE64_SESSION_HOME_FOLDERS`.

`tests/server/vibe64ConnectedGomodAdapter.unit.test.js` proves every adapter
command, status's Git included, names exactly the session's trees;
`tests/server/vibe64ConnectedGradleAdapter.unit.test.js` that the default Gradle
home is asked inside them; `tests/server/vibe64ManagedProject.unit.test.js`
that materializing and proving a project name only the checkout and canonical
storage; `tests/server/repositoryStorage.unit.test.js` that a branch's push
names where its hook writes and its reads only the repository; and
`tests/server/projectArchive.unit.test.js` that archiving names only the
project's folders and its bundle.
