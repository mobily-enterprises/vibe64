# Publish your project as an app or package (Packages)

**Dashboard → Packages** is where a project becomes something people install: an
app on your own phone, or a package on a registry. On a phone, open Dashboard,
then choose **Packages** from the **Dashboard section** menu. The page's address
is `…/dashboard/packages`.

The page has four parts:

- **Releases use your saved work**: the saved commit and branch a release
  would use, whether it is pushed, whether the project's checks passed on it,
  and each package from Packaging with its current version.
- **Targets**: one card per place a release goes, followed by an **Add
  target** tile. With no targets yet, the page offers the destinations, those
  this project can use first: **Install on my phone**, **GitHub Releases**,
  **npm** and **PyPI**. One that cannot be used yet says why (for example
  "Needs a Python package in Packaging" or "Needs this project's repository
  on GitHub"). Each shows what it needs, how long the first and later releases
  take, and what it costs.
- **History**: every release and dry run with each step, each target's outcome
  and its proof, and **Full log**. A running release updates live; you can
  leave the page and it carries on. One release or dry run runs at a time:
  **Release** is unavailable until the running one finishes.
- **Accounts & keys** (top right) and **Release** (top right).

If the project has no `## Packaging` section yet, the page says **Tell Vibe64
what to build** instead of showing targets. Ask Colleague or a coding
conversation, for example "Set up packaging so I can install this app on my
phone", review the change and Save it.

### Publishing keys and accounts

**Accounts & keys** keeps every sign-in and install key Vibe64 uses for
publishing in one file in Vibe64's private folder in your home folder (on a
host that keeps sessions apart, no session, agent or Preview can read it),
encrypted under a passphrase of at least 12 characters (an `age` file any age
tool can open). Create it once;
afterwards **Unlock** it for 15 minutes when you add accounts or publish, and
**Lock** it any time. Vibe64 cannot recover a forgotten passphrase.

- **Add account**: npm (an access token and the registry address), PyPI (an
  API token and the upload address) or GitHub (**Use my GitHub CLI sign-in**,
  or paste a token). Tokens go straight into the keys file; the page and
  Colleague only ever see the account's name and address. A second account
  of the same kind needs its own **Name**: one its kind already has is
  refused, so an existing account's token is never overwritten by adding.
  A registry on this computer or your own network works (a local Verdaccio,
  say); Vibe64 never connects to the link-local address where a cloud answers
  its machine's metadata, whether the address names it or a redirect leads
  there, and it reads at most 64 MB of a registry's answer. A redirect to
  another host gets the request without the account's token.
- **Replace token** (the key icon on an account) replaces that account's
  token and keeps its name and address, so targets using it keep working with
  the new token.
- **Recovery kit**: **Save kit** (or **Manage**) downloads every key as one file under a second
  passphrase; keep both off this computer. **Restore** brings them back on a
  new computer and says how many came back ("Restored 1 key."). When your last
  kit does not hold every key, the panel reads "Your recovery kit is out of date",
  says when it was last saved, and offers **Save kit**.

### Add a target

**Add target** (or a destination tile) asks where the release goes, then which
package (only packages that destination can publish are offered) and which
account. **What it needs** marks what this project and your keys already have.
npm also takes an optional tag such as `next`; empty means `latest`. When the
dialog asks for an account, **Add account** opens Accounts & keys and, when you
press Done, comes back to the same target. A card's **⋮** menu switches the
target to another account of the same kind or removes it. A target's registry
and upload addresses are always its account's: a request that names another
address, a command or a sign-in user for a target is refused. Targets are kept by
Vibe64 for this project on this computer, not in the project's files, where no
session can change them.

### Release

