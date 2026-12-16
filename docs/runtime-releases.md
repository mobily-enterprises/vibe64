# Building and publishing Vibe64

For ordinary local development, use `npm run dev`. To run the built frontend
from the source checkout:

```sh
npm run build
npm start -- --project /absolute/path/to/test-project
```

To build a compact npm release and test a fresh installation:

```sh
npm run pack:release
```

The tested artifact is `.vibe64-release/build-<id>/vibe64-<version>.tgz`. It contains the
built frontend, bundled server and helpers, and required runtime assets. Native
modules and explicitly external packages are installed as ordinary npm runtime
dependencies. npm no longer receives the complete frontend/development graph.

To test that artifact manually without publishing:

```sh
npx --yes --package /absolute/path/to/vibe64-<version>.tgz vibe64 --project /absolute/path/to/test-project --open
```

To publish, use `npm run npm-publish` (`tooling/release/npm-publish.mjs`,
which runs the shared JSKIT release tool) with `NPM_TOKEN` in the environment,
from a clean checkout whose HEAD matches `origin/main`, in this folder,
wherever the repository holding it keeps it. It commits and pushes nothing.
It first runs `jskit-release prepare`, which builds and tests the runtime
artifact through `pack:release` (declared as the package's
`jskitRelease.pack` command) and compares its contents with the current npm
version. When they differ, it bumps the patch version in the working tree and
stops: commit that bump as an ordinary change, and once that commit is on
`main`, run `npm run npm-publish` again. When HEAD already holds the release,
`jskit-release publish` rebuilds and retests the artifact and publishes that
exact tarball; when the contents match npm's, nothing is published.
`npm run npm-publish -- --dry-run` builds and compares without writing or
publishing. A release workflow that consumes this package
runs this command on the JSKIT and Genesis versions that the lockstep pin run
after their release pinned. That pin
(`jskit-release pin`) runs the package's `jskitRelease.afterPin` after its
install: the newly pinned genesis-compiler's `genesis skills sync`, so a
Genesis bump brings Vibe64's own Genesis agent skill copies (`.agents/skills`)
in the same pin commit, and `genesis:check` never finds them outdated against
the Genesis just pinned. Direct `npm publish` and `npm pack` from the source
checkout are guarded because the source manifest includes development-only
dependencies. Release preparation never prunes the source checkout's installed
dependencies.

Publish any new external dependency versions first. In particular, changes to
Genesis must be published before the corresponding Vibe64 release can pass a
normal fresh npm installation.
