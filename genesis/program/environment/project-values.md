# Project environment

People can supply the environment values a project needs while Vibe64 and its
host provide managed system values separately.

## Sources

- `packages/vibe64-project/src/server/service.js`
- `packages/vibe64-project/src/server/projectEnvironment.js`
- `packages/vibe64-project/src/server/projectSessionEnvironment.js`
- `packages/vibe64-project/src/server/projectActions.js`
- `packages/vibe64-project/src/server/inputSchemas.js`
- `packages/vibe64-project/src/server/settingsAssistantContracts.js`
- `tests/server/vibe64SettingsActionTools.unit.test.js`
- `packages/vibe64-project/src/server/resourceEnvironment.js`
- `packages/vibe64-project/src/server/browserSuiteDatabaseEnvironment.js`
- `packages/vibe64-core/src/server/studioProjectRecords.js`
- `packages/vibe64-genesis/src/shared/resourceKinds.js`
- `tests/server/redisBucketResources.unit.test.js`
- `tests/server/secretsResource.unit.test.js`
- `packages/vibe64-project/src/server/savedEnvValues.js`
- Main: `packages/vibe64-project/src/server/projectEnvironmentFiles.js`
- `packages/vibe64-terminals/src/server/projectExecutionEnv.js`
- `packages/vibe64-terminals/src/server/agentPreviewCommand.js`
- `packages/vibe64-terminals/src/server/agentPreviewWorkerRegistry.js`
- `packages/vibe64-terminals/src/server/agentPreviewBrowserWorker.js`
- `packages/vibe64-terminals/src/server/agent/providers/claudeConversationHost.js`
- `packages/vibe64-terminals/src/server/opencodeServerProcess.js`
- `packages/vibe64-terminals/src/server/openCodeHostPreparation.js`
- `packages/vibe64-terminals/src/server/agentCommandEnvironment.js`
- `packages/vibe64-terminals/src/server/agentEnvCommand.js`
- `packages/vibe64-project/src/shared/contracts.js`
- `packages/vibe64-execution/src/server/runtime/agentEnvWrapperSource.js`
- `packages/vibe64-terminals/src/server/envScopes.js`
- `packages/vibe64-terminals/src/server/agentEnvCommandText.js`
- `packages/vibe64-terminals/src/server/agentStagingStatus.js`
- `packages/vibe64-terminals/src/server/stagingEnvironment.js`
- `packages/vibe64-terminals/src/server/productionEnvironment.js`
- `packages/vibe64-terminals/src/server/savedEnvValueLinks.js`
- `packages/vibe64-terminals/src/server/agentSessionCommand.js`
- `packages/vibe64-terminals/src/server/agentSessionStatus.js`
- `packages/vibe64-terminals/src/server/agentSessionCommandRun.js`
- `packages/vibe64-core/src/server/envUserValues.js`
- `packages/vibe64-core/src/server/runtimeConfig.js`
- `packages/vibe64-core/src/server/stateUpgrades/20261114-staging-env-scope.js`
- `src/composables/useRuntimeConfigDotenvDownload.js`
- `packages/vibe64-atomic-file/src/atomicFile.js`
- `packages/vibe64-core/src/server/atomicFile.js`
- `tests/server/atomicFile.unit.test.js`
- `tests/server/handWrittenAtomicWrites.unit.test.js`
- `tests/server/durableStateWriters.unit.test.js`
- `tests/server/durableWriteTrace.js`
- `src/components/studio/EnvPanel.vue`
- `src/composables/useVibe64ProjectEnv.js`
- `src/components/studio/vibe64-session/Vibe64ProjectOnboarding.vue`
- `src/components/studio/RuntimeConfigRecordsTable.vue`

## Public contract

Vibe64 names three environments: Development (sessions and Preview, with
Development Env), Staging (what a host publishes from the workspace, with
Staging Env) and Production (a host's separate production deploy, with
Production Env). `APP_ENV` names the one an application runs in; the
[Development Env guide](../../../docs/colleague-usage/development-env.md) holds
the table of what each sends, logs and allows.

The bound session helper's `session status --json` (`readAgentSessionStatus`) reports current environment
names and resource configuration separately from host-confirmed preparation,
plus the existing workspace preparation state, declared argv and known managed
tool entry points. It reads the exact session source through the existing broker
capability and never returns environment values, provisions resources or runs
setup. Failed declaration inspection reports unavailable rather than ready.
Unprepared providers may return derived application bindings without a database
tool reader; these are configuration evidence only. Database access rejects that
pending state before attempting a connection or falling back to application
configuration.

