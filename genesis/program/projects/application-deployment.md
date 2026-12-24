# Interpret application deployment

Vibe64 turns a project's opaque Stack Deployment section into a safe,
machine-readable publication plan without AI interpretation or framework
guessing.

## Sources

- `packages/vibe64-genesis/src/server/index.js`
- Main: `packages/vibe64-genesis/src/server/applicationDeployment.js`
- `packages/vibe64-genesis/src/server/deploymentEntries.js`
- `packages/vibe64-genesis/src/server/deploymentServices.js`

## Public contract

`inspectVibe64Deployment()` asks Genesis for the exact composed Stack section
named `Deployment`, validates it under the Vibe64-owned
`vibe64.application-deployment.v2` contract, and combines it with the Stack's
declared resources. The source is strict Markdown; its normalized result
contains exact argument arrays, working directory, runtime requirements,
release-recreation paths, generated secret names, the setup code name, sandbox
allowances, system packages, the folders kept between builds, the machine
setup script, how many instances a host may run, and success condition.
An absent declaration
gives the status `unconfigured` and competing ones `blocked`, with Genesis's
diagnostics; an invalid line is never a status: it is refused
(`VIBE64_DEPLOYMENT_INVALID`), naming its line.

Commands are exact argument arrays with no placeholder expansion; `{host}` and
`{port}` are rejected. The executor starts the single, last Serve step with its
listen address in the `HOST` and `PORT` environment variables and probes the
Ready when path there. A host may also give Serve, and only Serve, its
runtime's conventional production setting such as `NODE_ENV=production`; a
value the project sets on the Serve step or in the environment's Env wins.
No step inherits the editor's own `NODE_ENV`, `APP_ENV` or sign-in settings (`AUTH_*`).

`- Generated secrets:` names secrets the application needs as a
stable random value. The host stores one strong random value per name once,
when the environment's Env has no entry with that name; it never replaces
a value someone set.

`- Setup code:` names the one secret of each environment the application asks
for when its first account registers on that environment's empty database, so
that only the project owner can create that account. The host generates it like a generated
secret, which is why a name may not be in both entries, and shows its value
only to the project owner. It never prints the value or gives it to an
assistant. A project declares it only when its application reads that variable.

`- Sandbox allows:` names, from the closed set `fuse` and `gvisor`, what the
application's own commands and staging service may do beyond the ordinary
sandbox of an app a host runs; the result lists them sorted, each at most once. `gvisor`
lets them start gVisor's rootless `runsc`; `fuse` lets them mount a FUSE file
system inside a user and mount namespace of their own. A host grants each only
where its owner permits it and refuses a deploy that needs one it does not grant;
[Workflow accounting](../execution/workflow-accounting.md) says exactly what
each adds to the sandbox.

`- Packages:` names, in backticks, the system packages the application's steps
and service need beyond its runtimes, by their nixpkgs names: an attribute such
as `git` or `python313Packages.pip`, or one output of it after `^`, such as
`gcc-unwrapped^lib`; at most 200, each once, kept in the order given. A host that
builds the app's machine from a package collection installs exactly these
beside its runtimes and refuses a name it doesn't have; a host that runs the
app on a machine it does not build, such as a workspace's own staging service,
ignores the line.

`- Kept between builds:` names, in backticks, folders of the build's home:
`~/` then 1 to 16 plain names (letters, digits and `. _ @ + -`, never `.` or
`..`), at most 1024 characters, at most 10 folders, each once. A host that
builds the application afresh each time keeps them for its next build of the
same project, such as a download cache or a store into which Prepare installs
each pinned version of a tool once; the result is `buildCache`, `[]` without
the entry, and it joins the recipe's hash only when the Stack says it, so a
Deployment without it keeps its recipe's identity. A host whose home outlives
builds, such as a workspace's own staging service, ignores it; on mobilynet the
deploy engine declares it as the build's cache
([deploy engine](../deploy/deploy-engine.md), The package). The entry is the
whole Deployment's, as the build is: under a `### Service` heading it is
refused with the fix.

