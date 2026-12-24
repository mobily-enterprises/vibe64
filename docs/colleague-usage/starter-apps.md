# Choose a starter with ready tests

In an empty project's onboarding, starters are grouped by technology. Choose
the JSKIT starter that matches the app:

- **Basic app**: responsive shell, server/client/browser tests, no database or login.
- **App with no users, but a database**: the same shell plus MySQL migrations and isolated database
  tests, without accounts.
- **App with users**: sign-up, login, private pages and persisted profiles, plus
  account-persistence and browser tests.
- **Accounts hub**: one sign-in for all your apps. Your own accounts service
  (an OpenID Connect issuer, on a domain of its own) with email sign-in, an
  optional Google sign-in, and an **Apps** page where you approve each app that
  signs people in through it. Your other apps connect to it with the hub's
  address and a registration token.

For another framework, each of Django, Rails, Spring Boot, Express and Next.js
offers one **Basic app**: a home page whose notes form saves to SQLite
(MySQL/MariaDB for Spring Boot), with unit and HTTP tests and the starter's own
`docs/colleague-usage/starting-app.md`. Only Rails has sign-in, with the seeded
development account `developer@example.com` / `developer`; for the others, ask
the coding agent to add accounts. These starters do not declare **Browser test
app**.

When the installation does not supply their database itself, Preview stops at
**Set up your project's environment** and names the missing value: `DB_NAME`
for Django and Next.js, `DB_DATABASE` for Rails and Express, the `DB_*` server
values for Spring Boot. Choose **Open Development Env**, enter an absolute SQLite file path
outside the project (or the MySQL/MariaDB details) and **Save**; preparation
then continues and the app starts.

The same choices appear on desktop and mobile. Applying a starter imports its
source and starts **Prepare workspace** at once: it installs dependencies,
provisions the declared resources (an installation that supplies the database
does so here) and runs migrations; a failed preparation offers **Retry**.
The imported files are unsaved session work: the session's tab counts them and
its **Save** button turns red. Save them to keep the starter in the project;
archiving the session first leaves it out.
The coding agent can then follow the first feature request using the existing
test commands documented in the starter's `docs/colleague-usage/testing.md`.

Each JSKIT starter declares **Test Preview**, a test target that serves the
app's production build, never a development server. Ask the coding agent to run
`vibe64-helper playwright --target test-app test`: Vibe64 starts one app server
per Playwright worker, and in the starters with a database each one gets its own
copy of an exact browser-test database, separate from the normal and integration
databases. The amber **Test Preview** bar identifies test configuration. Vibe64
restores the previous target after managed tests and shows a red notice if that
recovery fails. Basic has no database to isolate. Starters pin Playwright 1.61.1;
managed projects use the provided browser rather than installing another one.

Colleague can explain the choices and offer coding-agent help. A how-to question
alone does not authorize starter import, resource preparation or fixture reset.
Applying to an existing application is unavailable; it does not replace authored
source. These are complete starters; optional packs are not part of this flow.
OpenCode's generated, ignored plugin-install files alone do not make a blank
project an existing application. Custom OpenCode files still prevent import.
