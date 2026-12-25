# Browse a project's Database

Open **Database** in the selected session's Dashboard. You need project access and
a configured database. On mobile, reveal the project and use **Dashboard section**;
its **Dashboard** button returns without requiring the database to finish loading.

Select **Overview**, **ERD** or **Data**. The selection stays in the URL across
navigation and reload. In Data, choose a listed table to inspect it. Returning to
a mounted table preserves its own draft and results; leaving or reloading the
workspace does not preserve an unsaved SQL draft. A loading or unavailable database
is not an empty successful query.

In **Overview**, select **Review N ungrouped tables** to ask the AI to
classify the tables currently under **Other tables**, including ones previously
reviewed. The request preserves existing groups and manual choices; the AI
can explain why some tables remain ungrouped. **Create with AI** and **Review with
AI** open the same request for the whole grouping or only new tables, at the
abstraction level chosen in their dialog. Each control requires an available
coding assistant and opens the [AI task window](ai-tasks.md). When the AI
reports it has finished, Vibe64 reads the overview back against the refreshed
schema; anything still invalid or, for a whole or new-tables review, any table
still not reviewed goes back to the same conversation. The task ends **Done**
once the overview is valid, and Overview reloads by itself. Only one AI task
runs in a session at a time. Colleague can explain these steps; its navigation
actions do not themselves classify tables.
After opening an actor or **Other tables**, use **Data overview** in the
header, or press **Escape**, to return. This labelled control is also available
on mobile.

Default table SELECTs use the table name without the physical database prefix
on MySQL/MariaDB. PostgreSQL keeps its schema prefix so tables in different
schemas remain distinct. **Reset to SELECT \*** restores the same default query.
The automatic read that opens a table is not added to query history on any
engine; running the same SQL yourself is.

A query result shows at most its first 500 rows and says **limited result** when
there were more. Its title gives the full row count when the database reported
one; a SQLite result stops reading after 500 rows, so its title says **More than
500 rows** instead. To see other rows, narrow the query with `WHERE`, `ORDER BY`
or `LIMIT ... OFFSET`.

A SQLite database the project's Env names opens only when it is a file inside
the session's source: an absolute path elsewhere, a path through `..` or through
a folder linked out of the source is refused with "SQLite database must be a
file inside the session.", and so is a file that is itself a link ("SQLite
database must be an existing regular file."). Keep the database file in the
project's source.

In **Data**, **Run** (or **Ctrl+Enter**, **Cmd+Enter** on macOS) runs a statement
that only reads (`SELECT`, `SHOW`, `DESCRIBE`, `EXPLAIN`, `PRAGMA`) at once and
read-only. Any other statement, such as `INSERT`, `UPDATE`, `DELETE`, `DROP`, a
`WITH` that changes rows, a `SELECT ... INTO` or a `PRAGMA` that sets a value
(`PRAGMA user_version = 5` or `PRAGMA user_version(5)`), first opens **Run this write statement?**, showing the statement and the database
it changes. **Unlock writes and run** runs exactly that statement once; **Cancel**
runs nothing and keeps it in the editor. Database cannot undo a write. A read that
needs to write (for example a PostgreSQL `SELECT` that calls `nextval`) fails as
read-only with **Run**: use **Run as write**, beside **Save**, which opens the same
**Run this write statement?** for whatever statement is in the editor. Row edits,
inserts and deletes keep their own dialogs. Check the exact selected database and
table before changing data.
A cell edit or row delete that would change no row, or more than one, is
refused and changes nothing; rerun the query and try again.
History keeps your 50 most recent statements, fewer when they would pass 1 MiB
of SQL together (always the latest one). A saved query holds at most 512 KiB of SQL and all your saved
queries together 4 MiB; a save past that is refused with a message saying so:
delete a saved query you no longer need, then save again.
Cancellation targets the active query; a cancellation receipt does not prove the
query has stopped or that earlier changes were rolled back. Schema refresh updates
inspection metadata and does not itself run a migration.

If loading fails, use the offered Retry or ask a coding agent to investigate the
configuration. Missing resources require ordinary application preparation. Do not
assume that another session uses the same database: the project's development
database setting can use shared project data or separate session databases.

“Database not prepared” means Vibe64 has not confirmed provisioning for this
database identity. Return to the session chat, let the assistant finish and choose
**Prepare workspace**, or **Retry** on failed preparation. Then retry **Database**.
A session that was already prepared with the same database does not need this:
when its database service was stopped or the host restarted, opening **Database**
prepares it again by itself, as Preview does, and may take a few seconds.
Vibe64 supplies the managed database and credentials; the application's declared
Workspace setup owns migrations. Stored connection configuration alone does not
prove that database users exist. If preparation fails, inspect its error before
retrying. Colleague can inspect and retry the selected session's preparation when
asked, and refresh schema afterward; a retry acknowledgement is not completion.

Open **Copilot** to ask about the database or the currently selected table. It uses
your **Explain & check** model from **Models** (the **Team members** setup unless
you are the owner), looks up bounded parts of the refreshed
schema and can run read-only queries: a statement that may write is refused
before it reaches the database. If a lookup or query fails, that question
stops and shows the error; narrow or correct the request before trying again.
A step-limit error also asks you to narrow the question. If cleanup of the
temporary Helper conversation fails, Copilot shows that error instead of reporting
a successful answer. Cleanup retries address that original Helper and never
resend the question. A new question can start only after the previous Helper is
confirmed closed; changing the current model does not remove that obligation.
That error reads `The database copilot helper could not be closed: <reason>.
Retry before asking again.`; resolve the reason, such as an AI account to
reconnect, then ask again. When a session closes, each person's open copilot
Helper is closed separately, so one that cannot close does not keep the others
open. A saved copilot record that is unreadable is reported by name and left
unchanged for the owner to inspect.
A proposed write has not run: **Put SQL in editor** only fills the editor, where the normal unlock and
confirmation rules still apply: **Run** asks **Run this write statement?** before it runs. On narrow screens Copilot overlays the workspace;
use **Collapse database copilot** to return to the underlying view.

Type a question and select **Send**, or press **Ctrl+Enter** (**Cmd+Enter** on
macOS). Ordinary Enter adds a line. Each question keeps the table selected when
you submit it. Collapsing Copilot keeps an in-progress question running; reopen
the panel to see its answer. Copilot history lasts for the mounted database
workspace and clears when another session loads. That reset keeps an unsent
draft, so check its wording and selected table before sending. A failed question
is not resent automatically. A long answer keeps going through a dropped
connection, and the question is never asked twice.

Colleague can explain these views, inspect authorized status, refresh schema
metadata, open a specific view or exact table, and request cancellation of the
identified active query when asked. It acknowledges actual view/table selection;
that is not proof a query succeeded. It does not receive rows or write SQL itself.
A practice lesson's project is an ordinary project, so its **Dashboard →
Database** (including the **Copilot**) works exactly as described above. See
[Practice projects in standalone lessons](learning-practice-projects.md).
Colleague can open a practice session's **ERD** like any other session's;
this demonstration never counts as the learner's own ERD
task or a pass.
Ask it to send database investigation or a requested change to a coding conversation
and report the evidence. Data-changing work retains its existing confirmation
requirements; a how-to question alone authorizes no query or mutation.
Where the host runs the project's database server, the session's coding AI also
sees the connections on its own databases and ends one holding a lock, and
restarts the server as the last resort, raised as a problem: see
[The AI and the project's servers](project-services.md).