The environment view distinguishes editable user values from host-owned system
values. Stack defaults are editable user-owned fallbacks: a saved project value
overrides them, and deleting that override reveals the current declaration.
A platform-managed value for the same key remains protected. The view masks
secrets, supports explicit add, replace, and confirmed removal,
and applies values to session preparation, checks, launches, and agent work.
Agents store an application secret they generate (such as an application key)
by piping it to `vibe64-helper env set <scope> <KEY> --secret`, never by editing a
generated environment file, which Vibe64 rewrites from Env.
`env set` stores stdin without its one final line ending (`\n` or `\r\n`, which
`echo`, generators and heredocs add) and keeps every other character exactly,
so a key piped with `echo` is not stored with a newline that breaks it; a value
that must end with a line break is piped with two. The project's shared
`envValueWithoutFinalLineEnding` contract applies the same rule to Env's
single-line **Value** field, which a prefill link can otherwise fill with one.
Saved user values live in one private (`0600`) file per project that every
session shares: `projects/<key>/env/user-values.json` in the editor's private
state (`<systemRoot>/editor-private`, `privateProjectRoot`), which no session,
agent or Preview reads, so the editor alone reads and writes it, for the Env
page, `vibe64-helper env` and the problem report's masking alike. Editors before
1 Dec 2026 kept it in the project's runtime root, where every session writes;
`20261201-private-secret-stores` copies it in, and the old copy is never read. Saves queue per file, so concurrent saves from different
sessions keep each other's values, and each one replaces the file atomically:
an interrupted save leaves the previous values readable.
`@local/vibe64-atomic-file` is Vibe64's one temporary-file-and-rename writer,
a plain Node package with no dependency so every package uses it; Core's
`atomicFile.js` is the editor's name for it. Every file Vibe64 replaces or
creates whole goes through it (`tests/server/handWrittenAtomicWrites.unit.test.js`
refuses a file written under another name and renamed or linked into place by
hand, with a short reasoned list of renames that are no in-place write): saved
values, the generated dotenv and Git exclude projections, Preview identities,
archive bundle records and project archives, crash records, state-upgrade
files and the upgrade lock, Colleague's conversation upgrades, the file index
and source interpretations, the training course lock, Genesis's host context
registry, the deploy engine's record, the PHP recorder's module, toolchain
downloads, connected npm files, and the privileged helper's person
registrations, execution and workflow results, staging keys, sudo rules and
systemd units, so its temporary file never outlives a failed write. Each keeps
its own path, modes and durability. `writeFileAtomicSync` is the same writer
for one that cannot wait (the helper, a dying process's crash record, a check
and its write with nothing between); the preview browser's worker, a program
Vibe64 writes, embeds `writeFileAtomic`'s text. Every temporary file it makes
is named `.vibe64-write-<uuid>.tmp` beside its file; `exclusive: true` links it
into place instead of renaming it, so the write creates the file or fails with
`EEXIST` when one exists. Content is text, a Buffer or a stream, or a function
that fills the temporary file itself (a copy, a download, `tar`).
`beforePublish` checks the complete content before it is published (a
checksum, `visudo`, whether the write is still wanted): a throw fails the
write and `false` publishes nothing, leaving the file as it was.
`createDirectory: false` writes only into a folder that already exists. Writes into
a person's Git source (the editor's creates and saves, the generated dotenv, the
connections file and lock, the connected Sources file and the connected-package
files the adapters derive) go through the Project's `writeSourceFileAtomic`:
it keeps `.vibe64-write-*.tmp` in the source's own managed `.git/info/exclude`
block (`atomic write temporary`), so Save never commits one a killed write left,
and passes `removeStale`, which removes that folder's temporary files not
modified for a minute, longer than a live write holds its own. Only those
writers pay that folder listing; records written into folders that grow with
history never do. A managed exclude block already in the file is rewritten in
place, so blocks written in turn never move each other. Its writes are durable when they return: the temporary file's
data is synced to disk before the rename and its folder after it, so a power
cut leaves the previous file or the new one, never an empty one. A writer whose
record no one needs after a power cut, a session lock's owner, passes
`durable: false` and skips both syncs. The editor's
other state writers (session text and metadata, the state upgrade ledger,
Colleague and retained Claude conversations, work plans, AI connections,
account status, publishing state and keys, usage recordings, output-result
indexes) replace their files through it too.
Codex, Claude, and OpenCode session commands receive the resolved development
environment. The authenticated shell broker reads current project Env for every
command using its bound project and exact session source, then supplies it through
the execution gateway's existing project environment policy. Current project
values override the native agent's stale startup values. Read failure blocks the
command before an execution or output directory is created. This inspection does
not provision resources or mutate environment files under an active agent.
The engine's own environment, which the shell broker receives whole, reaches
the command without the session's controls and without the engine's sign-in
(`sanitizedCommandEnvironment`): Claude's `ANTHROPIC_*` (a provider key and
endpoint) and `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_*`, Codex's `CODEX_HOME`,
`VIBE64_CODEX_API_KEY`, `VIBE64_CODEX_CUSTOM_HOME` and `VIBE64_CODEX_APP_SERVER_*`;
the engine keeps them, and a project's own key of the same name comes from its
Env (`agentCommandEngineEnvironment.unit.test.js`).
Managed browser workers and Playwright commands resolve it in their
registered project's context at process startup, using the owning session source.
This read does not provision resources or project environment files. A failed
read prevents execution. Existing browser workers retain their startup values;
closing the managed browser lets the next command start it with current values.
Values remain process input rather than generated wrapper or browser metadata.
Integration setup can prefill an Env key without supplying a value. Public
values start empty and unmasked; secret entries start empty and masked.
Navigation never saves a value automatically.
Colleague shares the canonical Env read action with current project and source
authority. Its bounded result includes names, ownership, editability, secret
classification, value presence and missing status, never values or private source
paths. Missing totals include records outside the first 100 entries; truncation,
inspection warnings and unavailability prevent a claim of complete setup.
Names longer than the presentation bound also mark the result incomplete.
The returned source identifies the exact session inspected. The `staging` scope
on this project action describes project-stored configuration, not the
staging app's Staging Env. Project-stored values once saved under `prod` move
to `staging` through `20261114-staging-env-scope`, and runtime config refuses
`prod` as any unknown scope. Colleague opens the ordinary Env view for secret
entry or stored-value inspection. This metadata read neither prepares
resources nor materializes files, and an empty or complete list does not prove
application readiness.

