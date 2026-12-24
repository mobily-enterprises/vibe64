# Prepare a session after updating its source

**Workspace preparation required** means the session needs its declared setup
steps run against the updated source. It is a neutral notice, not a failed run.
For a Node project this can include installing dependencies, but the actual
steps come from the project's setup contract.

It also appears, once, when the session's installed packages lack an Agent
Skill its Genesis needs; the chat explains which. If preparing the workspace
installs the same older packages again, select **Update this session** to take
the project's newer ones; Vibe64 does not ask for preparation again for the same
missing skill.

Select **Prepare workspace**. The notice shows progress while those steps run.
Use **Expand** to inspect output, or **Dismiss** to hide an inactive notice.
Preparation does not save or push the project.

When preparation finishes while the session's Preview is running, after Update
or any other run, Vibe64 restarts the Preview by itself so the app never keeps a
build made while the steps were reinstalling its dependencies. If preparation
failed or the restart is refused, Preview stops instead and says why; fix that,
then use **Start preview**. A Preview you stopped stays stopped.

To rerun preparation after success, select **Prepare workspace** (the wrench)
in the session header. It is the first header action to move into **Session
actions** (three dots) when the chat is narrow; select it there instead. This stays available after dismissing the
preparation notice. It runs the complete current recipe, including declared
database steps and connected-source Prepare/Verify commands. It is unavailable
while another assistant or repository operation is active, or for archived sessions.

A new session with connected repositories starts preparation automatically. Its
first step, **Preparing connected repositories**, makes this session's missing
copies of them, one output line per repository, then **Checking connected
repositories** checks them. It never fetches or replaces a copy it already has.
It copies with the session's GitHub account, also when it starts on its own
after Update, an AI turn or a Preview start. A session with no GitHub account
yet, whose preparation nobody started, copies with the account of the person
who created it, which becomes the session's. Only when the session records no
creator, or the creator's account is no longer on this workspace, does it show
**Workspace preparation required** with `Select Prepare workspace to copy this
session's connected repositories with your GitHub account.` instead of a
failure; **Prepare workspace** then copies them with yours.
If one fails, the notice reads **Prepare connected repositories** with the
reason, and the output keeps it after the earlier output; copies already made are kept and **Retry** does
not copy them again. Each retry starts its own lines in the output, so an earlier
failure is never shown as its progress. Since no step ran, a wait there forgets
nothing earlier preparations prepared: once the copies are ready, a preparation
that started on its own still skips what is unchanged. A failure there keeps
only the record of each step: the next preparation skips a step that names the
files it reads while they are unchanged, and runs the others again. The same
wait or failure met again adds nothing to the output. See
[Work in connected repositories](connected-repositories.md#prepare-workspace-makes-the-missing-copies).

A successful result records the previous recipe execution. It does not prove
that custom compiled outputs still match later source or script edits. Rerun
preparation explicitly after those edits when the project needs rebuilt outputs;
Vibe64 does not automatically rebuild custom connections.

An actual failed command or failure to start preparation still displays an error
and its diagnostic. A step that ran past its 15-minute limit, or that the
computer stopped, says so first, for example
`Install dependencies timed out after 15 minutes.` or
`Install dependencies ended by SIGKILL.`, followed by what it printed; a warning
it printed before is not why it stopped. Use the available retry or **Fix it with AI** action to deal
with that failure; do not assume a required preparation step has already failed.
**Fix it with AI** opens the [AI task window](ai-tasks.md): the AI repairs the
workspace, then Vibe64 runs preparation itself and the fix is **Done** only when
it succeeds. A failure goes back to the same conversation. Cancelling the fix
while that preparation runs stops its running step; the card then reports the
preparation as cancelled, and the next preparation runs every step again.

## Preparation runs once per source

A successful preparation remembers the exact source it prepared: the session's
commit and uncommitted changes, each connected repository's commit and
uncommitted changes, and the setup recipe (files Git ignores, such as installed
dependencies, are not part of it). After **Update this session**, preparation
runs only when one of these differs from what the last successful preparation
prepared. An Update that brought nothing in, or whose changes were undone, says
`This source is already prepared, so no step runs again.` in the preparation
output and runs no step. A failed or cancelled preparation is never remembered,
so the next one runs every step. **Prepare workspace** and **Retry** always run
every step. A session prepared before this behaviour runs its steps after its
next Update, as before, and is remembered from then on.

When the source did change, a step that names the files it reads runs only when
those files changed since it last succeeded. In `genesis/stack.md` such a step
lists them after `from`, for example
``- Prepare `Install dependencies` from `package.json` `package-lock.json` with `nodejs`: `npm` `ci` ``.
After an Update that changed only documentation, that step adds
`[Install dependencies] Skipped: what it reads and runs is unchanged since it last succeeded.`
to the preparation output and installs nothing. A step can name a connected
repository's files too, where the session keeps its copy beside the source, for
example ``from `../connected/library/package.json` `../connected/library/package-lock.json` ``:
it installs that copy's dependencies again only when they changed. A changed file it names, a
changed command, new or recreated databases, or a failure of that step the last
time runs it again. Preparation and the AI's own commands never run at once in
the session's folder: a command the AI starts while preparation runs (its own
`npm install`, say) waits until the preparation ends, then runs, so neither
install reads files the other is rewriting. A step without `from` runs every time, as before. Genesis's
Stack technologies propose `from` for their install and database steps; a
project's existing `genesis/stack.md` keeps its steps as written until the
project's coding assistant or the person adds it. To run every step anyway,
select **Prepare workspace**. Colleague can explain a skipped step from the
preparation output; editing `genesis/stack.md` belongs to the coding assistant
or the person.