1. **Release → Version**: each package offers its saved version **as saved**
   while no release has published it, then the next patch, minor and major.
   A package whose saved version Vibe64 could not read offers one choice,
   **0.1.0 first release**, instead of the three bumps.
   Releasing as saved needs no session. A new version needs one: **Write
   1.4.3** puts the version bump and a `CHANGELOG.md` entry (drafted from the
   saved commits in **What's new**) into the session as an ordinary change;
   review it and **Save** it (the dialog's **Save** shows its progress, and says
   why when Save is refused). **Write** waits until **What's new** has a line.
   Without a session the dialog says so and offers
   **Release as saved** while the saved version is still unpublished.
   A version with build metadata, such as `1.5.0+ci`, cannot be released:
   its tag could not hold it, so the plan refuses it before anything builds.
   When one package's version is refused (for example it is not newer than the
   session's), nothing is written for any package: change that version and
   write again.
   Packages that read one version file (an npm package and a phone app over
   one `package.json`) have one version: choose a new version for one of them
   only; with both, nothing is written.
2. **Review & publish**: choose targets (with none chosen the dialog plans
   nothing and says to choose one), unlock your keys if asked, and read
   **Before publishing**: saved and pushed work, Packaging, tags still free,
   checks passed (while they still run, it says to wait for them), every sign-in valid, install key and recovery kit, Android
   requirements. What needs attention comes first; the rest folds into **All
   N checks passed**. A red line stops the release and the footer says so; an
   amber one (tools changed since the last successful release, however many
   dry runs or failed releases came after it) needs **I understand**. Failed checks name
   the check, **Show output** shows the end of its output and **Run again**
   reruns it; a refused sign-in offers **Fix sign-in**; saved work that is
   not on the remote yet offers **Push to origin** (fast-forward only, never
   forced; it is the person's button, not a Colleague tool). **What happens** lists
   the plan's own steps in the order the release runs them: build each package
   once (an app's web content first), tag the saved commit, publish to each
   target and read it back (with its account and address), under a short plan
   id such as `Plan 3f9c`.
3. **Dry run** builds once and asks each destination what would happen;
   nothing is tagged or uploaded. It appears in History as a dry run.
4. **Publish…** opens the confirmation: exactly which package goes where at
   which version, the saved commit and tag. **Publish** there (with your
   passphrase if the keys locked meanwhile) builds each package once, then
   tags the saved commit and pushes the tag, then sends the same files to
   every target and reads each back. A failed build therefore leaves no tag
   behind. If the saved work, targets, the account a target signs in with, or
   tools changed since you reviewed, it refuses, says so, and shows the new plan.
   Once the confirmation has unlocked your keys it does not ask for the
   passphrase again if the release then fails. Builds use the saved commit without the
   project's Genesis and agent folders (`genesis/`, `.genesis/`, `.agents/`,
   `.claude/`, `.codex/`, `.opencode/`), so packages never ship them. Builds
   and **Run checks** run the project's own code the way Vibe64 runs any other
   project command, with a throwaway home folder and none of your sign-ins.

While a release runs each of its target cards shows **Publishing 1.4.3…**;
afterwards a card shows the version people get, **Live · published …** and a
**Verified** checksum read back from the destination: npm's integrity value,
or for PyPI and GitHub Releases each file's own sha256 (the value pip and the
release page show). A card's **View 1.4.3** (and a GitHub Releases card's
**Open release**) opens the page the destination names for that version only
when it is an `http` or `https` address; any other address gets no button, and a
GitHub release page named otherwise is not kept with the release. The Packages page's
**Checks** line runs the checks on the saved commit at any time and, when they
fail, shows which check failed with **Show output**. When the page cannot load, its alert has **Try again**. An
error from **Add account** shows under the Add account form.

When a build or upload fails, the target card says **Last release failed**
with the reason; pressing it opens that release in History with the tool's
own error output (credentials removed) and **Full log**. A release where some
targets failed shows **Partly published**; fix the cause and **Finish this
release** retries only the unfinished targets of the same plan (published
targets are not sent again). Its confirmation shows what the plan's checks
mark now: a red line stops it until fixed, and an amber one (such as tools
changed since the last successful release) needs **I understand** there
before **Publish**. If the fix changed the saved work, the button
reads **Release the new saved work** and starts a new release instead; if the
plan itself changed (for example a check or setting), **Finish this release**
opens a new release with a note saying why. Long tool output keeps its start
and end. Checks that fail without blocking show in amber. Errors appear as a
short message at the bottom of the page.

### Colleague and publishing

Colleague can read the Packages page's state, suggest and write a version bump into
the session, read the plan and preflight, start a dry run, and read history and
logs. It never publishes, and no longer asks to: publishing is yours alone.
Colleague never sees a token, key, passphrase or file path, and cannot add
accounts, unlock keys, accept a licence or confirm.

### Publishing by your answer in the chat