`- Machine setup:` names, in one backtick pair, a committed script of the
project by its path from the project's root: 1 to 16 plain names (letters,
digits and `. _ @ + -`, none starting with `-`, never `.` or `..`) separated by
`/`, at most 1024 characters, such as `deploy/machine-setup.sh`. A host that
builds the application's machine runs it there once, as root, before Prepare,
and keeps what it writes to `/opt`, `/usr` and `/etc` read-only for every
machine built with the same script, packages and base (mobilynet's setup
layer). It is for what Packages can't give, such as a pinned tool fetched by
URL, and is self-contained: no Env, secret or `APP_ENV`, and no other file of
the project. The result is `machineSetup`, `""` without the entry, and it joins
the recipe's hash only when the Stack says it, as Kept between builds does.
The entry is the whole Deployment's: under a `### Service` heading it is
refused with the fix. An optional line within v2: a reader without it refuses
it as an unknown entry rather than skipping it. Production runs it for each
service ([deploy engine](../deploy/deploy-engine.md), The package and The
image). A workspace's own staging service runs the app on the workspace's
development profile, a machine it does not build, so it never runs the script:
it prepares the app with the Stack's Workspace setup, as development does, and
says so in the publish log. Development never runs it either. Everything a
session runs gets `V64_MACHINE_PROFILE=development` (`resolveCommandEnv.js`
`sessionAppEnv`), as a host's staging gives its app; a host that builds the
machine from Machine setup and Packages gives none, so an app whose Serve
depends on machine-built tools reads it to use what its Workspace setup
installed instead.

`- Instances: up to` names, in backticks, how many identical copies of the
application a host may run at once behind one address, from 1 to 100; the
result is `instances: { max }`, 1 without the entry. An application declares
more only when no copy keeps anything a later request needs (files on its own
disk, sign-ins in memory or files, a job that must run once): such state
belongs in a declared resource. A host that runs one copy, such as a
workspace's own staging service, ignores it; a host never guesses it.

`- Production: managed by` names, in two backtick pairs, who deploys the
application's Production instead of a host's Deploy to production and the
https address where it does, such as
`- Production: managed by \`Example Console\` at \`https://console.example.com/deployments\``.
The name is 1 to 60 letters, digits, single spaces and `. & ' + ( ) _ -`,
starting with a letter or digit; the address starts with `https://`, has a
host and no user name or password, and is at most 2048 of RFC 3986's
characters, kept exactly as written. The result is `productionManagedBy:
{ name, url }`, only when the Stack says it, and outside the recipe, so the
recipe's hash and Staging are the same with or without it. The Stack line is
the one place the name and address live: a host's Production page reads them from
each inspection and links there, and the deploy engine refuses Production
naming them ([deploy engine](../deploy/deploy-engine.md), Needs). A Deployment
of the line alone runs nothing on a host, as `- Nothing.` does; beside steps,
Staging publishes as before. The entry is the whole Deployment's: under a
`### Service` heading, where `- Production: \`N\` instances` is a service's
starting count, it is refused with the fix; so is a top-level Production line of
another form. An optional line within v2: a reader without it refuses it as an
unknown entry.

`- Signed release` names, in backticks, a release and the command that builds
it, such as `- Signed release \`Control plane release\`: \`sh\` \`release/signed-release.sh\``:
Production is then one signed prebuilt release of an app a provider's machine
already runs, for a project its own Production can't build, such as a
provider's control plane. The name follows the Production line's name rule; the
command is a command as a step's is (`processArguments`), with no `{host}` or
`{port}` and setting neither a host-owned name (`APP_ENV` and the rest) nor
`V64_COMMIT`, `V64_RELEASE_DIR`, `V64_RELEASE_KEY` or `V64_RELEASE_SETTINGS`,
which a host gives it.
The result is `signedRelease: { name, argv }`, only when the Stack says it and
outside the recipe, so Staging and the recipe's hash are the same with or
without it. A Deployment of the line alone runs nothing on a host, as
`- Nothing.` does. The entry is the whole Deployment's, refused under a
`### Service` heading, twice, or beside `- Production: managed by` (Production
is deployed one way). The deploy engine's Plan refuses such a Production and its
signed release engine releases it ([deploy engine](../deploy/deploy-engine.md),
A signed release). An optional line within v2.

## Services and resources