One preparation runs at a time in a session, whichever starts it. A Preview
start in another tab, or the end of an assistant turn, waits for the running
preparation instead of starting another; a session that is already prepared
starts its Preview without waiting for anything else. While a Preview start
waits for preparation, or for the project's services to start, Preview's
status, **Open**, the identity switch and **Stop** still answer at once; a
**Stop** then means Preview does not start, and **Start preview** runs it
again.

A Main chat message sent while the workspace is being prepared (after a
restart, for example) is kept and sent by itself once preparation ends: it
shows as pending with **Waiting for the workspace preparation to finish**, then
**Waiting for the assistant to start**, and never needs sending again. An
owner's **Approve** while preparation runs answers at once too; the approved
message shows as sending until it reaches the assistant. If Vibe64 restarts
before the message is sent, the message says so and **Retry** sends it.

**Update this session** started while preparation runs waits for it: Update's
progress says, for example,
`The workspace is being prepared (Install dependencies); waiting for it to finish.`
and continues by itself once preparation ends. An AI task's **Cancel** ends that
wait and leaves the session unchanged. If preparation is still running after 20
minutes, Update stops with
`The workspace is being prepared (Install dependencies). Try again when it finishes.`

When another operation briefly holds the session, the refusal names it, for
example `The workspace is being prepared. Try again when it is ready.`,
`This session is being updated. Try again when Update finishes.` or
`This session is being saved. Try again when Save finishes.` Try again when that
operation ends; nothing has changed. Colleague can explain these messages and
the current preparation result; starting preparation again needs the person's
request.

## A step that prepares the database

Write a step that prepares the development database (its migrations or seed
data) as `Prepare database`, for example
``- Prepare database `Prepare development database` with `nodejs`: `npm` `run` `db:prepare` ``.
A session's preparation runs it with the other steps. Staging never runs it:
Staging's database comes from your Stack's `## Staging data` and the
Deployment's Migrate, so development's migrations and seed data never reach
it, and Staging's build check, which has no database, never needs one.

## A setup cache that lasts

Every Workspace setup step gets `VIBE64_SETUP_CACHE_DIR`, a folder of this
project's own that outlives the working copy and every Staging release, on a
filesystem where programs may run. In a session it is the project's
`setup-cache` folder beside its sessions, made when a preparation first needs
it and shared by every session of the project; on Staging it is the project's
own `cache` folder beside its Staging account's home, and Prepare and Build
get it too. So a session's preparation and every Staging publish can reuse
what an earlier one downloaded or built instead of doing it again.

A step may keep downloads, package-manager caches (npm, composer, pip,
cargo…) and built tools there, keyed by their exact versions or input hashes;
it must check what it finds before using it, write each entry atomically, and
work when the folder is empty: Vibe64 may empty it between runs, never during
one. Never keep secrets or project data in it; a project archive leaves it
out. A release must not depend on it at run time: link or copy what it needs
into the working copy.

