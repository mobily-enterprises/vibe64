# Development credentials for agents and browsers

An installed Elastic Beanstalk runtime uses ID `awsebcli` and command `eb` in
coding and terminal execution. Its installation and AWS credential policy belong
to the host; standalone Vibe64 does not install that CLI or configure credentials
automatically. Use the host's setup instructions when it provides a managed EB
launcher. Development Env reaches it through the same command environment as
other project tools.

Open the project's **Development Env** (Dashboard > **Dev Env**). Enter the variable name
and value; **Secret** is ticked from the start, so the value stays hidden: untick
it for a plain setting. Then choose **Add** or **Replace value**, which reads
**Adding…** or **Replacing…** while it saves. Each saved value is one row; its
**Edit** opens a field on that row, with **Save** and **Cancel** (Escape also
cancels), and **Remove** removes it. Choosing a row's name copies it: the row
says **Copied** for a moment, or, when the browser refuses, shows the name to
select and copy by hand.
Stack defaults are editable fallbacks: saving one creates a project override,
and removing that override reveals the current declared default again. Defaults
are user-owned in Env; platform-injected runtime values remain system-owned and
non-editable, even when Stack declares the same name. Reserved Vibe64-prefixed
names require a Stack declaration before a user can supply them. When a Stack
resource, such as a starter's database, is not yet configured, its bindings that
have a default keep their default row; only the values without one, for example
`DB_PASSWORD`, appear as empty rows to fill, and the setup message lists them
as missing.

Two more resource kinds can appear in a Stack. A **Redis** resource (kind
`redis`) is the address the app's servers share live updates through, such as
`REALTIME_REDIS_URL`; on your own computer you run a Redis-compatible server
yourself, such as Valkey, and enter its address in that row, just as for a
database. A **bucket** (kind `bucket`) is
object storage you hold with an S3-compatible provider. Development never asks
for a bucket's settings: no rows appear for it, the setup message does not list
them, Preview starts without them, and the app keeps its files in its own
default storage, usually its own disk. To try your real bucket in development, add the same names yourself (for
a JSKIT app `JSKIT_STORAGE_DRIVER` set to `s3`, plus `JSKIT_STORAGE_S3_BUCKET`,
`JSKIT_STORAGE_S3_REGION`, `JSKIT_STORAGE_S3_ENDPOINT`,
`JSKIT_STORAGE_S3_ACCESS_KEY_ID` and `JSKIT_STORAGE_S3_SECRET_ACCESS_KEY`, the
last as **Secret**). A **secrets store** (kind `secrets`) is an OpenBao (or
Vault) server's address, its KV engine's mount, the app's own path in it, its
AppRole role id and secret id, and its transit engine's mount and own key,
such as `SECRETS_URL`, `SECRETS_MOUNT`, `SECRETS_PATH`, `SECRETS_ROLE_ID`,
`SECRETS_SECRET_ID`, `SECRETS_TRANSIT_MOUNT` and `SECRETS_TRANSIT_KEY`, and,
when the Stack binds it, the certificate of the private CA its TLS uses (such
as `SECRETS_CA_CERTIFICATE`, several lines, not a secret), which Env offers but
never waits for; on your own computer you run a development OpenBao yourself
and enter its seven values,
the secret id as **Secret** ([A secrets store for your app](secrets-store.md)
says how). A Stack whose Redis, bucket or secrets store declaration names the
wrong values is refused with a message naming each one; ask the coding agent to fix
the Stack's Resources. Colleague can explain this and open Env; it never
receives the values.