A Deployment may describe the application's services: each kind of process it
runs, as identical instances from the one build, under a heading
`### Service \`id\`: summary` (1 to 8; an id is a lowercase letter then up to
15 lowercase letters, digits and hyphens). The entries above the first heading
are shared by every service: Workdir, Runtimes, Recreate on restore, Generated
secrets, Setup code, Packages, Kept between builds, Machine setup and the
Prepare, Build and Migrate steps (one build serves them all). Under its heading each service says
its Exposure (`public` or `internal`, exactly one public), its Serve step, Ready when and
Instances (`min` to `max`), and may say Needs at least (the smallest machine in
whole vCPUs and GiB), Production (the count Production starts with), Reached
(`any instance`, the default, or `each instance` for an internal service whose
instances are reached one by one), Reaches (a service it reaches and the setting that gets its address),
Setting (a non-secret fact of the source), its own Packages and Sandbox allows.
A top-level Serve, Ready when, Instances or Sandbox allows beside services is
refused with the fix; so are a duplicate id, no public service or two, a
Reaches to an unknown service or itself, a setting name used twice or owned by
the host (`APP_ENV`, `HOST`, `PORT`, `APP_PUBLIC_URL`, `TRUSTED_PROXIES`, any
`V64_` name), a generated secret's or the setup code's name, Reached on a public
service, and a Production count outside Instances. Each refusal names its line.

The result always carries `services`: a Deployment without headings is one
public service, `web`, made from its Serve, Ready when, Instances and Sandbox
allows, and its recipe hashes exactly as before. With headings, the top-level
fields a single-service reader uses describe the public service (its Serve
after the shared steps, its health and instances) and every service's sandbox
allowances, which one approval covers.

`### Resource \`id\`` names a resource of `## Resources` and says how
development provides it: `- Development: \`local folder\`` for a bucket the
application keeps in its own folder there, or `\`own bucket\`` (the default).
The result carries these as `deploymentResources` (named apart from the
inspection's `resources`, the Stack's `## Resources`). The inspection, which has
the Stack's resources, refuses a heading for an undeclared resource,
Development on a resource that is not a bucket, and a service's Reaches or
Setting naming a setting a resource binds.

The Deployment guidance for assistants also says where host-level preparation
beyond the package manager and Packages goes: one script per hosting environment,
`scripts/hosting/<host>.sh`, named by the `HOSTING_SCRIPT` environment variable
and run by the Prepare step, and only in an application that needs one. It
never works around Vibe64's rules: what Vibe64 provides, such as a runtime or a
sandbox allowance, is declared in the section, never installed or switched on
by the script, and a host that lacks something makes it fail with one plain
sentence.

`APP_ENV` belongs to the host: it gives every step the environment it deploys
to, `staging` or `production`. The parser refuses a step argument that sets it
(`APP_ENV=...`) and a Generated secrets or Setup code entry naming it, and
refuses `SIDE_EFFECTS`, which `APP_ENV` replaced, in the same places and as a
service's Reaches or Setting (no host gives it: a JSKIT app refuses to start
while it is set); each refusal names the fix. `STAGING_REACHES_REAL_PEOPLE` is
the host's too: a host gives it to a Staging only while the project's owner
marks that real people use it, so the same places refuse it, as do a service's
Setting and Reaches, project Env (`vibe64_env_staging_reaches_real_people_reserved`,
removal still allowed) and a Production Env entry at deploy. The Deployment
guidance asks the application to follow `APP_ENV` at run time through one
helper, never `NODE_ENV`, which only picks
optimised builds: in `development` and `test`, email, SMS, push notifications,
webhooks and connector writes are logged; in `staging`, email and SMS go only
to `STAGING_EMAIL_TO` and `STAGING_SMS_TO` (logged when unset), or to the
people they are for when the host gives `STAGING_REACHES_REAL_PEOPLE=true`, the
rest is logged and payments use the provider's sandbox; only `production` is real, and
every other environment shows a banner naming it. Prepare and Build never need
the database or another managed service, so a host may run them alone, without
those credentials, to check a revision builds.
Vibe64 itself sets no `SIDE_EFFECTS`: its own features read the `APP_ENV` of
the process that starts it, which the execution gateway never passes on to a
project's commands. Its start command (`npx vibe64`, `npm start`, `npm run
server`, all `bin/server.js`) gives an unset `APP_ENV` `production`, with
`NODE_ENV=production`; `npm run dev` and `npm run dev:example` give it
`development`. A value already set wins, so the commands of a Vibe64 session,
which carry `APP_ENV=development`, stay in development.

Genesis does not know what Deployment means. Vibe64 does not infer scripts from
the selected language or framework. The application or technology Stack owns
the scripts and checks; a project-owned section replaces a component proposal
when the real source differs.

## Implementation map

- `parseVibe64DeploymentLines()` — validates the consumer-owned section without shell evaluation.
- `vibe64DeploymentInspection()` — binds the parsed plan to the exact Stack and resource inspection.
- `exactGenesisInspection()` — rejects an unexpected generic Genesis contract identity.