Steps run without a shell, so a script of the project's that a step runs sets
each tool's own setting from it, for example:

- npm: `npm_config_cache=$VIBE64_SETUP_CACHE_DIR/npm` (`npm ci` still checks
  every package against the lockfile's integrity).
- Composer: `COMPOSER_CACHE_DIR=$VIBE64_SETUP_CACHE_DIR/composer`.
- pip: `PIP_CACHE_DIR=$VIBE64_SETUP_CACHE_DIR/pip`.
- Cargo: `CARGO_HOME=$VIBE64_SETUP_CACHE_DIR/cargo`.
- A downloaded or built tool:
  `$VIBE64_SETUP_CACHE_DIR/tools/<name>-<sha256 of its inputs>`, built in a
  temporary folder beside it and renamed into place, then linked or copied
  into the working copy.

A program the project's commands or tests need that the machines running them
lack (a command-line tool such as OpenBao's `bao`, a sandbox runtime) is the
project's to install in its Workspace setup, as a downloaded tool above: one
pinned version, checked against its published SHA-256 before use. Workspace
setup runs wherever the session's commands and checks run, so every one of them
then has it, and a test that needs it never has to skip. Only a general system
tool any project's runs could need is the host's to provide: report that one to
the host rather than installing it.

`vibe64-helper spec workspace-setup` (`npx vibe64 spec workspace-setup`
outside a session) prints the contract. Colleague can explain it; changing the
project's steps or scripts belongs to the coding assistant or the person.

## Retrying a failed setup

Only a successful setup is reused. A failed one is never treated as done:
starting Preview yourself (**Start preview**, or the assistant's
`vibe64-helper preview ensure`/`restart`) runs the complete declared setup again
once, and only a success lets Preview start. An automatic Preview start, the end
of an assistant turn or a source update do not rerun a failure on their own.
While setup has failed, the Preview pane shows its diagnostic with **Retry
setup**, which does the same; **Retry** on the failed preparation card and
**Prepare workspace** in the session header also rerun it. The coding assistant
can run `vibe64-helper session setup retry`; it returns once preparation starts,
and `vibe64-helper session status --json` reports the result.

A long failure keeps its opening lines and its end, joined by `[…]`; **Expand**
on the preparation card shows the whole output.

### Database migrations from another session

When the project uses **One database shared by this project** (Project
settings), every session prepares the same development database. If another
session has already applied migrations that this session's branch does not
contain yet, database preparation can fail with the migration tool's own
message, for example Knex's "The migration directory is corrupt, the following
files are missing: …". The database is not damaged: it is ahead of this branch.
Update the session's branch (for example, bring in the main branch that holds
those migrations), then retry setup. A database per session avoids this.

Colleague can explain the notice and, when explicitly asked, use the session's
authorized workspace-preparation operation. It should inspect the current
result before saying preparation succeeded.

## Missing project-owned Stack sections

**Project setup needs attention** can report a missing section such as
`## Connected development` after the installed Stack catalog changes. This is
a declaration problem; repeatedly retrying dependency installation will not
repair it.

For an older Genesis project format, follow the diagnostic's `genesis migrate`
instruction first. If the missing-section diagnostic remains after migration,
explicitly reconcile the selected component as described below. A format upgrade
does not necessarily add newer catalog proposals, and migration on a
current-format project does not add them. Use **Fix it with AI** or ask your
coding assistant to inspect
`genesis/stack.md` and reconcile the missing section with the actual application.
If `nodejs` is already listed under **Components**, the existing explicit repair
is `genesis stack add nodejs`, with the `genesis` command Vibe64 provides; a
project never needs to list `genesis-compiler` for it.
Do not select Node or another technology merely to dismiss a warning.

The command preserves existing complete project sections and adds missing
proposals. Review its returned preparation instructions and the source diff;
keep the application's real setup, launch and database commands. Node's default
`Connected development` declaration selects `npm` treatment only; it adds no
connected repositories and performs no dependency installation by itself.

Vibe64 also checks setup again each time you choose **Preview** (on a phone,
**Go to preview**), so the warning always shows the current setup, even after a
quick trip to the Dashboard and back.

After a manual repair, select **Recheck setup**; a **Fix it with AI** task on the
warning rechecks setup itself and is **Done** only once it no longer needs
attention (see [AI tasks](ai-tasks.md)). If workspace
preparation is still required, **Prepare workspace** or **Retry** runs the
declared recipe; inspect it before rerunning database or installation steps.
The same recovery applies on desktop and mobile. Colleague can explain the
warning and offer the supported repair flow; source edits and terminal commands
belong to the coding assistant or the person, not Colleague.

## Project setup waits for Update

When the session's Update has failed, is running or is waiting (the project's
main has newer saved versions), **Project setup needs attention** shows why, for
example *This session's Update needs repair first*. It does not offer
**Fix it with AI** for setup, and workspace preparation's **Fix it with AI** is
unavailable. Setup is often blocked only by local work that the saved version
already supersedes, such as a partial dependency bump, and repairing it here
would redo that work.

