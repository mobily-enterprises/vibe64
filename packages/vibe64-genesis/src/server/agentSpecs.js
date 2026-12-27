// Agent-readable specs of every Vibe64-owned Stack section, printed by
// `vibe64 spec <name>`. Entry forms and limits come from the parsers' own tables,
// and every example below parses with its real parser.
import { ARCHITECTURE_OBSERVATIONS_SCHEMA } from "genesis-compiler";

import {
  DEPLOYMENT_ENTRY_FORMS,
  DEPLOYMENT_HEADING_FORMS,
  DEPLOYMENT_RESOURCE_ENTRY_FORMS,
  DEPLOYMENT_SERVICE_ENTRY_FORMS,
  DEPLOYMENT_STEP_ROLES,
  VIBE64_APPLICATION_DEPLOYMENT_CONTRACT,
  VIBE64_APPLICATION_DEPLOYMENT_SECTION
} from "./applicationDeployment.js";
import { HOST_OWNED_SETTING_PREFIX, SERVICE_HOST_SETTINGS } from "./deploymentServices.js";
import {
  BROWSER_SUITES_ENTRY_FORMS,
  BROWSER_SUITES_HEADING_FORM,
  VIBE64_BROWSER_SUITES_CONTRACT,
  VIBE64_BROWSER_SUITES_SECTION
} from "./browserSuites.js";
import {
  PACKAGING_ENTRY_FORMS,
  PACKAGING_HEADING_FORM,
  VIBE64_PACKAGING_CONTRACT,
  VIBE64_PACKAGING_PACKERS,
  VIBE64_PACKAGING_SECTION
} from "./packaging.js";
import {
  ARCHITECTURE_INSPECTOR_FIELDS,
  ARCHITECTURE_PREVIEW_LOCATOR_MAX_BYTES,
  VIBE64_ARCHITECTURE_INSPECTION_CONTRACT,
  VIBE64_ARCHITECTURE_INSPECTION_SECTION
} from "./architectureInspection.js";
import {
  ARCHITECTURE_LAYOUT_KINDS,
  VIBE64_ARCHITECTURE_LAYOUT_CONTRACT,
  VIBE64_ARCHITECTURE_LAYOUT_SECTION
} from "./architectureLayout.js";
import {
  CONNECTED_DEVELOPMENT_ENTRY_FORMS,
  VIBE64_CONNECTED_DEVELOPMENT_CONTRACT,
  VIBE64_CONNECTED_DEVELOPMENT_SECTION
} from "./connectedDevelopment.js";
import {
  INTEGRATION_SETUP_ENTRY_FORM,
  VIBE64_INTEGRATION_SETUP_CONTRACT,
  VIBE64_INTEGRATION_SETUP_SECTION
} from "./integrationSetup.js";
import {
  OUTPUTS_ENTRY_FORMS,
  OUTPUTS_HEADING_FORMS,
  VIBE64_OUTPUT_MAX_PARAMETERS,
  VIBE64_OUTPUTS_CONTRACT,
  VIBE64_OUTPUTS_SECTION,
  VIBE64_PREVIEW_IDENTITY_COMMAND_PROTOCOL,
  VIBE64_PREVIEW_IDENTITY_RESERVED_ENVIRONMENT_NAMES
} from "./outputs.js";
import {
  PROJECT_SERVICE_ENTRY_FORM,
  VIBE64_PROJECT_SERVICES_CONTRACT,
  VIBE64_PROJECT_SERVICES_SECTION
} from "./projectServices.js";
import {
  VIBE64_RESOURCE_ESTIMATE_FIELDS,
  VIBE64_RESOURCE_ESTIMATE_MAX_MIB,
  VIBE64_RESOURCE_ESTIMATES_CONTRACT,
  VIBE64_RESOURCE_ESTIMATES_SECTION
} from "./resourceEstimates.js";
import {
  STAGING_DATA_ENTRY_FORMS,
  STAGING_DATA_HEADING_FORMS,
  STAGING_DATA_LIMITS,
  STAGING_DATA_MODES,
  VIBE64_STAGING_DATA_CONTRACT,
  VIBE64_STAGING_DATA_SECTION
} from "./stagingData.js";
import { LINTER_NAMES, RUNNER_NAMES } from "./testFileRunners.js";
import { TEST_FILES_ENTRY_FORMS, VIBE64_TEST_FILES_CONTRACT, VIBE64_TEST_FILES_SECTION } from "./testFiles.js";
import {
  VIBE64_WORKSPACE_SETUP_CONTRACT,
  VIBE64_WORKSPACE_SETUP_SECTION,
  WORKSPACE_SETUP_ENTRY_FORM
} from "./workspaceSetup.js";
import {
  CONNECTED_CUSTOM_RUNNER_CONTRACT,
  CONNECTED_PACKAGE_TYPES,
  CONNECTED_SOURCES_CONTRACT,
  CONNECTIONS_LOCK_FILE,
  CONNECTIONS_LOCK_SCHEMA
} from "../shared/connectedPackageTypes.js";

const COMMAND_RULES = [
  "Command values: the executable and every argument are separate backticked values separated by single spaces (at most 64 values of at most 4096 characters, no line breaks). The executable is a name on PATH or a project-relative path, never absolute and never containing `..`.",
  "Runtimes are lowercase technology ids selected in the project's Stack, such as `nodejs` or `php`. Paths are canonical project-relative paths; `.` is the project root.",
  "A section containing only `- Nothing.` explicitly declares nothing. Blank lines are ignored."
].join("\n");

const list = (forms) => forms.map((form) => `    ${form}`).join("\n");