You publish with **Publish** here, or with your own answer in the session's
Main chat. When a release is due, the AI ends its reply with
`[1] Publish the packages? sdk 1.2.0 and py 1.2.0, to npm and PyPI.`, naming
each package and its version, and your reply starting **Yes** publishes the
current plan of every target as you, with every check **Publish** makes. The
AI's next turn says how it went: the release started (its packages, versions,
targets and saved commit), or why it didn't. A yes publishes nothing, and the
answer says why, when:

- preflight stops the release (for example the saved work isn't pushed): fix
  it first;
- preflight needs your acknowledgement (for example **Tools since the last
  release**): only this page takes it, so open **Packages**, tick it and press
  **Publish**;
- the question named any version other than each package's own, such as a
  second version beside it (**sdk 1.2.0, then sdk 2.0.0**) or a full version
  with no package right before it (**sdk 1.2.0 or 2.0.0**, **built with Node
  22.1.0**): the AI asks again naming each package with only its version;
- a release or dry run is already running: wait until History shows it
  finished, then answer again or press **Publish**.

Only the message you type counts: a message Colleague or another agent sends
for you never publishes. Follow the release here, in History.

When Packages fails for a reason on this computer rather than a refusal (a file
it cannot read, git trouble), it says **Publishing hit a problem on this
computer. Try again; if it keeps happening, ask for the editor's log.** and
keeps the details in the editor's log. A release record that cannot be read is
left out of History and noted in that log; every other release still lists.

After you press **Publish**, ask Colleague “Tell me when the release is published”
or “Tell me if it fails”. It watches the project's latest release (not dry
runs) and reports once it is published on every target, or when the release fails, reaches
only some targets or stops before finishing; “Tell me if anything changes”
reports each change. A watch only reports: it never publishes, retries or
confirms. Manage it from **Watches and assignments** in Colleague.

How publishing works underneath:

Package registries Vibe64 releases to:

- **npm**: an `npm` package is packed once with `npm pack`; a dry run shows the
  exact files and what changed since the version people install today. Proof
  is the registry's own integrity value. Undo means moving `latest` back to an
  earlier version (npm versions cannot be replaced).