Bring the session up to date first: choose **Update**, or **Fix it with AI** on
the Update notice when Update needs help. When the repair finishes, Vibe64 checks Update
again. When Update succeeds, Vibe64 prepares the workspace again and
rechecks setup. Setup repair is offered again only if setup still needs
attention. Colleague's onboarding read reports the same `updateFirst` state and
offers no setup repair while it is present.

## Competing Stack proposals

When two selected technologies propose different bodies for the same section,
for example Node and Python both proposing `## Connected development`, Genesis
leaves that heading unwritten and reports `STACK_SECTION_AMBIGUOUS` until the
project chooses. **Project setup needs attention** shows Genesis's message,
which quotes each proposal; workspace preparation shows **Workspace setup needs
a choice** with the same text. Vibe64 never picks a proposal for you, and
retrying preparation alone does not resolve it.

Chat stays available: use **Fix it with AI** or ask your coding assistant to
author one complete project-owned section in `genesis/stack.md` that fits the
application (a multi-language project chooses one `Default package type`).
Then select **Recheck setup** and **Prepare workspace** or **Retry**. Skill
refresh waits until the section is decided. Colleague can explain the choice;
the source edit belongs to the coding assistant or the person.

## Locally installed command-line tools

When you open a directory with the local Vibe64 editor, start Vibe64 from the
terminal where your coding tools already work. The editor uses that terminal's
`PATH` for commands run as your own user, so tools installed in personal
locations, such as OpenCode, remain available to assistants and Preview.

If an assistant reports that its command cannot be found, check that the command
works in that terminal, then restart the local editor after correcting the
installation or shell path.
Colleague can explain this recovery; installing a local tool and restarting the
local editor require the person to use their terminal.


## A tool the step needs