Colleague applies explicitly requested user Env changes through the existing
save action. Its input describes a patch keyed by variable name, with literal
`value`, optional `secret` classification and explicit `remove`. Unrequested
entries and omitted secret classifications are preserved; whitespace and empty
strings remain exact. A removal request supplies the same intent as Env's
confirmation and removes only the user override, possibly exposing a default.
The shared service rejects host-owned or non-editable records, and `APP_ENV`
(`vibe64_env_app_env_reserved`: everything a session runs gets
`APP_ENV=development`, and a host gives each deployment its own; an old value
can only be removed) and `SIDE_EFFECTS` (`vibe64_env_side_effects_replaced`:
`APP_ENV` replaced it and JSKIT 0.2.84 and later refuse to start with it; the
message names the scope's Env, and an old value can only be removed), before any values
in that request are stored. Session source-work admission, reserved-key checks,
normal file projection and project refresh events remain in their existing owners.
Both read and save return metadata only to Colleague. Stored-secret reveal and
the whole-environment `.env` download stay in the existing owner-only UI flow:
both are uncached owner-only actions outside assistant discovery. The download
writes every record Env shows, with its real value, through core's shared
runtime-config dotenv serializer, grouped as the panel groups them. Saving does not restart an app, commit source
or establish readiness. A failure after persistence may leave values saved even
if projection failed; Colleague directs inspection in Env before retrying because
presence alone cannot establish exact value equality.
When Genesis declares an environment-file projection, Vibe64 writes it outside
ordinary Git tracking with restrictive permissions and preserves a pre-existing
user file before taking ownership.
Both readiness inspection and materialization reject symbolic links in projected
file paths and the local Git exclude path, including its `info` directory.

The shared value table preserves readable value and action columns in narrow
panes, scrolling within the table rather than collapsing a revealed value or
widening the page.

Execution startup explicitly prepares resources and environment files under the
session source lock, waiting up to ten seconds for a brief holder: background
workspace setup can reach this step while the request that started it is still
releasing the lock. Preview startup may reuse preparation after a read-only
check confirms that the host reports its exact resources prepared and the
declared dotenv files and local Git excludes match current values. Otherwise it
resolves the declarations again under the lock before provisioning or writing.
An unreadable resource state is not evidence that preparation can be skipped.
Preview status, assistant profile discovery, and helper
conversation cleanup resolve existing values through the inspection API; they
do not provision resources or materialize project environment files.
An explicitly unprepared host response may omit resource values during
inspection. Starter application, setup reads, and chat remain available without
inventing credentials or treating preparation as complete. Execution still
requires every declared resource value, and malformed supplied values remain
errors in either path.
Constructing a session runtime or reading session state does not resolve the
project environment. Prompt rendering and command execution resolve it when
needed and share one resolution within that runtime.

Internal setup/output callers may request `includeResourceConfiguration` from
the same environment read. Its result contains the execution environment and a
separate SHA-256 configuration fingerprint. The existing environment owner
hashes effective non-secret project values and logical resource/binding
declarations. It excludes managed session addresses/credentials and uses the
existing scoped secret classification; a masked value is never substituted as
configuration. User overrides supersede defaults. Inherited host variables and
generated launch ports/tokens are not project settings.
The fingerprint selects comparable resource observations across sessions;
changing application settings selects a new generation, while rotating a
secret or receiving a different managed resource address does not. Failed
declaration inspection returns an unavailable fingerprint, not proof of empty
configuration. An unconfigured project can still use its supplied values.
No additional inspection, provisioning, file projection or persistent store is
introduced. Ordinary environment reads retain their environment-only result.

Stack declarations are inspected only from a real baseline checkout or an
explicit session source. A catalog project's metadata namespace is not
source and is never passed to Genesis merely because no baseline checkout is
available; Env values remain usable without one. A session's source is its
clone's own root, so Genesis reads its declarations there as a directory
(`rootMode: "directory"`) without starting Git to find the worktree; a baseline
checkout is still found through Git.

Project agents receive the managed `vibe64-helper env` command. It reads configuration
metadata without exposing values and delegates explicit development mutations
to the project Env service. It is bound to the project that prepared it by that
project and the session's id, since an id is unique only in its project (two
projects' sessions started in the same second share one): a request through the
session's control socket runs in the socket's project, and closing one
project's session leaves another project's session of that id bound, its socket
open (`agentCommandProjectBinding.js`); the database and pages commands are
bound the same way. Its wrapper waits up to two minutes for the editor's
answer (`AGENT_ENV_CONTROL_TIMEOUT_MS`), since a Production change reads the
project's saved work from GitHub first; a wait that runs out says the outcome is
unknown and to check `env status` (`vibe64_agent_control_timeout`), and only a
control socket that refuses or is missing says to reconnect
(`vibe64_agent_control_unavailable`). A host may provide a Staging Env provider as the
optional `vibe64.terminals.staging-environment` capability; public/local
Vibe64 otherwise reports staging as unavailable. A host that deploys to
production may provide its Production Env as the optional
`vibe64.terminals.production-environment` capability (`readRecords`,
`setVariable`, `removeVariable`); without one, `production` writes and status say
the installation has no Production Env, and `status all` lists only development
and staging. `prod` is no scope. With one, `env set production <KEY> [--secret]
[--services=<id>,<id>]` and `env remove production <KEY>` write it and
`env status production` lists each entry's name, whether it is secret, its
services and its change since the last Deploy to production (`change`), never a
value: `env get production` and `env export production` are refused
(`vibe64_agent_env_command_production_unreadable`), so no production value comes
back to an agent. `services` is null when not given (the host keeps an entry's
own, or gives a new one to the public service). An empty Production secret is
refused (`vibe64_agent_env_command_production_secret_empty`). A change reaches
Production only when the person deploys from the host's Plan, which lists it;
every reply says so. A host may keep Production's secrets at the provider
Production runs on (the deploy engine's `secretsOf`), with no copy of its own:
its records of them carry `source: "provider"` and `setAt` (the time the
provider says the value was set), which status shows as held by the provider
with the services the host says it goes to (`--services` passed on as for a
plain entry; the deploy engine's `secretServices`), and its answer to a set or removal it made there says
`source: "provider"`, which the reply passes on as `heldBy: "provider"` ("Set
Production secret KEY at the provider: Vibe64 keeps no copy"). In every scope a value given as an argument
(`--secret=<value>`, `--value=<value>`, or after the KEY) is refused before
anything is read or written, so a value is only ever stdin and never appears in
a command line or transcript. Each operation reads only what `OPERATION_INPUTS`
(`agentEnvCommandText.js`) names: its arguments, its options and, for `set`
alone, stdin. Once the session's binding is checked (a session the command does
not serve hears only that), the one refusal every helper command uses,
`refuseUnreadFields` (`@local/vibe64-core/server/commandInput`), refuses an
option, an argument past its own or a value on stdin the operation doesn't read
(`vibe64_command_input_unread`, naming an extra argument by its count, never its
text or what follows an option's `=`), a missing or empty argument
(`vibe64_command_input_missing`) and a request field other than `args`, `stdin`
and the session's identity; each refusal names what the operation takes, exits 2
and is followed by the usage.
`env remove` of a name the scope doesn't store is refused
(`vibe64_agent_env_command_key_not_stored`) instead of answering a removal that
changed nothing. A staging or production `set` or
`remove` carries the command's `actor`, read for each command (as saved-value
links do): the person whose open request the session's AI works on
(`sessionRequestPerson.js`), never whoever's request prepared the agent. With no
request open (a session used only through its AI terminal), it is the person
who made the session, by its trusted record `created_by` (`readSessionMaker`,
never a `created_by` the session writes in its own folder), as the host
resolves them now (`terminals.resolvePerson`): the owner's own session keeps the
owner's permission and a member's session has the member's. A session with no
such record, whose maker is no longer a member, or whose last request someone
else sent has no person. The host applies that person's permission; a host
refusal reaches the agent as the host words it. The same provider's
`readStagingStatus()` answers `vibe64-helper staging status`, which the helper
dispatches to the Env command: the bound project's Staging state (shown
as published, publishing, failed, not published or offline), public
addresses, current release (id, commit, publish time, recorded Deployment
commands, the host's Serve defaults), Staging Env variable names with their
source and generated mark, and missing-value messages. The command copies only
those named fields, so a value a host might return never reaches the agent;
without a provider it says the installation does not publish projects. Its
`aiAccess` field says whether the actor's session may use staging itself,
with the host's reason when not. The provider's `readStagingValues()`
answers `vibe64-helper env get staging <KEY>` and `env export staging`
with the values the staging release runs with, secrets included, and its
`openStagingSsh()` gives the path of an ssh configuration whose
`Host staging` logs in to the staging release; both receive the actor, project
and session, so the host decides, words any refusal and records the use. Where
the provider is a host's, preparing the Env command also installs `ssh`, `scp`
and `sftp` wrappers beside it: a command line whose destination is the host
`staging` (read as OpenSSH reads its arguments: options and their values
skipped, ssh's and sftp's first operand, any scp operand naming a remote file)
first asks `vibe64-helper staging ssh-config` for that configuration
(passing its command line for the host's record) and runs the system command
with it, or stops with the host's reason; every other command line runs the
system command unchanged. The root helper's `staging-access` operation
installs the project's public key as root's own file for the staging
account, with a narrow sudo rule and a login shell, removes them again and
reads the login records; its `staging-shell` is the host SSH policy's forced
command for those logins (the account, the staging release's folder, its Env and
start script's runtimes, no root) and `staging-service` the one thing such a
login may run through sudo: its own staging service's output, state and
restart. A host that keeps saved
values provides the values linked into the Development Env as the optional
`vibe64.project.saved-env-values` capability, and the helper's `saved`, `link`
and `unlink` as the optional `vibe64.terminals.saved-env-value-links`
capability; without them Env has no linked rows and the helper reports that
the workspace offers no saved values. Mutations require an explicit scope, accept values only on
stdin, never copy values between scopes, and never reveal stored values.
Successful development Env mutations publish the shared project refresh hint,
so other tabs reread the protected project state without receiving values or
secrets over realtime.

Project onboarding uses the same read-only environment resolution and alternative
binding rules as Env to report missing variable names, including for projects
with no runnable output. Existing host values, defaults, and allowed empty values
count toward satisfaction. The setup notice links to Env and can be rechecked;
it does not provision resources, expose values, or replace the output area.
Pending host-managed resources are left to application preparation rather than
presented as credentials the person must enter.
A host that prepares the project's declared resources provides them as the
optional `vibe64.project.resource-environment` capability; without it the
project uses the person's own resources and reports their database servers.

Three resource kinds besides the databases and voice have a fixed binding
grammar, checked wherever a declaration's preferred alternative is read. A
`redis` resource binds exactly `url`, the address a Redis-compatible server
(Valkey, for example), a host's or the person's own, answers at. A `bucket` resource is S3-compatible object storage
and binds `bucket`, `region`, `endpoint`, `accessKeyId` and `secretAccessKey`,
and may bind `driver`, which receives `s3`. A `secrets` resource is a
secrets store, an OpenBao (or Vault) server, and binds `url`,
`mount`, `path`, `roleId`, `secretId`, `transitMount` and `transitKey`: the
server's address, the KV version 2 engine's mount, the application's own path
in it, its AppRole credential (`secretId` is a secret semantic,
`resourceSemanticIsSecret`), and the transit engine's mount and the
application's own derived key, which it encrypts, decrypts and rewraps with
and never exports or deletes. It may bind `caCertificate`, the PEM of the
private CA the store's TLS uses: a plain semantic (`PLAIN_RESOURCE_SEMANTICS`),
of several lines, and the one a resource is served without
(`bindingMayStayUnset`, the kind's `mayStayUnset`): a host that gives no CA
(its store on plain http) writes the name empty where the alternative allows
it empty and leaves it unset otherwise (`servedBindingValue`, which every host
path that binds a store uses, since Genesis's check before a Preview starts
counts an allowed-empty name as given only when it is set: case #219), the
alternative is satisfied without it, and Env offers its row without requiring
it. None of the three
kinds takes optional bindings; a host that provides a secrets store gives each
project and environment its own path, key and AppRole, which reach no other's,
and every environment fills the same seven names
(`docs/colleague-usage/secrets-store.md`). A database resource's optional bindings name only its test databases,
`testDatabase` bound to `TEST_DB_NAME` and `browserTestDatabase` to
`BROWSER_TEST_DB_NAME`, the names the test runners read
(`validateDatabaseTestBindings`): a project that bound `TEST_DB_NAMES` got a
test database no test opened, so any other name or semantic is refused.
A resource that binds `testDatabase` also takes, undeclared, the host's extra
test user, `testGranteeUser` and `testGranteePassword` under the fixed names
`TEST_DB_GRANTEE_USER` and `TEST_DB_GRANTEE_PASSWORD`
(`DATABASE_TEST_COMPANION_BINDINGS`, its password a secret), where a host
gives them: a login with no privileges until the project's tests grant it some
on their own test databases. A browser suite gets neither
(`browserSuiteDatabaseEnvironment` empties them). A project's development
database name may not be saved starting `v64t_` or `v64b_`
(`developmentDatabaseNameFromInput` in `studioProjectRecords.js`,
`vibe64_development_database_name_reserved`), whatever a save's options, and
whether the person or a host's `developmentDatabaseNameForProject` gave it:
those names are kept for test databases, which a host may grant together with
every name past them (`<name>_…`). A record that already holds one is still
read as it is (`storedProjectMetadata`), so the catalogue lists every project;
sharing that project's database (`projectDevelopmentDatabase.js`) keeps the
name without saving it again, and a host refuses the name when it provisions
it.
`resourceDeclarationDiagnostics` names each missing and each unknown
semantic, so a host can refuse a declaration in the person's words before it
provisions anything, and `preferredAlternative` gives a host a declaration's
one preferred alternative, its bindings checked the same way, so a host that
makes a resource for a separate deployment of its own sets exactly the names
the application reads. In development and in a workspace's own release a
bucket is always the person's own: a host's answer for one is refused, the
resource environment boundary leaves it to the person's Env, and
`bucketDeclarations` gives a host the exact names to ask for, with which may
stay empty and which are secret. Development never asks for a
bucket's settings (`resourceRequiredInDevelopment`): Env lists no rows for
them, onboarding and session status do not count them as missing, Preview and
every other Output start without them, and without them the application uses
its own default storage, usually its own disk. A person who wants a development
bucket adds the same names to Development Env. That rule has one owner,
`@local/vibe64-genesis/shared/resourceKinds` (`BUCKET_RESOURCE_KIND`,
`resourceKindIsPersonSupplied`, `resourceRequiredInDevelopment`), below both
the project's Env (`resourceEnvironment.js` re-exports it for its callers) and
the Outputs inspection, which reads Genesis's own resource diagnostics: Genesis
counts every declared resource as required, a bucket too.