// An example, or several, each printed in a fenced block of its own.
function sectionSpec({ name, title, section, contract = "", summary, body, example }) {
  const examples = [example].flat();
  return {
    name,
    title,
    section,
    example,
    text: () => [
      `# ${title}`,
      "",
      `Section: \`## ${section}\` in \`genesis/stack.md\`${contract ? `, contract \`${contract}\`` : ""}. Vibe64 owns its grammar and meaning; Genesis transports the exact section text.`,
      "",
      summary,
      "",
      body.trim(),
      "",
      COMMAND_RULES,
      "",
      examples.length > 1 ? "## Examples" : "## Example",
      ...examples.flatMap((text) => ["", "```markdown", `## ${section}`, "", text.trim(), "```"]),
      ""
    ].join("\n")
  };
}

const outputsExample = `
### Target \`app\`: Application

- Default.
- Mode: \`interactive\`
- Runtimes: \`nodejs\`
- Run \`Start\`: \`npm\` \`run\` \`dev\` \`--\` \`--host\` \`{host}\` \`--port\` \`{port}\`

#### Presentation

- Kind: \`web\`
- URL path: \`/\`
- Ready when: \`GET\` \`/health\` returns \`200\`

#### Preview identity

- Command: \`tools/preview-identity\`
- Protocol: \`${VIBE64_PREVIEW_IDENTITY_COMMAND_PROTOCOL}\`
- Identity types: \`email\`
- Enabled environment: \`APP_PREVIEW_IDENTITY_ENABLED\`
- Secret environment: \`APP_PREVIEW_IDENTITY_SECRET\`
- Runtimes: \`nodejs\`

### Target \`test-app\`: Test Preview

- Mode: \`interactive\`
- Data: \`test\`
- Runtimes: \`nodejs\`
- Run \`Serve the built app on the test database\`: \`node_modules/.bin/jskit\` \`browser-test-server\` \`{host}\` \`{port}\` \`{workers}\`

#### Presentation

- Kind: \`web\`
- Ready when: \`GET\` \`/health\` returns \`200\`

### Target \`report\`: Monthly report

- Mode: \`finite\`
- Runtimes: \`nodejs\`
- Build \`Export\`: \`node\` \`tools/export.mjs\` \`--month\` \`{parameter:month}\`

#### Parameter \`month\`: Month

- Default: \`2026-01\`
- Description: \`Month to export.\`
- Required.

#### Download \`csv\`

- Path: \`exports/report.csv\`
- Name: \`report.csv\`
- Media type: \`text/csv\`
`;

// What each Staging data mode means, by its name in the inspection's result.
const STAGING_DATA_MODE_MEANINGS = Object.freeze({
  empty: "Staging has its own database and it starts empty; the Deployment's Migrate makes its structure. An application without this section has this.",
  full: "Staging's own database is built from a whole dump of production's. Needs Source and `### Contacts`.",
  sampled: "Staging's own database is built from a sample of that dump, by the recipe below. Needs Source, Unlisted tables, `### Tables` and `### Contacts`; `### Links` and `### Keep together` are optional.",
  imported: "Staging's own database starts empty and the project's Import command fills it from one file the project wrote into the Project Dropzone's `staging-data` folder; Vibe64 never looks inside the file. Needs Import.",
  shared: "Staging uses production's database itself and nothing is copied. A host treats a Migrate on Staging as a migration of production's database.",
  frozen: "as shared, and Staging never runs Migrate: its code must work with production's structure as it is."
});

const VIBE64_GENESIS_AGENT_SPECS = Object.freeze([
  sectionSpec({
    name: "workspace-setup",
    title: "Workspace setup",
    section: VIBE64_WORKSPACE_SETUP_SECTION,
    contract: VIBE64_WORKSPACE_SETUP_CONTRACT,
    summary: "Ordered commands that prepare a session's working copy (dependencies, generated files, migrations) before any Output runs.",
    body: `
Each entry:
${list([WORKSPACE_SETUP_ENTRY_FORM])}

- \`Prepare database\` marks a step that prepares the development database (its migrations or seed data). A session's preparation runs it with the other steps; Staging never runs it, since Staging's database belongs to \`## Staging data\` and the Deployment's Migrate.
- \`\` in \`workdir\` \`\` runs the command in that project directory (default \`.\`).
- \`\` when \`path\` exists \`\` waits: setup stays waiting until the path exists (for example a manifest the agent has not created yet).
- \`\` if \`path\` exists \`\` skips the step while the path is missing.
- \`\` from \`path\`... \`\` names every file the command reads: project files or folders (a folder covers every file below it), where \`*\` matches within one path segment and \`**\` across segments, and a connected repository's, where the session keeps its copy beside the source: \`../connected/<name>/<path>\` (for a command that installs that copy's dependencies, its \`package.json\` and lockfile). Ignored files are never seen. After the step succeeds Vibe64 records what those files held and the command; a later preparation skips the step while both are unchanged and the session's resources are the ones it ran on. Name the lockfile too, and leave \`from\` out when unsure: a step without it runs whenever preparation runs.
- Steps run in order through managed execution with the session's development Env. Vibe64 records success against the exact recipe; changing any step runs setup again, and Outputs stay pending until it succeeds. Prepare workspace runs every step. Keep every step repeatable and non-destructive.
- Every step gets \`VIBE64_SETUP_CACHE_DIR\`, a folder of this project's own that outlives the working copy and every Staging release, on a filesystem where programs may run. A step may keep downloads, package-manager caches (npm, composer, pip, cargo…) and built tools there, keyed by their exact versions or input hashes; it must check what it finds before using it, write each entry atomically, and work when the folder is empty: Vibe64 may empty it between runs, never during one. Never keep secrets or project data in it. A release must not depend on it at run time: link or copy what it needs into the working copy.

Steps run without a shell, so a script of the project's that a step runs sets each tool's own setting from it, for example:
- npm: \`npm_config_cache=$VIBE64_SETUP_CACHE_DIR/npm\` (\`npm ci\` checks every package against the lockfile's integrity).
- Composer: \`COMPOSER_CACHE_DIR=$VIBE64_SETUP_CACHE_DIR/composer\`.
- pip: \`PIP_CACHE_DIR=$VIBE64_SETUP_CACHE_DIR/pip\`.
- Cargo: \`CARGO_HOME=$VIBE64_SETUP_CACHE_DIR/cargo\` (its registry and Git caches).
- A downloaded or built tool: \`$VIBE64_SETUP_CACHE_DIR/tools/<name>-<sha256 of its inputs>\`, built in a temporary folder beside it and renamed into place, then linked or copied into the working copy.

A program the project's commands or tests need that the machines running them lack (a command-line tool such as OpenBao's \`bao\`, a sandbox runtime) is the project's to install here, as a downloaded tool above: one pinned version, checked against its published SHA-256 before use. Workspace setup runs wherever the session's commands and checks run, so every one of them then has it, and a test that needs it never has to skip. Only a general system tool any project's runs could need is the host's to provide: report that one to the host rather than installing it.
`,
    example: `
- Prepare \`Install dependencies\` from \`package.json\` \`package-lock.json\` with \`nodejs\`: \`npm\` \`ci\`
- Prepare database \`Migrate database\` with \`nodejs\` if \`migrations\` exists: \`npm\` \`run\` \`db:migrate\`
- Prepare \`Install client\` with \`nodejs\` in \`client\` when \`client/package.json\` exists: \`npm\` \`ci\`
`
  }),
  sectionSpec({
    name: "outputs",
    title: "Outputs",
    section: VIBE64_OUTPUTS_SECTION,
    contract: VIBE64_OUTPUTS_CONTRACT,
    summary: "The runnable targets Vibe64 offers: interactive terminal or web apps shown in Preview, and finite runs that produce downloads.",
    body: `
Headings, each target followed by its entries and then optional blocks:
${list(OUTPUTS_HEADING_FORMS)}

Target entries:
${list(OUTPUTS_ENTRY_FORMS.target)}

- Ids use lowercase letters, digits and single hyphens. Target ids are unique; at most one target is \`- Default.\` (the normal Preview).
- \`interactive\`: exactly one Run step, last, and one \`#### Presentation\`. \`finite\`: no Run, Presentation or Preview identity, and at least one \`#### Download\`.
- Steps are ordered Prepare, Build, then Run. \`{host}\` and \`{port}\` may appear only in a web target's Run step; the application must listen there. \`{parameter:id}\` may appear in any step argument. \`{workers}\` may appear only in the Run step of a web target with \`- Data: test\`: the number of app servers a browser-test run asks for, worker *i* listening on \`{port}\`+*i* (1 for an ordinary Preview start); \`vibe64-helper spec browser-tests\` says how a run uses them.
- \`\` - Data: \`test\` \`\` declares a test target, which enforces isolated test data (Test Preview banner; used by \`vibe64-helper playwright --target <id>\`) and serves the application's production build, never a development server: built once per tree and reused while a digest of its sources is unchanged, one app server per worker. JSKIT's \`jskit browser-test-server {host} {port} {workers}\` is one, as the example's \`test-app\`. \`development\` is the other value; omitting Data asserts nothing.
- Workdir defaults to \`.\`.

\`#### Parameter\` entries (at most ${VIBE64_OUTPUT_MAX_PARAMETERS} per target, each used in a step):
${list(OUTPUTS_ENTRY_FORMS.parameter)}

Values are single-line text of at most 4096 characters; an omitted Default is empty; Required rejects blank values. Parameters are visible arguments: keep credentials in Env.

\`#### Presentation\` entries:
${list(OUTPUTS_ENTRY_FORMS.presentation)}

\`terminal\` accepts only Kind. \`web\` needs one Ready when (status 200 through 399); URL path defaults to \`/\`.

\`#### Download\` entries (all required):
${list(OUTPUTS_ENTRY_FORMS.download)}

Path is a project-relative file the steps produce; Name is a safe file name of at most 255 characters; Media type is lowercase type/subtype.

\`#### Preview identity\` entries (web targets only; Command, Protocol and Identity types are required):
${list(OUTPUTS_ENTRY_FORMS.previewIdentity)}

- The command is a committed, application-owned project-relative executable whose path contains \`/\`, without \`{host}\` or \`{port}\`.
- Enabled and Secret environment names are distinct uppercase names, not ${[...VIBE64_PREVIEW_IDENTITY_RESERVED_ENVIRONMENT_NAMES].join(", ")} or \`XDG_*\`. For an enabled web run Vibe64 sets the enabled name to \`true\` and the secret name to a fresh per-run secret; the application must keep its identity exchange disabled unless both are present.
- The command's stdin/stdout protocol: \`vibe64-helper spec preview-identity-command\`. The configured account names: \`vibe64-helper spec preview-identities\`.
`,
    example: outputsExample
  }),
  sectionSpec({
    name: "deployment",
    title: "Deployment",
    section: VIBE64_APPLICATION_DEPLOYMENT_SECTION,
    contract: VIBE64_APPLICATION_DEPLOYMENT_CONTRACT,
    summary: "The commands that turn a project revision into a running app, on Staging or in Production.",
    body: `
Entries:
${list(DEPLOYMENT_ENTRY_FORMS)}

- Steps are ordered ${DEPLOYMENT_STEP_ROLES.join(", ")}; exactly one Serve step comes last. Serve starts the long-running application, which listens on the address given by the \`HOST\` and \`PORT\` environment variables. Arguments are passed literally (no \`{host}\` or \`{port}\` placeholders), so a server that takes its address only as arguments needs a committed project script that reads them.
- Every step runs exactly as declared with the Env of the environment it runs in. A host may also give Serve, and only Serve, its runtime's conventional production setting, such as \`NODE_ENV=production\` for Node; a value the project sets itself, on the Serve step or in that Env, wins. To be sure of a mode, declare it on the Serve step, for example \`env\` \`NODE_ENV=production\` \`node\` \`server.js\`, never in the Env or Prepare, where it can make package installation skip the build tools a later step needs.
- Generated secrets names secrets the application needs as a stable random value, such as a session-signing key. When the host finds no entry with that name in the environment's Env, it stores a strong random value there once, as a secret: it is kept across releases, never printed, and never replaces a value someone set. Replacing it is an ordinary change to that Env.
- Setup code names the one secret of that environment the application asks for when its first account registers on its empty database, so that only the project owner can create that account (the first account usually becomes the application's owner). The host generates it as it does a generated secret, so never also list it under Generated secrets, and shows its value only to the project owner; it is never printed, logged or given to an assistant. Declare it only when the application reads that variable.
- Sandbox allows names, from a closed set, what the application's own commands and service may do beyond the ordinary sandbox of an app a host runs: \`gvisor\` lets them start gVisor's rootless \`runsc\` (it makes its own user, mount, PID, IPC, UTS and network namespaces, mounts inside them and traces its own processes); \`fuse\` lets them mount a FUSE file system through \`/dev/fuse\` inside a user and mount namespace of their own (for example \`unshare\` \`--user\` \`--map-root-user\` \`--mount\`), never through a set-user-ID helper such as \`fusermount3\` outside one. Nothing else widens: no new privileges or capabilities outside those namespaces, the same writable folders and devices. A host grants an allowance only where its owner permits it, and refuses a deploy that needs one it does not grant rather than run it with less. Declare it only when the application needs it, never to make a failing deploy pass: an allowance widens what an intruder in the application could reach, so whether to grant it is the project owner's decision, never an assistant's. An assistant never adds or changes this line on its own; it explains the failure and asks the person. The line is for Staging and Production only: a development session's commands run as the workspace's own account with no namespace limit from Vibe64, so a sandbox such as gVisor's that fails in a session fails for its own reason, which its error states; read that error, never conclude that Vibe64 refuses it.
- Packages names the system packages the application's steps and service need beyond its runtimes, by their nixpkgs names: an attribute such as \`git\` or \`python313Packages.pip\`, or one output of it after \`^\`, such as \`gcc-unwrapped^lib\` (at most 200, each once). A host that builds the app's machine from a package collection installs exactly these beside the runtimes and refuses a name it doesn't have; a host that runs the app on a machine it does not build ignores the line, so there the packages must already be installed. Name every program a step or the service runs that is not part of a runtime, such as \`git\` for a Prepare step that clones, or a browser the service starts; never install one from a script instead.
- Kept between builds names folders of the build's home, as \`~/\` then plain names (at most 10, each once), that a host building the application afresh each time keeps for its next build of the same project, beside its runtime's own (Node's \`~/.npm\`): a package manager's download cache such as \`~/.cache/pip\`, or a store into which a Prepare step installs each pinned version of a tool once and links it into the release. So a second build with the same pins downloads nothing. A host whose home outlives builds keeps them anyway, and one whose builds keep nothing ignores the line. A host puts back only what that project's last build left, so a step reuses what it finds there only under the exact version or hash it pins, installs again what changed, and counts an install only once it finished (a marker written last).
- Machine setup names one committed script of the project, by its path from the project's root (plain names separated by \`/\`, such as \`deploy/machine-setup.sh\`; at most one, the whole Deployment's), that a host which builds the application's machine runs on it once, as root, before Prepare, for what Packages can't give: a pinned tool fetched by URL, a vendor's release. It is 1 byte to 64 KiB of UTF-8 text without NUL, run by \`bash\` \`-e\` unless its first line names another interpreter (\`#!\`), in \`/\`, with the internet, the service's packages and runtimes on \`PATH\` and nothing else: no Env, secret or \`APP_ENV\`, and no other file of the project, so it is self-contained, each download pinned in its own text by its URL and SHA-256. What it writes under \`/opt\`, \`/usr\` and \`/etc\` is kept read-only for every machine built with the same script, packages and base, so it runs once until one of them changes; what it writes under \`/tmp\`, \`/home\`, \`/root\`, \`/run\`, \`/var/log\` or \`/srv\` is dropped. Install into a folder of the application's own under \`/opt\`, readable by every account (the steps and the service run as accounts of their own), and point the application at it from its Serve step or an Env default. Production builds each service's machine with it (a container image runs it as root before the release, on Nix's system, where there is no \`apt-get\`). A host's staging runs the application on the workspace's development profile, a machine it doesn't build, so it never runs the script nor installs Packages: it runs the Stack's Workspace setup first, as development does. Development never runs it either, so a session's Workspace setup provides the same tools there. Staging and everything a session runs get \`V64_MACHINE_PROFILE=development\`, which a host that builds the machine from this script and Packages (Production) leaves unset: an application whose Serve depends on machine-built tools reads it and uses what its Workspace setup installed. A script that downloads into the release instead makes every build fetch, store and copy its downloads again.
- Host-level preparation beyond the package manager and Packages, such as devices or host permissions, goes in one script per hosting environment, \`scripts/hosting/<host>.sh\`, which the \`HOSTING_SCRIPT\` environment variable names and the Prepare step runs; an application that needs none has no such script. It never works around Vibe64's rules: what Vibe64 provides, such as a runtime or a sandbox allowance, is declared in this section, never installed or switched on by the script, and where the host lacks something the script fails with one plain sentence instead of switching features off.
- Instances says how many identical copies of the application a host may run at once behind one address, each with a disk and memory of its own (a count from 1 to 100). Without it a host runs one copy. Declare it only when no copy keeps anything a later request needs: uploaded files on its own disk, sign-ins or sessions in memory or in files, or a scheduled job that must run once. Such state belongs in a declared resource (a database, a bucket, Redis); a host never guesses it from the source. A host that can't run Migrate once per release runs it in each copy as it starts, so a migration takes a lock and does nothing once applied.
- Production managed by says that something other than a host's Deploy to production deploys the application's Production, such as the project's own release tooling: the name a person knows it by (1 to 60 letters, digits, single spaces and \`. & ' + ( ) _ -\`, starting with a letter or digit) and the https address where its Production is deployed, without a user name or password, such as \`- Production: managed by \`Example Console\` at \`https://console.example.com/deployments\`\`. A host's Production page then says Production is managed there, with a link to it, and offers neither Deploy to production nor Production Env; its deploy engine refuses a Deploy to production, naming it. Staging is unchanged: with steps, a host still publishes the application to staging. A Deployment of this line alone runs nothing on a host, like \`- Nothing.\`. It is the whole Deployment's, never a service's (a service's \`- Production: \`N\` instances\` is its starting count). Add it only when the person says Production is managed elsewhere.
- Signed release says that Production releases the application as one signed prebuilt release of an app a provider's machine already runs, built from the saved commit, signed by the release key's holder where the key is, and handed to that app (a project whose Production can't be built by its own Production, such as a provider's control plane): the release's name (1 to 60 letters, digits, single spaces and \`. & ' + ( ) _ -\`, starting with a letter or digit) and the command that builds it, a command as a step's is, such as \`- Signed release \`Control plane release\`: \`sh\` \`release/signed-release.sh\`\`. A host runs the command in a fresh checkout of the saved commit with \`V64_COMMIT\` (that commit), \`V64_RELEASE_DIR\` (an empty folder), \`V64_RELEASE_KEY\` (the fingerprint of the release key the person chose) and \`V64_RELEASE_SETTINGS\` (the plain settings the release sends, the Production Env's, as one JSON object of names and text, \`{}\` for none), and it must leave in that folder the provider's \`output.tar\` and \`manifest.json\` naming that key, as the provider's own release tooling writes them, the release's declaration fixing each setting sent at its value; it never sets those names and serves nothing. Every secret is set at the provider, never in the Production Env: the host refuses one, naming where the provider sets it. The host shows the manifest to sign and takes the pasted signature; it never holds the key. Production then makes no App Services and its deploy engine refuses a Deploy to production, naming the line; Staging is unchanged, and a Deployment of this line alone runs nothing on a host, like \`- Nothing.\`. It is the whole Deployment's, never a service's, and never beside \`- Production: managed by\`. Add it only when the person says Production is released this way.
- One Ready when entry is required (status 200 through 399). Workdir defaults to \`.\`. Each other entry appears at most once.
- Services: an application that runs as more than one kind of process (a different machine size, untrusted work kept apart from secrets, scaling apart) lists them under headings ${DEPLOYMENT_HEADING_FORMS.map((form) => `\`\` ${form} \`\``).join(" and ")}, after the entries shared by every service (Workdir, Runtimes, Recreate on restore, Generated secrets, Setup code, Packages, Kept between builds, Machine setup, and the Prepare, Build and Migrate steps: one build serves every service). Without such headings the Deployment is one public service, \`web\`. With them, each service says its own Serve, Ready when, Instances and Sandbox allows, and none of these stays above the headings. A service's id is a lowercase letter then up to 15 lowercase letters, digits and hyphens; there are 1 to 8, exactly one public. \`### Service\` entries:
${list(DEPLOYMENT_SERVICE_ENTRY_FORMS)}
  Exposure, Serve, Ready when and Instances (1 to 100, the least first) are required. Needs at least is the smallest machine it runs on, in whole vCPUs and GiB, never a provider's size name. Production is the count Production starts with (default the least); after that its count is a running setting, set within Instances, never by a Deploy. Reached \`each instance\` (internal services only) gives each instance the address the others reach it at. Reaches opens the reached service's port to this one and sets SETTING to its address. A Setting is a fact of the source, the same in every environment; secrets and values that differ per environment belong in the environment's Env. No Reaches or Setting names a setting the host gives (${SERVICE_HOST_SETTINGS.map((name) => `\`${name}\``).join(", ")}, any \`${HOST_OWNED_SETTING_PREFIX}\` name), \`SIDE_EFFECTS\` (which \`APP_ENV\` replaced), a generated secret, the setup code or a name a resource binds. A service's Packages come beside the shared ones.
- \`### Resource\` entries, for a resource of \`## Resources\` by its id:
${list(DEPLOYMENT_RESOURCE_ENTRY_FORMS)}
  For a bucket only: \`local folder\` means development gives the application no bucket settings and it keeps its files in its own folder; \`own bucket\` (the default) lets the person enter a bucket's settings.
- Recreate on restore lists project-relative globs (only \`*\` and \`**\`) that a restored app rebuilds with its Prepare step, such as installed dependencies. It requires a Prepare step.
- Migrate applies pending migrations without destroying data. A host runs it once per release, on a temporary copy of the new release with its Env and resources, before any copy of that release starts; a host that can't runs it as each copy starts. Either way the version before keeps serving on the migrated database while the release rolls out, and again if the release fails, and returning to an earlier version returns its code, never its schema. So a migration only adds what the version before still works with (expand first), and a column or table the code stops using is removed in a later release, once no version that reads it serves (contract later).
- Prepare and Build never need the database or another managed service: a host may run them alone, without those credentials, to check that a revision builds before it publishes it.
- The host gives every step \`APP_ENV\`, the environment it deploys to: \`staging\` or \`production\`. Vibe64 runs a session's commands and Preview with \`development\`, and automated test runs use \`test\`. No step, Generated secret or Setup code sets it, nor \`SIDE_EFFECTS\`, which \`APP_ENV\` replaced. Nor does one set \`STAGING_REACHES_REAL_PEOPLE\`, which a host gives a Staging only while the project's owner marks that real people use it. Every decision about where the application runs reads \`APP_ENV\` through one helper of the application's, never \`NODE_ENV\`, which only picks optimised builds and library modes; a missing or unknown value refuses to start, naming the fix. Following it is the application's job:
  - \`development\` and \`test\`: no email, SMS, push notification, webhook or connector write leaves the application; each is written to its log, and payments use the provider's sandbox.
  - \`staging\`: email goes only to \`STAGING_EMAIL_TO\` and SMS only to \`STAGING_SMS_TO\`, and each is logged instead when its variable is unset; push notifications, webhooks and connector writes are logged; payments use the provider's sandbox. When the host also gives \`STAGING_REACHES_REAL_PEOPLE=true\` (real people use that Staging), email and SMS go to the people they are for instead, and everything else stays as \`staging\` has it; any other value, or the setting outside \`staging\`, refuses to start.
  - \`production\`: everything is real.
  - Every page shows a small, always-visible banner naming the environment, except in \`production\`; a \`staging\` page that real people use says so in it.
  Read it when the application runs, never at build time. In Node, for example: \`const to = { production: message.to, staging: process.env.STAGING_REACHES_REAL_PEOPLE === "true" ? message.to : process.env.STAGING_EMAIL_TO }[process.env.APP_ENV]; if (to) await mailer.send({ ...message, to }); else console.info("%s: email to %s not sent", process.env.APP_ENV, message.to);\`
`,
    example: `
- Runtimes: \`nodejs\`
- Recreate on restore: \`node_modules\`
- Generated secrets: \`SESSION_SECRET\`
- Prepare \`Install\`: \`npm\` \`ci\`
- Build \`Build\`: \`npm\` \`run\` \`build\`
- Migrate \`Migrate\`: \`npm\` \`run\` \`db:migrate\`
- Serve \`Serve\`: \`env\` \`NODE_ENV=production\` \`node\` \`server.js\`
- Ready when: \`GET\` \`/health\` returns \`200\`
`
  }),
  sectionSpec({
    name: "test-files",
    title: "Test files",
    section: VIBE64_TEST_FILES_SECTION,
    contract: VIBE64_TEST_FILES_CONTRACT,
    summary: "For a check the Stack's Verification declares, the test runner's own command that runs only the files it is given, where the Verification command can't take files itself. A host runs a check of named files with it, after the runner has listed exactly those files.",
    body: `
Entries, each Verification label at most once, or exactly \`- Nothing.\`. Each label names one of the Stack's \`## Verification\` entries: \`vibe64-helper spec --check\` refuses one that names none.
${list(TEST_FILES_ENTRY_FORMS)}

- A check of named files (\`vibe64-helper check -- <Verification command> -- <file>...\` where the host has test machines) runs only those files: the label's command here, else the Verification command itself (an npm script's files after its \`--\`), with the files after it. Declare an entry when that command can't take files: its script names files of its own (\`node --test tests/*.test.js\`), it is a script of the project's own (\`node tooling/run-tests.mjs\`, \`make test\`), or it runs several parts.
- The command is the runner's own normal command line with the check's setup (\`node\` \`--test\`, \`python3\` \`-m\` \`pytest\`, \`vendor/bin/phpunit\`, \`npm\` \`exec\` \`--no\` \`--\` \`jskit\` \`test\` and its options), never a script that needs Vibe64: it works the same on a laptop and in CI.
- First the host asks the runner which files it would run, with the runner's own listing, running no test; it runs the files only when that lists exactly them: ${RUNNER_NAMES}. pytest lists with \`--collect-only -q\`, PHPUnit and Pest with \`--list-test-files\` (PHPUnit 11 or later), vitest with \`vitest list --filesOnly\`, jest with \`--listTests\`, rspec with \`--dry-run --format json\`, JSKIT and Playwright with \`--list\`, go test and cargo test through \`go list\` and \`cargo metadata\`. An npm, pnpm or yarn script is read as its one command (no \`&&\`, pipes, quotes or variables) and lists through itself, its options after its \`--\` (\`npm run --silent --ignore-scripts <script> -- --collect-only -q <files>\`), so npm never takes them; a listing command of the runner's own (vitest, go, cargo) runs through \`npm exec\`, \`pnpm exec\` or \`yarn run\`, and is refused for a script with a glob, which only the script's shell expands.
- \`node --test\` and \`go test\` run exactly the operands they are given, so their options must be written whole (\`--test-concurrency=2\`, \`-run=TestX\`): a word that is no option would be a file or package of its own. go test runs a package's every test file, so name all of them; cargo test runs integration test targets, \`tests/<name>.rs\`.
- A Verification part that lints (\`npm run lint\`, say) lints named files the same way, with a linter Vibe64 knows (${LINTER_NAMES}): \`eslint\` lints exactly the paths it is given, so they are its listing, its options written whole (\`--max-warnings=0\`). A command that names a path of its own (a script \`eslint .\`) would lint the whole project, so it is refused: write the script as \`eslint\` and its options alone (ESLint 9 and later lint the project given no files), or declare \`npm\` \`exec\` \`--no\` \`--\` \`eslint\` here. The lint given no files is the whole part, a Verification check like any other.
- \`Lint of\` names the linter command a Verification part runs among its others, where the part is no lint of its own (JSKIT's \`jskit verify\` lints, checks Genesis and runs the suites): \`vibe64-helper check -- <that command> -- <file>...\` lints exactly those files, the same way, while a plan runs too, and is never the part's whole run. Its command is the linter's own (${LINTER_NAMES}), run from the check's folder, with nothing of its own to lint (\`npm\` \`--prefix=web\` \`exec\` \`--no\` \`--\` \`eslint\`: ESLint finds each file's configuration from the file's folder, ESLint 10 and later); only files go after its \`--\`. Given no files it is refused: the whole lint is the part's. Its label must be a Verification entry's; each label at most once.
- A runner of the project's own (a script that runs the files with the project's setup) says how it lists with \`listed with\`: given those options and the files, it prints the files it would run, one per line, then \`Total: N file(s)\` last, running no test, as \`jskit test --list\` does (a JSKIT project's \`jskit test\` is such a runner). A script lists through itself, its options after its \`--\`.
- A plan item's check and a pass's fix check read which tests each run ran from its runner's own per-test report, never from its exit alone, so they run the files with that report's options (node's and \`jskit test\`'s JUnit report, vitest's \`--reporter=verbose\`, Playwright's \`--reporter=list\`). A runner of the project's own declares whose report it prints with \`results like\` (\`results like \`jskit test\`\`, for a script that hands its options to \`jskit test\` and prints its output; \`results like \`jskit test\` \`vitest\`\` for one that runs each file with its own runner and hands each its options): its files then run with that runner's report options. Without it, those checks can't tell which tests it ran, so they judge its runs by their exit code and say so (\`<label> declares no results like: judged by its exit code\`).
- A runner the host doesn't know, a listing of more or fewer files than were named, or one that fails is refused with the reason and nothing runs: a named-file check never runs the whole suite instead.
- \`Shards of\` splits a Verification part into shards for a whole run, each its own check: \`sharded\` the runner's own option that runs one shard, \`{k}\` and \`{n}\` once each (Playwright's, Vitest's and Jest's \`--shard={k}/{n}\`), \`up to\` the most shards, 2 or more. A whole run splits the part into as many shards as there are free slots across the ready test machines, at least 1 and at most that; each shard is labelled \`<label> (shard k of n)\` and runs the Verification command with the option filled in (an npm command's after its \`--\`). The part passes only when every shard does. Its label must be a Verification entry's; each label at most once.
`,
    example: `
- Files of \`application\`: \`node\` \`--test\` \`--test-concurrency=2\`
- Files of \`python\`: \`python3\` \`-m\` \`pytest\`
- Files of \`server\`, listed with \`--list\`: \`npm\` \`run\` \`test:server\`
- Files of \`node tests\`, listed with \`--list\`, results like \`jskit test\`: \`node\` \`tooling/run-tests.mjs\`
- Shards of \`browser\`: sharded \`--shard={k}/{n}\` up to 12
- Lint of \`application\`: \`npm\` \`exec\` \`--no\` \`--\` \`eslint\`
`
  }),
  sectionSpec({
    name: "staging-data",
    title: "Staging data",
    section: VIBE64_STAGING_DATA_SECTION,
    contract: VIBE64_STAGING_DATA_CONTRACT,
    summary: "What Staging's database holds: a database of its own (empty, built from a whole or sampled dump of production's, or filled by the project's own Import command) or production's database itself. Without the section Staging has its own empty database.",
    body: `
Entries before any heading, each at most once:
${list(STAGING_DATA_ENTRY_FORMS.section)}

Headings, each at most once, in any order, each followed by its entries:
${list(STAGING_DATA_HEADING_FORMS)}

\`### Tables\` entries, each table once:
${list(STAGING_DATA_ENTRY_FORMS.tables)}

\`### Links\` entries, each from-column once:
${list(STAGING_DATA_ENTRY_FORMS.links)}

\`### Keep together\` entries, each child table and column once:
${list(STAGING_DATA_ENTRY_FORMS.keepTogether)}

\`### Contacts\` entries, each column once, or exactly \`- Nothing.\`:
${list(STAGING_DATA_ENTRY_FORMS.contacts)}

- Database (always) names the database resource of the Stack's \`## Resources\`, of kind \`mysql\` or \`postgresql\`, whose Staging data this is. Mode (always) is one of the phrases above, written without backticks:
${Object.entries(STAGING_DATA_MODES).map(([phrase, mode]) => `  - \`${phrase}\`: ${STAGING_DATA_MODE_MEANINGS[mode]}`).join("\n")}
  Only an own copy, full or sampled, has Source and \`### Contacts\`; only a sampled one has Unlisted tables, \`### Tables\`, \`### Links\` and \`### Keep together\`; only an imported one has Import. Whether Staging holds production's data, data the project imports, or uses production's database, is the person's decision: an assistant never chooses a copy mode (full, sampled or imported) or a shared mode on its own; it may draft a sampled recipe from the application's schema for the person to review.
- Before proposing or changing a Staging data mode, read what the project already has: its \`## Staging data\` section, its own export or import scripts, and the files in the Project Dropzone's \`staging-data\` folder. A project with its own export and import scripts has chosen an imported copy: finish that one (its \`- Import:\` line) and propose no other mode unless the person asks.
- Source says where production's dump comes from, in one of two forms. \`production backup\`: the host takes the dump itself from the backups of the database it runs production with, so the application has no dump command and Staging's settings hold nothing of production's; a host that doesn't run production's database, or can't take that dump, refuses it and says what to change. Otherwise Source is the application's own command that writes a dump of production's database to the file \`{dump}\` names. A host runs it with the settings it gives the app's Staging, where the database's own settings (such as \`DB_HOST\`) name Staging's own database, so the command reaches production's dump, or production's database, through settings of its own (such as \`PRODUCTION_DUMP_URL\`); the host builds Staging's own database from the file, and Staging itself never connects to production's database. \`{dump}\` is an argument of its own, exactly once, and the command's only placeholder. The dump is, for \`mysql\`, SQL text as \`mariadb-dump\` or \`mysqldump\` writes it, plain or gzip-compressed, of one database's tables (never \`--databases\` or \`--all-databases\`); for \`postgresql\`, \`pg_dump\` custom format (\`-Fc\`).
- Import is the project's own command that fills Staging's fresh, empty database from the one file \`{in}\` names. A host runs it on Staging with the settings it gives the app's Staging, where the database's own settings (such as \`DB_HOST\`) name that fresh database, and with the database engine's client tools on \`PATH\`. \`{in}\` is the file's path, which the command only reads; it is an argument of its own, exactly once, and the command's only placeholder. A non-zero exit stops the refresh, and Staging keeps its old database. Import runs before the Deployment's Migrate, so the file may hold an older structure than the code's. The refresh is Refresh Staging data, never Publish to staging. This mode has no \`### Contacts\`: the project's Import is what removes or replaces people's contact details in the data it loads. Staging's email and SMS go only to \`STAGING_EMAIL_TO\` and \`STAGING_SMS_TO\` unless the host gives \`STAGING_REACHES_REAL_PEOPLE=true\`, and then they reach the people they are for.
- Tables: \`all\` keeps every row, \`none\` keeps the table empty, and \`\` recent by \`column\` \`\` keeps the rows whose column is in the last \`n\` days (${STAGING_DATA_LIMITS.days.join(" to ")}), the newest \`n\` rows by that column (${STAGING_DATA_LIMITS.rows.join(" to ")}), or both: the newest \`n\` of the last \`n\` days. Unlisted tables: a table \`### Tables\` doesn't list is copied whole when it has at most \`n\` rows (${STAGING_DATA_LIMITS.unlistedRows.join(" to ")}); a larger one needs a rule of its own.
- A host also keeps every row a kept row refers to, through the database's own foreign keys and \`### Links\`, which names a column that refers to another column without a foreign key saying so. \`### Keep together\` goes the other way: for every kept \`parent\` row, every \`child\` row whose \`column\` refers to it is kept too. A host loads the copy with the database's constraint checks on and checks for orphans after.
- \`### Contacts\` names every column that holds a person's email address or phone number; a host replaces their values in Staging's copy with made-up ones, the same at every build, so that Staging reaches no real person. \`- Nothing.\` says no column holds one.
- Table and column names are 1 to 64 letters, digits and \`_\`, starting with a letter or \`_\`, each in backticks; \`table.column\` joins two with one dot. Keep together's column belongs to its child table.
- A section of only \`- Nothing.\` is refused: declare a mode, or leave the section out.
`,
    example: [`
- Database: \`database\`
- Mode: own copy, sampled
- Source: dump written by command with \`nodejs\` in \`.\`: \`node\` \`scripts/production-dump.js\` \`{dump}\`
- Unlisted tables: all up to \`10000\` rows

### Tables

- \`countries\`: all
- \`jobs\`: recent by \`created_at\`, last \`180\` days
- \`job_events\`: recent by \`id\`, newest \`200000\` rows
- \`messages\`: recent by \`sent_at\`, last \`90\` days, newest \`50000\` rows
- \`sessions\`: none

### Links

- \`jobs.vessel_id\` to \`vessels.id\`

### Keep together

- \`invoices\` keeps every \`invoice_lines\` row by \`invoice_id\`

### Contacts

- \`users.email\`: email
- \`users.mobile\`: phone
`, `
- Database: \`database\`
- Mode: own copy, imported
- Import: command with \`nodejs\` in \`.\`: \`node\` \`scripts/staging-import.js\` \`{in}\`
`]
  }),
  sectionSpec({
    name: "packaging",
    title: "Packaging",
    section: VIBE64_PACKAGING_SECTION,
    contract: VIBE64_PACKAGING_CONTRACT,
    summary: "Source facts Vibe64 needs to turn this project into distributable packages: registry packages, static web bundles and generated mobile app shells. Where each package is published (targets, channels, builders) is Vibe64 project state, never this section.",
    body: `
Headings: \`\` ${PACKAGING_HEADING_FORM} \`\`, each followed by entries:
${list(PACKAGING_ENTRY_FORMS)}

- Packers (closed set): ${VIBE64_PACKAGING_PACKERS.map((packer) => `\`${packer}\``).join(", ")}. Package ids are unique lowercase ids with single hyphens.
- \`npm\`: Version from \`package.json\` or \`external\`; Vibe64 runs \`npm pack\` in Workdir after the optional Prepare and Build steps.
- \`python-dist\`: Build (for example \`python\` \`-m\` \`build\`), Output (for example \`dist\`) and Version from \`pyproject.toml\` or \`external\` are required.
- \`web-bundle\`: a static client build used as Content by app packers. Build and Output are required; it has no version of its own.
- \`capacitor\`: Content, Platforms (only \`android\` today), Id, Name, Icon and Version from are required. Content names a \`web-bundle\` package. Id is permanent once published. Icon is a 1024x1024 PNG without alpha. Write one Permission per native capability with the reason people will read. There is no Plugin list: the generated shell installs the Content package's native plugins at its lockfile versions. Native projects are generated per build and are never committed.
- Deep link scheme from and App link domains from name variables declared in \`## Environment defaults\` (for example \`APP_URL_SCHEME\`, \`APP_LINK_DOMAINS\` as a comma-separated list), so the server and the app shell read one value.
- Environment entries are build-time, non-secret values for that package only; credential-shaped names are rejected. Nothing takes placeholders. \`external\` means a release tool such as Changesets owns the version and Vibe64 only reads it. Build numbers are never in source.
- Write this section only when the person adds a first publishing target, from the selected Stack pieces' packaging recipe and the project's actual scripts and manifests.
`,
    example: `
### Package \`web-mobile\`: Mobile web client

- Packer: \`web-bundle\`
- Runtimes: \`nodejs\`
- Prepare \`Install dependencies\`: \`npm\` \`ci\`
- Build \`Build bundled client\`: \`npm\` \`run\` \`build\`
- Environment \`VITE_API_BASE_URL\`: \`https://notes.example.com\`
- Output: \`dist\`

### Package \`app\`: Notes

- Packer: \`capacitor\`
- Content: package \`web-mobile\`
- Platforms: \`android\`
- Id: \`com.example.notes\`
- Name: \`Notes\`
- Icon: \`assets/icon-1024.png\`
- Version from: \`package.json\`
- Deep link scheme from: \`APP_URL_SCHEME\`
- Permission \`camera\`: Take photos to attach to notes.

### Package \`sdk\`: Notes SDK

- Packer: \`npm\`
- Workdir: \`packages/notes-sdk\`
- Runtimes: \`nodejs\`
- Version from: \`package.json\`
`
  }),
  sectionSpec({
    name: "resource-estimates",
    title: "Resource estimates",
    section: VIBE64_RESOURCE_ESTIMATES_SECTION,
    contract: VIBE64_RESOURCE_ESTIMATES_CONTRACT,
    summary: "Optional memory planning hints for Outputs and Workspace setup. They are not observed usage, reservations, minimum requirements or granted limits; the execution host owns those choices.",
    body: `
Headings: \`\` ### Output \`id\` \`\` (an id declared in Outputs) or \`### Workspace setup\` (requires declared setup steps), each followed by fields:
${list([...VIBE64_RESOURCE_ESTIMATE_FIELDS.keys()].map((field) => `- ${field}: \`number\``))}