**Download .env**, beside **Refresh** at the top of **Development Env**, saves
every Development value, secrets included, as one plain file named
`<project>-development.env`. It starts with comments naming the project, the
environment and the download time, then lists **User values** (including linked
rows) and **System values** as `KEY=value` lines; a variable without a value is
written `KEY=`. Simple values stay bare and others are single-quoted, so `$`,
`"` and `\` stay literal. A value with `'` or a line break is double-quoted,
with `\n` for each break, when it holds no `"`, `\` or `$`; a line break with
one of those (and no `'`) stays single-quoted across lines. npm `dotenv`,
Node's `--env-file` and Docker Compose read all of these back exactly. Any
other value (`'` with `"`, `\` or `$`, or one ending with `\`) gets the quotes
`dotenv` and Node keep literally, under a comment saying that Docker Compose
reads it otherwise; one holding `'`, `` ` `` and `"` or `\`, or a carriage
return (a value pasted with Windows line ends), is written `KEY=` under a
comment asking you to set it by hand.
Only the Vibe64 owner can download, and the button shows its progress while the
file is prepared; a refusal or failure appears above the list. That keeps the
download, and revealing a secret on this page, the owner's; it does not keep
the values from team members: every session of the project, a member's and its
AI included, gets every Development value, secrets and linked values included,
in its commands' environment and in the session's generated env file (`.env`),
which the member can open in the session's files. The file holds
real secrets: keep it private and never paste it into chat. Colleague cannot
download it or read its values; it opens Env so the person can.

Saved development values are available to the coding agent, its managed browser,
and managed Playwright commands. For an authorized external site, tell the coding
agent which variable names contain its URL and credentials. Values need not be
pasted into chat or copied into source. Presence in Env confirms configuration,
not a successful login. Because the coding agent receives every Development
value, use test credentials there (for example Stripe test or restricted keys);
live credentials do not belong in Development Env.

A private value only the coding agent needs for its own work, not one the
application reads, such as a password for a tool it runs, it asks for on the
session's card instead of in the chat: see
[Private values a session asks for](secret-questions.md). Colleague, and an
agent connected through MCP, ask for a secret Development Env, Staging Env or
Production value on a secure card, never in a chat, and Colleague's Env tool
refuses a secret value: see
[Secrets an assistant asks you for](secure-requests.md).

When the application needs a generated secret, such as an application key, the
coding agent generates it with the framework's own command and stores it as a
**Secret** Development value through `vibe64-helper env set`. It never writes the
value into a generated `.env` file: Vibe64 rewrites that file from Env, so an
edit there would be lost. The key then appears in **Development Env** with its
value hidden.
`vibe64-helper env set`, in Development and Staging alike, stores what is
piped to it without its one final line break, the one `echo` or a generator
such as `openssl rand` prints, so `echo "$KEY" |` stores exactly the key. Every
other character, spaces included, is kept; a value that must end with a line
break is piped with two. Env's **Value** field holds one line and drops a final
line break the same way.

When the host offers saved values, `vibe64-helper env saved` lists their names,
descriptions and fields, never their values. To use one, link it to the
variable the application already reads (`vibe64-helper env link development
STRIPE_SECRET_KEY <id> apiKey`) instead of asking the person to paste a key.
A linked row is not editable; `vibe64-helper env unlink` returns it to an
ordinary empty row. Env shows a linked row as one line with a link icon and
the host's provenance label; on a phone each variable becomes a small card. A
managed resource of the same name still wins.

An application whose first account becomes its owner can name, in its Stack's
`## Deployment`, the Staging Env variable holding the one-time code that first
registration needs (``- Setup code: `NAME` ``). A host that publishes projects
generates that code and shows it to the project owner alone; the Staging
status lists the name, never the code, so the coding agent sends the person to
the host's page that publishes to Staging for it.

Where the host deploys projects to production, the coding agent can also add
or change the project's **Production Env**, the settings Production uses, but
never read a value of it back. A secret it generates goes in through a pipe,
so the value never appears in the chat or a command line:

```sh
openssl rand -hex 32 | vibe64-helper env set production APP_KEY --secret
```

A plain setting is piped the same way; `--services=web,worker` names the
services of `genesis/stack.md` that get it (a new setting otherwise goes to the
public service, and one already there keeps its services).
`vibe64-helper env remove production <KEY>` removes one, and
`vibe64-helper env status production` lists the names, which are secret, their
services and what changed since the last Deploy to production, never a value.
`env get production` and `env export production` are refused, as is a value
given as an argument instead of on stdin. In every scope, an option, argument
or stdin an `env` operation doesn't read is refused, and so is a missing
argument and `env remove` of a name the Env doesn't store: the refusal names
what the operation takes and nothing changes, so a misspelt option or name is
never answered as done. Nothing reaches Production until the
person deploys: the host's Plan lists each change first, and the person can
discard it there. A credential the person holds, such as a payment provider's
live key, never goes through the chat: the agent names it, and the person types
it into the Production Env form on the host's Production page. The host decides who
may change the Production Env (the people who may deploy); when it refuses, the
agent reports its message instead of retrying. Colleague can explain this but
does not change the Production Env.

A host may keep Production's secrets at the provider Production runs on
instead, keeping no copy of its own. The same `env set production <KEY>
--secret` then sends the value straight to the provider ("Set Production secret
APP_KEY at the provider: Vibe64 keeps no copy"), `env status production` lists
the secret as held by the provider with the time it was set and its services,
and `env remove production <KEY>` removes it there. Such a secret goes to the
services the host keeps for it: those `--services` names where the host takes
them for a secret, else those the person chooses on the host's Production page (a
new one otherwise goes to the public service), and to each service the Stack
declares it secret on. A generated secret goes to every service and the setup
code to the public one alone, whatever the host keeps for them. A
Deploy to production makes the Stack's generated secrets there once, gives each
service references to its own secrets as the provider holds them when it
starts, never a value and never another service's, and stops before changing
anything when a setting a service needs is given to it neither by the
Production Env nor by the provider, naming each with the services that lack it
("Set these first: SMTP_PASSWORD (for web)."), or when a secret's services name
one `genesis/stack.md` no longer has. A secret set between Deploys reaches
Production at the next Deploy, unless the host says a Production takes a secret
at once. Showing a value is the host's to allow, and it may require the person
present.

When the host publishes projects, `vibe64-helper staging status` shows the
coding agent the session project's Staging: whether it is published, its
public addresses, the current release with its commit, publish time and recorded
Deployment commands, its Staging Env variable names with their source, and what
is missing before the next publish, and whether the session may use staging
itself. It never shows a value and changes nothing. Where the installation does
not publish projects it says so. Changing a Staging Env value from a session is
the host's decision for the person whose session it is; when the host refuses,
the agent reports the host's message instead of retrying.

Where the host offers it and allows the session, the coding agent can also work
on staging itself, to find out what is wrong there:

- `ssh staging` logs in to the staging host as the staging release's own
  staging account, in its folder, with the Env it runs with (its database
  connection included) and its temporary folder (`TMPDIR`), the app's own,
  where programs may start, as the service has. `scp`, `sftp` and `rsync` reach `staging:<path>` the
  same way. Inside, `staging-logs [--lines <n>] [--since <time>]`,
  `staging-status` and `staging-restart` read or restart the app's own
  service (of a release with several services, the public one's; the login
  takes that one's Env too); when the host cannot read the service's
  journal, they say so instead of showing output. `staging-enter [command]`
  runs the command, or a shell, where
  that running service runs: the files it sees, its own mounts included (its
  private `/tmp`, a FUSE volume it mounted), which the login itself does not
  see. It is not root and has no general sudo, since the host may also run
  Vibe64 and other projects.
- `vibe64-helper env get staging <KEY>` prints one value the staging release
  runs with, secrets included, and `vibe64-helper env export staging` prints
  them all as shell `export` lines.

The host records each value read and each login's start and end. Each login
also reports the commands it runs, word for word, so secrets belong in Env,
never on a command line. Where the host does not allow the session, both say
why and do nothing. The command's own help asks the agent to
read first (logs, status, read-only commands), to back up before changing data
or files and to say what will change, since staging may hold real people's
data, and to keep staging values out of source, messages and summaries.
Local Vibe64 publishes nothing, so it has no staging to reach.

Each managed shell command reads current Development Env, so the coding agent's
next command receives added or changed values without restarting its conversation.
The agent can use ordinary application commands; it does not need to copy managed
credentials into source or write environment-injection code. An environment-read
failure blocks that command and should be reported for investigation. Provisioning
a newly declared resource and running application migrations remain preparation
steps; configured names alone do not prove either has completed.

A framework mode such as `NODE_ENV` comes only from the project: a Development
Env value (or its Stack default), a launch's own settings, or the command itself
(`NODE_ENV=test npm test`). Vibe64 never passes on the mode it runs in itself, so
Workspace setup installs development dependencies, and terminals, tests and
agent commands run without `NODE_ENV` unless the project sets it. Preview starts
with `NODE_ENV=development`, which a Development Env value or the launch's own
settings may change. Staging's mode belongs on the Stack's Deployment Serve
step. Colleague can explain this and open Env.

Nor do Vibe64's own sign-in settings reach a session. Vibe64 is itself a JSKIT
application, and every setting it was started with whose name begins `AUTH_`
(a host's one-time pass sign-in to Vibe64, for one) stays with it: Preview,
Workspace setup, terminals, tests and agent commands get only the project's own
`AUTH_*` values, from Development Env (or its Stack default), a launch's own
settings or the command itself, and Staging gets only its Staging Env's. A
project that took an `AUTH_*` value from the shell Vibe64 was started in adds
it to Development Env instead. Colleague can explain this and open Env.

Nor does Vibe64's own address: the `HOST` and `PORT` it listens on (and its
`TRUSTED_PROXIES`, `MOBILYNET_EDGE_ADDRESSES`, `SERVER_SURFACE` and
`JSKIT_SERVER_SURFACE`, and `JSKIT_BROWSER_TEST_SERVER` when Vibe64 itself runs
as a browser test server) never reach a terminal, test or agent command, so a
project's dev server never tries Vibe64's own port. Preview gives the application its own address; a project that needs
a fixed `PORT` in its terminals sets it in Development Env. On a host that runs
Vibe64 as its own service and people's commands as those people, nothing else
of Vibe64's own environment reaches a session either
(its database, keys, settings and public addresses): only language and time,
the host's proxies and certificates, its temporary folder, Genesis's parsers,
PHP's scan folder and the workspace's name. A Preview also gets the public
addresses, since it may be a Vibe64 editor itself. Anything else a project
needs comes from its Development Env. Colleague can explain this and open Env.

`APP_ENV` says where the application runs, and Vibe64 sets it: everything a
session runs (Preview, terminals, tests and agent commands) gets
`APP_ENV=development`, whatever the project's own Env or launch says. An
application that follows the Stack's Deployment contract
(`vibe64-helper spec deployment`) then sends no email, SMS, push notification,
webhook or connector write from there, writes each to its log, uses its
payment provider's sandbox and shows a banner naming the environment. A test
command sets `APP_ENV=test` itself. Env cannot hold `APP_ENV`: saving it is
refused with the reason, and a value saved before can only be removed. Nor can
it hold `SIDE_EFFECTS`, which `APP_ENV` replaced: an application on JSKIT
0.2.84 or later refuses to start while it is set, so Preview would not start.
Saving it is refused with "SIDE_EFFECTS was replaced by APP_ENV; remove it from
Development Env.", and a value saved before can only be removed: choose
**Remove** on its row, or ask the coding agent to run `vibe64-helper env remove
development SIDE_EFFECTS`. A host
that publishes projects gives Staging `APP_ENV=staging`, where email and SMS go
only to `STAGING_EMAIL_TO` and `STAGING_SMS_TO`. A host may also let the
project's owner mark that real people use a Staging, while the project has no
Production; it then gives that Staging `STAGING_REACHES_REAL_PEOPLE=true`, and
its email and SMS go to the people they are for. Only the host gives it: Env
refuses it, with "STAGING_REACHES_REAL_PEOPLE is not an Env value: a host gives
it to a Staging only while the project's owner marks that real people use that
Staging.", a value saved before can only be removed, and a Deployment step,
Generated secret, Setup code or a service's Setting or Reaches cannot name it.
An application on JSKIT refuses to start with it anywhere but Staging.
Colleague can explain this.

The three environments, as Colleague explains them:

|  | Development | Staging | Production |
|---|---|---|---|
| What | sessions, Preview and a developer's own machine | what a host publishes from the workspace, to check it outside development | a separate production deploy that a host offers |
| `APP_ENV` | `development` (`test` in automated test runs) | `staging` | `production` |
| `NODE_ENV` | `development` in Preview | `production` | `production` |
| Settings | Development Env | Staging Env | Production Env |
| Databases | development | staging | production |
| Email and SMS | logged, not sent | sent only to `STAGING_EMAIL_TO` and `STAGING_SMS_TO`; logged when unset; sent to the people they are for when real people use it (`STAGING_REACHES_REAL_PEOPLE=true`, which only the host gives) | sent |
| Push notifications, webhooks, connector writes | logged | logged | real |
| Payments | the provider's sandbox | the provider's sandbox | live |
| Banner on every page | "Development" | "Staging" ("Staging · real people" when real people use it) | none |
| Development shortcuts (development sign-in, relaxed cookies, test databases) | allowed | refused | refused |

For a long-running shell task, the coding agent can request its native tool's
background mode and timeout. Binding the command to the Vibe64 session preserves
those settings; the coding tool still applies its own supported limits. This is
not a promise that the process survives a workspace restart. Use the project's
declared managed outputs/services for persistent application servers. If a task
unexpectedly runs in the foreground or times out, report its requested settings
and returned task ID rather than starting a duplicate or detaching another copy.
On a managed host, nothing a command leaves running outlives it: whatever it
started in the background without waiting for it (`&`, `nohup`, `setsid`,
`disown`, `screen -dm`) stops when the command ends, so a test suite detached
that way stops at once. Work the coding tool keeps in its own background mode
is unaffected. The same holds for a Preview's servers: whatever one leaves
running when its first process ends stops with it, so a Preview's start command
keeps its server in the foreground. Each command, terminal, Preview and coding
agent also sees and signals only its own processes there: `ps`, `top`, `kill`
and `/proc` in a terminal or an agent's command list that command's processes
alone, never another session's, Preview's or command's, so a server Preview
runs is restarted or stopped with Preview's own controls (or
`vibe64-helper preview restart --wait`), never by its pid. Nor can a command
gain privileges there: it runs with no new
privileges, so `sudo` and every other setuid program refuse inside it, and a
system program the project needs is one the host's administrator adds, never
one a command installs with `sudo`. For the same reason a FUSE mount (`sshfs`,
`rclone mount`) in a session, Preview or job can't go through the setuid
`fusermount3`: mount it, and run what uses it, inside a user namespace of its
own (`unshare -rm`), and run an AppImage with `--appimage-extract-and-run`.

The coding agent can read `vibe64-helper session status --json` for current
resource readiness, environment names, declared Workspace setup commands and
managed tool entry points. This read exposes no environment values and starts
no preparation. Repeat it after changing resource declarations. A
`not-prepared` resource requires Workspace setup; it is not a request to invent
credentials. Starting Preview (`vibe64-helper preview ensure --wait`) prepares
the workspace, so the agent rereads the status before reporting preparation. In
the session chat, **Prepare workspace** or **Retry** on a failed preparation
does the same once the assistant has finished. A failed setup is never reused:
a deliberate Preview start, **Retry setup** in the Preview pane or
`vibe64-helper session setup retry` runs it again. Adding a resource
requires preparation even if the dependency-install command has not changed.
An earlier successful preparation does not cover a changed setup recipe or newly
unprepared resources. Preparation retry checks the current requirements before
starting; the session's other work must finish first.
Colleague can inspect preparation and retry it through its existing session
actions when asked; it does not run these shell helpers itself.

The same status names the session's repository commands under `tools`:
`vibe64-helper session update` runs this session's **Update this session
(rebase)**, and `vibe64-helper session save` runs its **Save**, for Main chat's
agent while **Automatically save changes** is on; elsewhere it refuses and says
why. See [The session's AI updates the session itself](ai-save-and-update.md#the-sessions-ai-updates-the-session-itself)
and [The session's AI saves its finished stages](ai-save-and-update.md#the-sessions-ai-saves-its-finished-stages).

For a reference application that must remain warm between tests, ask the coding
agent to declare a **per-session supporting service** in the project's Stack.
Starting that session's declared output starts its service; later test runs reuse
it. Each session needs its own endpoint and readiness check. **Stop preview**
stops the displayed app, not these supporting services. Archiving/closing the
session stops its supporting instances, and closing the project stops all of them.
The project command remains responsible for endpoint selection and clean shutdown.
Development Env values are shared across the project, so setting a port there does
not give different sessions different ports. Colleague can explain this and offer
to ask the coding agent to configure it; it cannot run a shell command itself.

Long-running processes retain their startup values. After changing credentials, ask the
coding agent to close its managed browser with `vibe64-helper preview browser
close` before retrying; its next browser command starts a fresh process with the
current values and keeps that browser's login; `vibe64-helper preview browser
reset` ends the login too. Each new
Playwright command reads current values. Saving Env does not restart applications
or existing agent processes.

Colleague can inspect names, whether values are configured, and who owns them.
It opens Env for secret entry or inspection and can ask a coding agent to perform
the authorized browser work. Colleague does not receive stored secret values.
If a configured value is absent in a newly started process, report the affected
command and variable name for investigation; do not ask the person to paste the
secret into chat or assume that their external account is broken.