When a step fails because a program it runs isn't installed, the failed step
says so in one sentence ("Vibe64 couldn't find bundle on this computer, so this
step couldn't run.") and **This step needs a tool that isn't working** lists the
missing runtime with its install command, **Check again** and **Other ways**.
A failure of several lines (a stack trace) shows as three lines; **Expand**
shows all of it. A one-paragraph refusal shows whole: its end says what to do.
The database server panel below waits until no tool is missing, so there is one
thing to fix at a time.

On a host that provides pinned runtimes, a step gets only the runtimes the
Stack declares for it, and a tool of any other runtime is blocked. The failed
step's output then ends with one line per blocked tool, for example
"Blocked by Vibe64: python3 needs the Stack runtime `python`; add it to this
step's `with` runtimes in genesis/stack.md.", even when the program that ran it
hid the refusal (an `npm ci` building a native module shows only node-gyp's
"find Python - executable path is ''" above it). Add that runtime to the step's
`with` runtimes in `genesis/stack.md` and **Retry**. A Node.js package that
builds a native module (node-gyp) needs both `cpp` and `python`. Colleague can
explain the line; changing the Stack is a source change the person or the
coding assistant makes.

## A database server you run

When the project's Stack declares a MySQL/MariaDB or PostgreSQL database and
this computer supplies none itself, the person runs that server: one they
already have, or one they install. After a preparation step fails, a
**database server** panel appears under the failed step. It says whether
Vibe64 could sign in, in one sentence: nothing answering at the host and port,
a wrong user or password, a user that can only sign in from the computer's
administrator account (such as `root` on a fresh MariaDB, or `postgres`), a
missing database, or no access to it.

The panel's fields are the project's Env values under the exact names the
Stack declares (for example `DB_HOST`, `DB_PORT`, `DB_NAME` or `DB_DATABASE`,
`DB_USER` or `DB_USERNAME`, `DB_PASSWORD`). **Save and check** saves them in
Env and signs in for real with the drivers Vibe64 bundles; **Check again**
repeats the sign-in. A saved password is never shown or sent back; an empty
password field keeps it. Env values always win over the Stack's defaults, and a
variable exported in the shell that started Vibe64 does not count.

**Install or start** shows the command for this computer (Debian, Ubuntu and
WSL, or macOS with Homebrew); its link opens the Databases step of the setup
guide, which also has the Fedora and Arch lines ([Linux](set-up-linux.md#databases),
[macOS](set-up-macos.md#databases)). **Create a login and
database** shows one command that creates a project user, its database and,
for PostgreSQL, the right to create test databases. For MariaDB it also gives
the user its test database (the declared one, else `test_<database>` and
`<database>_test`) and that test database's numbered copies,
`<test database>_1` to `_99`: a JSKIT app's database tests
(`jskit test --databases`) run several files at once, each on its own copy, as
many as the computer's test budget (`V64_TEST_CONCURRENCY`, else half its
CPUs). A user created with an older command keeps running them one at a time
("jskit test: 1 test file(s) at a time"); running the command again with its
current password adds the copies and keeps its databases and data. Each grant
names its database exactly, every `_`, `%` and `\` escaped: a grant reads them
otherwise as wildcards, so one on `shop_dev` would also reach `shopxdev`. A
name a grant can't hold escaped, more than 64 characters with each of those
counting as two, gets no command; the panel says which value to shorten
instead: the database field (such as `DB_NAME`), or the declared test database
(such as `TEST_DB_NAME`) in **Development Env**. A user made by an older command also keeps
its grants that named its databases as they are: `SHOW GRANTS FOR 'shop'@'%';`
lists them, and ``REVOKE ALL PRIVILEGES ON `shop_dev`.* FROM 'shop'@'%';``
removes each one with a `_` in its name and no `\`. **Suggest a user and password**
fills in a project user and a strong password first; the command shows the
password as dots but copies the real one. With a password already saved, the
panel asks for it again in **Password** to show the command, since a saved
password is never sent back; a suggested one replaces the saved password. The person runs these
commands in their own terminal; Vibe64 never starts a database server or runs
them. While nothing answers, the panel leads with **Install or start** and
folds the settings into one line, "Looking for it at host:port · database ·
user", with **Change** to edit them. When the panel says connected, choose
**Finish preparing** on it (or **Retry** on the failed step).

An assistant runs the project's database tests on this server, on its test
databases, never on a database server it starts itself: a server started inside
an assistant's command stops with that command, at the latest after 30 minutes
([A command that ran for 30 minutes, or a database server inside one](coding-agent-failures.md#a-command-that-ran-for-30-minutes-or-a-database-server-inside-one)).
Where your host provides the session's database instead, the tests run on the
test databases of the server your host runs for it.

Colleague can explain the panel and each message. When asked, it can check the
server again with the current values and save the non-secret ones the person
gives (host, port, database name, user name) in Env. It must not ask for,
repeat or save a password, and it never runs `sudo` or creates databases
itself; the password goes in the panel's password field.

## Resource recovery after a daemon restart

When the host supports database preservation checks, reopening a previously
prepared session can restore its managed environment without repeating unchanged
Workspace setup commands. Vibe64 requires the same successful recipe and resource
identity, and the host must verify that its databases already existed. Recreated,
changed or unverified resources run the full recipe, including application database
initialization. An older successful setup without that identity runs once to
establish it; existing session metadata is not guessed or rewritten on opening.

**Retry** still runs the declared setup again. If resource recovery fails, inspect
the preparation error before retrying. Colleague can inspect that result and retry
when asked; it should not call an unchanged setup successful merely because saved
database connection settings exist. The controls are the same on desktop and mobile.

If someone manually drops and recreates a database under the same name outside
Vibe64's preparation, use **Retry** to rerun the application's setup. Preservation
checks cover Vibe64's own provisioning; they do not inspect or reconstruct an
application schema changed outside that operation.