- An interactive output declares the four Startup and Running fields. A finite output and Workspace setup declare only Typical MiB and High MiB.
- Values are integer MiB from 1 through ${VIBE64_RESOURCE_ESTIMATE_MAX_MIB}; typical never exceeds high. Duplicate operations or fields and unknown fields are rejected. The section is at most 64 KiB and 2048 lines.
- Invalid estimates never change Outputs availability or setup readiness; the host then uses its generic policy. Changing only estimates does not rerun setup.
`,
    example: `
### Output \`app\`

- Startup typical MiB: \`1024\`
- Startup high MiB: \`1536\`
- Running typical MiB: \`768\`
- Running high MiB: \`1536\`

### Workspace setup

- Typical MiB: \`1024\`
- High MiB: \`1536\`
`
  }),
  sectionSpec({
    name: "connected-development",
    title: "Connected development",
    section: VIBE64_CONNECTED_DEVELOPMENT_SECTION,
    contract: VIBE64_CONNECTED_DEVELOPMENT_CONTRACT,
    summary: "How this project consumes the working source of its connected repositories (its own dependencies under development) in a session.",
    body: `
Entries:
${list(CONNECTED_DEVELOPMENT_ENTRY_FORMS)}

- Declare a Default package type, a Sources file, or both. Prepare, Verify and Save entries and a Custom runner need the Sources file. All Prepare entries precede Verify entries, and Save entries come last, after every other entry. Steps run unconditionally (no \`when\`/\`if\`); at most one Custom runner.
- Save entries run when the session is saved, after its connected copies are saved and their pins recorded, before the project's own commit, which takes what they change; one that fails stops that commit. Use them for what Vibe64 does not record itself, such as a custom connection's release state. A \`composition\` connection needs none for its pin: Save writes \`${CONNECTIONS_LOCK_FILE}\` (schema \`${CONNECTIONS_LOCK_SCHEMA}\`: \`{"repositories":[{"name","repository","commit","tree"}]}\`) with each composition's saved commit, in the same commit, so the project's composer reads the pin from there. A typed \`dependency\` has no pin: Save moves the project's own manifest and lock to a newly published version, and Staging and Production install what they name.
- Package types: ${CONNECTED_PACKAGE_TYPES.map(({ value }) => `\`${value}\``).join(", ")}. For every type but \`custom\`, Vibe64 itself puts each \`dependency\` connection in effect in the session (its own steps after the Workspace setup and Prepare steps, keeping it in effect between them, so a step that runs the app, such as a database preparation, runs it with the connection) and proves it (its own check after the Verify entries), with no project command; \`- Default package type: <type>\` alone is enough. Project Prepare/Verify entries are for what Vibe64 does not do: a \`composition\` connection needs a Verify entry proving the project assembles it. A \`gradle\` connection needs no flag: every command of the session gets its own Gradle user home, whose init.d includes the connected checkouts.
- The Sources file is a development-only path outside \`.git\`, never tracked; Vibe64 writes it when it prepares the session's connected repositories and excludes it from Git. Its JSON: \`{"schema":"${CONNECTED_SOURCES_CONTRACT}","sessionId":"…","repositories":[{"name":"…","repository":"https://github.com/owner/repo","relationship":"dependency|composition","type":"npm","sourceRoot":"/absolute/session/connected/repo"}]}\`; each \`sourceRoot\` is this session's own copy of that repository, and a custom connection also carries \`"script"\`.
- Custom connections: ${CONNECTED_CUSTOM_RUNNER_CONTRACT}
`,
    example: `
- Default package type: \`npm\`
`
  }),
  sectionSpec({
    name: "project-services",
    title: "Project services",
    section: VIBE64_PROJECT_SERVICES_SECTION,
    contract: VIBE64_PROJECT_SERVICES_CONTRACT,
    summary: "Foreground helper processes (workers, local reference services) that Vibe64 starts before an Output.",
    body: `
Entries:
${list([PROJECT_SERVICE_ENTRY_FORM])}

- Service ids are unique, start with a lowercase letter and use up to 64 lowercase letters, digits and hyphens. Workdir defaults to \`.\`.
- Without \`per session\` all sessions share one instance; with it each session gets its own instance in its own source directory.
- Services run with the project's development Env, stay in the foreground and release everything they own on SIGTERM. Never spawn untracked background work.
- Vibe64 owns process lifetime, not the network protocol: allocate a distinct endpoint (for example bind port 0 and record the address in the session's ignored runtime folder) and check your own instance's readiness. Never assume a shared fixed port.
`,
    example: `
- Start \`worker\` with \`nodejs\` in \`tools\`: \`npm\` \`run\` \`worker\`
- Start \`reference\` per session with \`nodejs\`: \`npm\` \`run\` \`reference:service\`
`
  }),
  sectionSpec({
    name: "browser-suites",
    title: "Browser suites",
    section: VIBE64_BROWSER_SUITES_SECTION,
    contract: VIBE64_BROWSER_SUITES_CONTRACT,
    summary: "The project's own browser test commands, in any language, and where each tests: on a declared test target or on servers it starts itself. `vibe64-helper playwright suite <id>` runs one; `vibe64-helper spec browser-tests` says what it gets.",
    body: `
Each suite is a heading followed by its entries:
${list([BROWSER_SUITES_HEADING_FORM])}
${list(BROWSER_SUITES_ENTRY_FORMS)}

- Ids use lowercase letters, digits and single hyphens and are unique. Run is required; Workdir defaults to \`.\`; Runtimes are the Stack technologies the command needs on PATH, such as \`python\`, \`php\`, \`ruby\`, \`java\` or \`nodejs\`.
- Run is the project's own command, the one a laptop or CI runs (\`pytest\` \`tests/e2e\`, \`php\` \`artisan\` \`dusk\`, \`vendor/bin/pest\` \`--browser\`, \`bundle\` \`exec\` \`rspec\` \`spec/system\`, \`mvn\` \`verify\` \`-Pe2e\`, \`npx\` \`playwright\` \`test\`), with no placeholders. It must pass with no Vibe64 present: it starts its own server, or reads the base URL its own config sets, and needs no Vibe64 variable. What Vibe64 supplies around it is an optional override the suite may read.
- Exactly one of:
  - \`- Target:\` a web output target with \`- Data: test\` (\`vibe64-helper spec outputs\`). Vibe64 starts that target from the project's own Run command, on its own data, and gives the suite its address (\`VIBE64_TEST_BASE_URL\`, \`PLAYWRIGHT_BASE_URL\`, \`PYTEST_BASE_URL\`) and, when the target declares a Preview identity, the signed-in state; a suite that reads neither starts its own server, as without Vibe64. Never the person's development target.
  - \`- Serves itself.\`: the suite always starts its own app server (Dusk's \`artisan serve\`, Django's live server). Vibe64 starts no target and gives no base URL; the suite and every server it starts run in the run's unit, and every database name the Stack binds names its browser-test database (\`BROWSER_TEST_DB_NAME\`), never the development one: with none declared, they refuse to connect.
- \`- Driver: \`chromedriver\`\` declares that the suite drives Chromium through chromedriver (Selenium, Dusk, Capybara with Selenium). Vibe64 downloads no browser or driver: a run on a host whose browser runtime has no chromedriver is refused before anything starts, naming what is missing.
- Declare the same command under \`## Verification\` too, so a whole run covers it.
`,
    example: `
### Suite \`e2e\`: End-to-end tests

- Runtimes: \`python\`
- Run: \`pytest\` \`tests/e2e\`
- Target: \`test-app\`

### Suite \`dusk\`: Laravel Dusk

- Runtimes: \`php\`
- Run: \`php\` \`artisan\` \`dusk\`
- Serves itself.
- Driver: \`chromedriver\`
`
  }),
  sectionSpec({
    name: "integration-setup",
    title: "Integration setup",
    section: VIBE64_INTEGRATION_SETUP_SECTION,
    contract: VIBE64_INTEGRATION_SETUP_CONTRACT,
    summary: "The one application-owned command the editor's Integrations controls call to configure, connect and check the application's external integrations.",
    body: `
Exactly one entry:
${list([INTEGRATION_SETUP_ENTRY_FORM])}

The command's request/response protocol and the \`integrations.json\` usage: \`vibe64-helper spec integration-setup-command\`.
`,
    example: `
- Command with \`nodejs\` in \`.\`: \`node\` \`scripts/integrations.js\`
`
  }),
  sectionSpec({
    name: "architecture-inspection",
    title: "Architecture inspection",
    section: VIBE64_ARCHITECTURE_INSPECTION_SECTION,
    contract: VIBE64_ARCHITECTURE_INSPECTION_CONTRACT,
    summary: "Optional project-owned inspectors that the Architecture view runs to observe the application's structure (pages, routes, entry points).",
    body: `
Headings: \`\` ### Inspector \`id\`: Title \`\`, each followed by fields:
${list(Object.entries(ARCHITECTURE_INSPECTOR_FIELDS).map(([label, [, value]]) => `- ${label}: ${value}`))}

- Every field except Entry files, Required files and Preview locator is required; ids are unique. The Runtime must be selected in the Stack.
- Reading declarations runs nothing. Entry files name application entry points. Required files must exist as regular project files before the inspector runs.
- Preview locator names the technology's script that maps a clicked Preview element to its source component: a project \`.js\` file (it may be under \`node_modules\`), regular, at most ${ARCHITECTURE_PREVIEW_LOCATOR_MAX_BYTES} bytes. The only symlink its path may pass is one linked package folder (\`node_modules/<name>\` or \`node_modules/@scope/<name>\`); the file must stay inside that package's real folder.
- On analysis the command receives one \`jskit.architecture-inspection-input.v1\` JSON request on stdin (files with hashes, packages, package identity, UI discovery, the Stack hash and an optional \`cacheDirectory\`) and must print one \`${ARCHITECTURE_OBSERVATIONS_SCHEMA}\` JSON document; Genesis owns that observation schema.
- \`cacheDirectory\` is an absolute directory for this inspector alone, outside the source; the inspector may read and write only there. When it is absent or unusable, inspect without a cache. Ignore unknown request fields.
`,
    example: `
### Inspector \`ui\`: UI routes

- Runtime: \`nodejs\`
- Directory: \`.\`
- Command: \`node\` \`tools/inspect-ui.mjs\`
- Timeout seconds: \`30\`
- Max output bytes: \`1048576\`
- Entry files: \`src/main.js\`
`
  }),
  sectionSpec({
    name: "architecture-layout",
    title: "Architecture layout",
    section: VIBE64_ARCHITECTURE_LAYOUT_SECTION,
    contract: VIBE64_ARCHITECTURE_LAYOUT_CONTRACT,
    summary: "Presentation groups for the Architecture view. Declarations neither discover subsystems nor change their ownership.",
    body: `
Headings: \`\` ### Group \`id\`: Title \`\`, each followed by:
    - Kind: ${ARCHITECTURE_LAYOUT_KINDS.map((kind) => `\`${kind}\``).join(" or ")}
    - Purpose: \`text\`
    - Subsystem: \`root\` (one or more)

- Every group needs Kind, Purpose and at least one Subsystem. Group ids are unique.
- A Subsystem is a directory root from \`genesis/subsystems.md\`; each root is placed once. A missing root is reported, never invented.
`,
    example: `
### Group \`shared\`: Shared libraries

- Kind: \`libraries\`
- Purpose: \`Code reused by every surface.\`
- Subsystem: \`packages/shared\`
`
  })
]);

export { VIBE64_GENESIS_AGENT_SPECS };
