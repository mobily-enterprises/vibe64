# Stack

## Stack packages
- `genesis-stack`

## Components
- `nodejs`
- `jskit`
- `vue`
- `shell`

## Environment files

- Dotenv `.env`

## Verification

- Verify `lint`: `npm` `run` `lint`
- Verify `genesis`: `npm` `run` `verify:genesis`
- Verify `server`: `npm` `run` `test:full`
- Verify `client`: `npm` `run` `test:client`
- Verify `browser`: `npm` `run` `test:e2e`
- Verify `build`: `npm` `run` `build`
- Verify `packages`: `npm` `run` `verify:packages`

## Test files

- Files of `server` matching `tests/server/*.test.js`: `npm` `run` `test:full` `--`
- Files of `client` matching `tests/client/*.vitest.js`: `npm` `run` `test:client` `--`
- Files of `browser` matching `tests/e2e/**/*.spec.ts`: `npm` `run` `test:e2e` `--`

## Deployment

- Runtimes: `nodejs` `cpp` `python`
- Ready when: `GET` `/api/health` returns `200`
- Prepare `Install dependencies`: `npm` `ci`
- Build `Build`: `npm` `run` `build`
- Serve `Start`: `npm` `start`

## Outputs

### Target `app`: Run Vibe64

- Default.
- Mode: `interactive`
- Workdir: `.`
- Runtimes: `nodejs` `git`
- Run `Develop with example project`: `npm` `run` `dev:example` `--` `--connected-sources` `.development/connected.json` `--project` `{parameter:project-directory}` `--host` `{host}` `--port` `{port}`

#### Parameter `project-directory`: Project directory

- Default: `.vibe64-local/development/hello-node`
- Description: `Project opened by the development editor; a missing directory is initialized from the bundled example.`
- Required.

#### Presentation

- Kind: `web`
- Preferred port: `3000`
- URL path: `/app`
- Ready when: `GET` `/api/health` returns `200`

### Target `test-app`: Browser test server

- Mode: `interactive`
- Data: `test`
- Workdir: `.`
- Runtimes: `nodejs` `git`
- Run `Serve the production build for browser tests`: `node_modules/.bin/jskit` `browser-test-server` `{host}` `{port}` `{workers}`

#### Presentation

- Kind: `web`
- URL path: `/app`
- Ready when: `GET` `/api/health` returns `200`

## Workspace setup

- Prepare `Install dependencies` with `nodejs` `cpp` `python` when `package.json` exists: `npm` `ci`
- Prepare `Build terminal native dependency` with `nodejs` `cpp` `python` when `package.json` exists: `npm` `rebuild` `node-pty`

## Connected development

- Default package type: `npm`
- Sources file: `.development/connected.json`
- Verify `Compose and verify connected Node packages` with `nodejs` `git`: `node` `tooling/development/compose.mjs` `verify` `.development/connected.json`

## Resource estimates

- Nothing.

## UI discovery

### Discovery `vue-pages`: Application pages

- Adapter: `jskit`
- Surface: `app`
- Mode: `filesystem`
- Page root: `src/pages`
- Registration: `vite.config.mjs`
- Component root: `src/components`
- Component root: `packages`

## Package discovery

### Discovery `npm`: Direct dependencies
- Adapter: `npm`
- Manifest: `package.json`
- Package root: `node_modules`

## City exclusions

- Ignore `examples/connected-development/**`

## Architecture inspection

### Inspector `vue`: Vibe64 routes, UI calls and function calls
- Runtime: `nodejs`
- Directory: `.`
- Command: `node` `node_modules/@jskit-ai/shell-web/src/architecture/cli.js` `--alias` `@=src` `--api-prefix-alias` `/api/vibe64=/api/app/:slug/vibe64` `--calls`
- Required files: `node_modules/@jskit-ai/shell-web/src/architecture/cli.js`
- Timeout seconds: `90`
- Max output bytes: `67108864`
- Entry files: `bin/run.js` `server.js`
- Preview locator: `node_modules/@jskit-ai/architecture-inspector/src/previewLocator.js`

## Architecture layout

### Group `startup`: Application startup
- Kind: `layer`
- Purpose: `Starts the editor and wires its services together.`
- Subsystem: `bin`
- Subsystem: `.`
- Subsystem: `server`
- Subsystem: `config`
- Subsystem: `packages/main`

### Group `presentation`: Editor presentation
- Kind: `layer`
- Purpose: `Turns application capabilities into pages, components and interactions.`
- Subsystem: `src`
- Subsystem: `src/pages`
- Subsystem: `src/components`
- Subsystem: `src/composables`
- Subsystem: `src/views`

### Group `features`: Editor capabilities
- Kind: `layer`
- Purpose: `The tools people use to understand, edit, run and learn software.`
- Subsystem: `packages/vibe64-colleague`
- Subsystem: `packages/vibe64-training`
- Subsystem: `packages/vibe64-source-editor`
- Subsystem: `packages/vibe64-system-graph`
- Subsystem: `packages/vibe64-usage-recording`
- Subsystem: `packages/vibe64-database-tools`
- Subsystem: `packages/vibe64-voice`
- Subsystem: `packages/vibe64-publishing`
- Subsystem: `packages/vibe64-pages`
- Subsystem: `packages/vibe64-browser-loan`
- Subsystem: `packages/vibe64-ai-tasks`
- Subsystem: `packages/vibe64-packaging`

### Group `workspace`: Workspace services
- Kind: `layer`
- Purpose: `Owns the projects, identities and sessions that tools operate on.`
- Subsystem: `packages/vibe64-project`
- Subsystem: `packages/vibe64-sessions`
- Subsystem: `packages/vibe64-accounts`
- Subsystem: `packages/vibe64-terminals`
- Subsystem: `packages/current-app`
- Subsystem: `packages/studio-health`

### Group `runtime`: Application runtime
- Kind: `layer`
- Purpose: `Keeps application sessions and executions alive and recoverable.`
- Subsystem: `packages/vibe64-runtime`
- Subsystem: `src/lib`

### Group `support`: Development & resources
- Kind: `support`
- Purpose: `Supports development and distribution; these are not a runtime layer.`
- Subsystem: `tooling`
- Subsystem: `docs`
- Subsystem: `examples`
- Subsystem: `src/assets`
- Subsystem: `.claude`
- Subsystem: `.github`
- Subsystem: `.opencode`

### Group `libraries`: Shared libraries
- Kind: `libraries`
- Purpose: `Reusable facilities independent of the editor features that consume them.`
- Subsystem: `packages/vibe64-core`
- Subsystem: `packages/vibe64-execution`
- Subsystem: `packages/vibe64-genesis`
- Subsystem: `packages/vibe64-deploy`
- Subsystem: `packages/vibe64-atomic-file`
- Subsystem: `packages/studio-terminal-core`