- **PyPI** (or TestPyPI): a `python-dist` package's sdist and wheel pass
  `twine check` first. Versions use PyPI's spelling, so `1.5.0-rc.1` is
  published as `1.5.0rc1`. Vibe64 reads only the index you give: a project the
  index sends elsewhere (a private index's fallback to public PyPI) counts as
  not published there. Vibe64 installs twine once, into its private
  folder, when it sets up the Python publishing tools. Undo means yanking the release on pypi.org, which
  Vibe64 links to; a file name can never be reused.
- **GitHub Releases**: the built files are attached to the release of the tag
  Vibe64 put on your saved commit, as draft, prerelease or latest. Undo means
  making an earlier release latest again.
- Re-running a release that already reached a registry is safe: the same
  version with the same files counts as done. The same version with different
  files is refused; choose a new version instead.
- A project that already versions with Changesets, release-please,
  setuptools-scm or similar keeps that tool; its Packaging says
  `Version from: external` and Vibe64 only reads the version.

**Install on my phone** (Android, no store account):

- The app's web client is a `web-bundle` package and the phone app a
  `capacitor` package with an id such as `com.example.notes` (permanent once
  people install it), a name, a 1024×1024 PNG icon with no transparency, and
  one `Permission` line with a plain reason per capability (camera,
  microphone, location, notifications, photos, contacts, calendar, bluetooth,
  vibration). Native plugins are ordinary dependencies of the client at the
  exact versions in its `package-lock.json`, on Capacitor 9; Vibe64 builds
  with exactly those and stops if the lockfile disagrees.
- An app on an earlier Capacitor is stopped with the steps that move it, run
  where its `package.json` is: Capacitor's own migration
  (`npm install --save-dev @capacitor/cli@^9.0.0`, then `npx cap migrate`,
  one major at a time from Capacitor 7), or, for an app that uses JSKIT's
  `@jskit-ai/mobile-capacitor`, `npm run jskit:update`, which refuses the
  app and lists each step that moves it. So is an app on Capacitor 9 that
  still installs a plugin built for an earlier one (its `@capacitor/core`
  peer starts below 9.0.0, such as `>=8.0.0`) or `@capacitor/cli`, `android`
  or `ios` of another major, with the `npm install` that moves each. Save
  afterwards: Vibe64 builds from the saved `package-lock.json`.
- The build needs Java 21 and the Android SDK (platform 37.0 and build-tools
  36.0.0). Vibe64 shows the Android SDK licence; only after **you** accept it
  does it download the SDK into Vibe64's private folder in your home folder.
  It never accepts the licence for you.
  The first build downloads about 2 GB in all and needs about 2 GB of free
  memory; later builds take a minute or two.
- Moving to Capacitor 9: on a computer set up for Capacitor 8, **Android
  build tools** shows as not set up again. **Set up → Download tools** adds
  the new platform and build-tools beside the old ones (the licence you
  accepted still covers them; if Google has changed its text, you are asked
  again), and the next build downloads Gradle 9.8.2 once. Phone apps target
  Android 17 (API 37) and need Android 8.0 (API 26) or newer.
- Release builds keep Android's R8 code shrinking off, although Capacitor 9's
  own template turns it on: the app shell holds only Capacitor's and the
  plugins' code and has no place for keep rules, so the APK runs the same code
  as your debug build.
- The card lists three one-time tasks in order. **Android build tools → Set
  up** shows Google's licence in full; **Accept and download** records your
  acceptance and downloads Java and the SDK into Vibe64's private folder; it
  never runs Google's installer before you accept. The installer is Google's
  `sdkmanager` from command-line tools 22.0, pinned by checksum: later ones
  hand over to an Android CLI downloaded unpinned at run time, which sends
  Google usage data. Yours installs only under the licence you accepted, which
  Vibe64 records in the SDK folder's `licenses/`, and sends no usage data. If a
  part is still missing afterwards, the card says which; it never shows the
  tools as ready. The download is about 1.9 GB: while it runs the dialog stays
  open (Cancel is off) and shows a failure there, so close it only once it
  finishes.
  **Install key → Create** makes the app's **install key** in your publishing
  keys. If you removed the phone target and added it again, **Create** takes the
  install key your keys already hold for that app instead of refusing. **Recovery kit → Save kit** downloads a kit that includes it. Preflight
  stops a phone release until all three are done.
- Phones install an update only when it is signed with the same install key: a
  lost key (and no recovery kit) means everyone must uninstall and reinstall.
  On the command line, `vibe64-publish keygen app --out <folder>` creates a key
  as two private files.
- On the command line, `vibe64-publish publish` builds and publishes the same
  plan, but creates no release tag: tag the saved commit with each tag of the
  plan (such as `git tag v1.5.0 <commit>`) and push it first, which GitHub
  Releases needs. It refuses a plan whose tags are missing or point at another
  commit before building anything; `--dry-run` says which tags are missing.
  It prints a line as each build and each upload starts (**Building sdk...**,
  **Publishing sdk-npm...**) and one as each target is published and read back,
  so when a later target fails the ones already published stay on screen. A
  failed step prints its message with the end of what the failing tool said;
  `--json` prints the error's code and details too. A registry that refuses the
  sign-in says it may have expired or lack access (add it again); one that is
  down says to try again later. `vibe64-publish keygen` refuses to replace a
  key file that already exists in `--out`.
- Every app release gets a build number one higher than any earlier release
  of it; it is never stored in the project. Finishing an unfinished release
  of the same saved version keeps its number, so it stays the same plan. After a release the card shows **Install on phone**: a QR
  code your phone scans on the same Wi-Fi. Opened on an Android phone itself,
  it offers **Download** directly, with **Show a QR code for another phone**. This computer shares only that one
  APK, at an unguessable address, for 10 minutes or until you close the
  dialog; when the 10 minutes pass the dialog says the share ended and offers
  **Share again**. If the APK is removed from this computer while it is shared, the
  phone is told that it is no longer there instead of downloading it; release
  again to share it. **Download APK** saves it here instead; History offers
  both for earlier releases, and says beside the button, without leaving the
  page, when the file is gone (**The signed APK is gone. Release again.**).
  After each release or dry run, Vibe64 keeps the builds of each package's
  three newest plans and of any release that has not finished, and removes the
  older ones with their signed APKs, so an older release's APK is gone.
- Phones that installed this APK must uninstall it before installing the same
  app from Google Play later (a different signing line). Since 30 September
  2026, phones in Brazil, Indonesia, Singapore and Thailand install apps only
  from developers verified by Google; this goes worldwide in 2027. Preflight
  says so before a release.

Colleague can open **Packages** for you, or point at it in the Dashboard, and
explain these steps. It cannot
publish, confirm a release or see any credential.
