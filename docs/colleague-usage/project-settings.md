# Change project settings

Open the intended project and **Project settings** from its Dashboard. On mobile,
use **Show project**, select Dashboard, and use **Dashboard section** to find the
page. These settings apply to the selected project, not Colleague's model or a
running coding turn. Controls can be read-only when your role cannot change them.

Review the existing values before editing the offered collaboration, engineering,
prompt-suggestion or other project settings. Use the section's Save control and
wait for its saved result. Changes to collaboration style apply to future work;
they do not rewrite past messages. Engineering choices do not migrate existing
code automatically. Prompt suggestions can be changed separately from those choices.
If Genesis cannot read the project's collaboration approach, the collaboration
section says so, with Genesis's reason, and the rest of the page still loads;
ask the coding agent to fix the file the reason names.

**Connected repositories** maintains the source-owned `vibe64.connections.json` list.
Add a name, GitHub URL and Dependency/Composition relationship.
Package type can inherit the Stack default or explicitly select npm (Node.js),
Composer (PHP), pip (Python), Bundler (Ruby), Go modules, Cargo (Rust), Maven,
Gradle, NuGet (.NET) or custom; it is independent of the relationship.
Custom requires a Preparation script path relative to this project, with its
runtime declared in Stack. Every other type disables and clears the script; the
project's own declared Verify command, not Vibe64, treats that source.
An entry nothing in the selected session installs shows `<name> is connected,
but nothing here installs it: remove it or install it.` with why; preparation
and Preview carry on without it.
Use **Save connected repositories** for the list; ordinary project Save pushes
that source edit. See **Configure connected repositories** for access and recovery.

Repository settings can also specify whether GitHub Save permits direct
commits/pushes or requires pull requests. GitHub still enforces your repository
permissions and branch rules. Only the owner changes that requirement, and only
the owner changes the development database, which every session of the project
uses; a member sees the choice but can't change it.
Switching to **One database shared by this project** needs every session closed.
Switching from it to **A separate database for each session** works while
sessions are open: the settings say **Each open session gets its own database at
its next workspace setup, prepared from its own code. The shared database stays
as it is.** Neither switch merges or restores database contents.

With **One database shared by this project** selected, you can check **Allow
multiple sessions with this shared database**, then choose **Save database choice**.
The warning reads **All sessions share one database and its schema, whatever code
each has: one session's unsaved migrations stop the other sessions' setup until
that work is saved.** The checkbox and
warning appear only for that choice, on desktop and mobile. The override permits
the normal maximum of three open sessions. You can change it while sessions are
open. Turning it off preserves every existing session and its data; it blocks
additional sessions while one or more remain open. The New session control
updates after saving without reloading the page. Colleague can explain or, when requested,
save this override through the same authorized settings action.

Sessions sharing the database also share its migrations. When another session
applied migrations this session's code doesn't have, Workspace setup stops at
its database step and says so: **This project's sessions share one development
database, and it has migrations this session's code doesn't have:** with the
files, then the two ways out: save that session's work, then update this
session and retry; or switch the project to a separate database for each
session, then retry (see **Prepare a session after updating its source**).

If a load or save fails, read its error, retry the read and inspect the saved state
before sending the change again. Disabled controls may reflect missing authority
or active work; changing pages does not bypass those restrictions.

Colleague can explain the current choices and open the relevant settings page.
When directly requested, it can read and change supported settings through the
same operations, preserving unrelated values. It must report unsupported choices
or permission failures accurately and offer the appropriate UI or owner handoff.
Asking how to change a setting does not authorize saving it.
