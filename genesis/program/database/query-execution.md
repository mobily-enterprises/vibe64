# Session SQL execution and cancellation

Manual SQL and database Copilot queries use the selected session's database
connection and share one query-ownership boundary.

## Sources

- `packages/vibe64-core/src/server/actionContext.js`
- `packages/vibe64-database-tools/src/server/databaseActions.js`
- `packages/vibe64-database-tools/src/server/assistantContracts.js`
- `tests/server/vibe64DatabaseActionTools.unit.test.js`
- `tests/server/databaseTools.unit.test.js`
- `packages/vibe64-database-tools/src/server/inputSchemas.js`
- `packages/vibe64-database-tools/src/server/registerRoutes.js`
- `tests/server/vibe64DatabaseActionDispatch.unit.test.js`

- `packages/vibe64-database-tools/src/server/service.js`
- `packages/vibe64-database-tools/src/server/sessionQueries.js`
- `packages/vibe64-database-tools/src/server/assistant.js`
- `packages/vibe64-database-tools/src/server/assistantTasks.js`
- `packages/vibe64-database-tools/src/server/schemaAccess.js`
- `packages/vibe64-database-tools/src/client/composables/useVibe64DatabaseTools.js`
- `packages/vibe64-database-tools/src/client/composables/useDatabaseTableQueries.js`
- `packages/vibe64-database-tools/src/client/components/DatabaseQueryEditor.vue`
- `packages/vibe64-database-tools/src/client/components/DatabaseFilterDialog.vue`
- `packages/vibe64-database-tools/src/client/components/DatabaseQueryResults.vue`
- `packages/vibe64-database-tools/src/client/queryResultCells.js`
- `packages/vibe64-database-tools/src/client/databaseText.js`
- `packages/vibe64-database-tools/src/client/composables/useDatabaseRowEditing.js`
- `packages/vibe64-database-tools/src/client/components/DatabaseRowDialogs.vue`
- `packages/vibe64-database-tools/src/client/composables/useDatabaseCopilot.js`
- `packages/vibe64-database-tools/src/client/components/DatabaseCopilotPanel.vue`
- Main: `packages/vibe64-database-tools/src/server/queryExecutor.js`
- `packages/vibe64-database-tools/src/server/sqlPolicy.js`
- `packages/vibe64-database-tools/src/shared/sqlStatement.js`
- `packages/vibe64-database-tools/src/shared/queryResultEdits.js`
- `packages/vibe64-database-tools/src/server/databaseDialect.js`
- `packages/vibe64-database-tools/src/server/boundedResultClients.js`
- `tests/server/databaseBoundedResults.unit.test.js`
- `packages/vibe64-database-tools/src/server/sqliteClient.js`
- `packages/vibe64-database-tools/src/server/sqliteWorker.js`
- `packages/vibe64-database-tools/src/server/schemaInspector.js`

## Public contract

The project environment owner refuses an explicitly unprepared managed database
before the database tool opens a reader connection. Its recovery directs people
to Prepare workspace or Retry in session chat. Derived bindings or existing
service metadata alone do not establish provisioned database users. Application
migrations still belong to declared Workspace setup, not schema refresh.
A host forgets what it prepared when it restarts or stops an unused managed
database service. `sessionDatabaseEnvironment` therefore applies Workspace
setup's restore rule first: when the session's setup succeeded with a
`resourceIdentity` equal to the current resources' identity, it prepares them
again through `projectExecutionEnvironment({ reusePrepared: true })`, as Preview
does, and reads the environment again. A session never prepared, prepared with
other resources, or whose setup failed keeps the refusal and prepares nothing.
`tests/server/vibe64ProjectOnboarding.unit.test.js` covers both.

All fourteen database HTTP operations invoke their named actions. Those actions
own the input contract, including required session/query identities and explicit
read-only/confirmation fields. The shared host context resolves project access
and the acting person for HTTP and automation; request bodies cannot choose an
actor or override the session in the URL. Services retain query ownership,
confirmation, conflict and mutation checks. Conflict responses retain their
existing HTTP status. These action contracts do not expose SQL, row editing or
schema investigation as Colleague tools; Colleague delegates engineering work.

Colleague can use the existing state-read, schema-refresh and query-cancel actions.
Their assistant presentations whitelist database identity, development scope,
schema object/schema counts and refresh time. State includes at most 50 current
query reservations with exact ID, read-only flag, start time and whether the
cancellation callback is available; total count and truncation are explicit.
Names are bounded to 512 characters. SQL, rows, full schema, connection credentials,
layout and workspace contents remain outside these tool results. A failure keeps
its bounded code. Vibe64's own refusals (a `vibe64_` code other than the uncoded
failure's `vibe64_database_operation_failed`) keep their bounded words; native
failures (a driver's code, or no code of their own) keep the generic message
directing the person to Database, and raw driver errors remain in the normal UI
result. HTTP retains its full result, with added runtime query metadata.

State can inspect and save the normal schema snapshot on its first read; later
reads may use that snapshot. An explicit refresh uses the existing reader metadata
inspection and snapshot/event path. Neither result proves application readiness
or a freshly verified connection. Query activity is limited to manual and Copilot
SQL owned by this project/session, not coding agents or other database clients.
It is derived from the executor's existing reservation map, with no new persistence.
Cancellation uses that same map and current project/session authority; success
acknowledges the driver request, not settled execution, rollback or undone changes.


Database copilot uses the bounded-task mode of JSKIT's supplied conversation
binding and the shared element. The original HTTP command owns admission,
pending state and errors; JSKIT owns the moved local draft, ordered request
history, submission and late-result fence. Vibe64 supplies the existing endpoint,
input/final-row mappings, captured table and SQL result placement. It keeps
configuration hidden and server-owned and uses the same bounded schema/read-only
backend. Copilot history remains transient in the mounted workspace, with no
canonical chat receipt or live subscription. It is not copied into Main history.
Session hydration clears history but retains the draft; hiding the panel does not
cancel an admitted question. Modifier-Enter submits, while ordinary Enter adds a
line. The same command exception remains visible without automatic resend.
The page's question (`POST .../assistant`, `startAssistantQuestion`) carries a
`requestId` it makes for each question and is a held request
(`@local/vibe64-core/server/heldRequests`, keyed by session and person): it
answers with the answer when that comes within two seconds, and otherwise
`{ ok: true, answering: true, requestId, waitingFor }` (`session`, `assistant`,
`session-write`, then `answering`), as the hosted edge ends a request after
about a minute. The bounded task's command (`useVibe64DatabaseTools.js`) repeats
it with `repeat: true` through `followHeldRequest`, also after an answer that
never came back; a repeat joins the question or reads its answer and never asks
again, and one this editor does not hold answers
`vibe64_database_assistant_not_followed`. It shows one failure in words.

Database Copilot begins with bounded database identity and object counts, plus
the exact selected table attached to each user question. The current selection
must exist in the refreshed schema; historical messages retain their original
table context. The UI shows the current context above the composer. “This table”
uses the question’s captured selection and the existing bounded schema lookup.
Changing selection during a request cannot retarget it or replace another
table’s visible query result. Its helper can search the refreshed schema, list
object names and kinds, and request complete SQL-relevant definitions for a
bounded set of matches before proposing a query. Truncation is explicit and
another search is available; credentials never enter the helper conversation.
PostgreSQL and MySQL or MariaDB implement one server dialect contract for
connection, inspection, SQL policy, read-only execution, and result
interpretation, while the assistant consumes only the normalized schema contract.
A MySQL connection configured by URL gets the same driver options as one
configured by fields (BIGINT and dates as text, one statement per query), set
in the URL whatever it said, so a key a cell edit binds is the stored one; the
URL's client flags are left out too, as fields have none, so no
`MULTI_STATEMENTS` flag turns multiple statements back on.
Any requested query runs only through the session's read-only database identity.
A result says once what it lets a person change (`edits` from `queryExecutor.js`):
each column's source table and column or why it is read-only, each source
table's whole keys and whether its rows can be deleted, and each row's key per
source table; the browser reads a cell's or row's edit from those facts and the
row's own values (`queryResultEdits.js`), not from a copy carried in every cell.

`runDatabaseAssistant()` delegates the original response-count and abort ordering
and the structured reply/tool protocol to JSKIT's `runBoundedAssistantToolLoop()`.
It permits four completed responses, each with the existing 90-second Helper
deadline; SQL execution stays outside that response timer. A response may finish
the answer or request one schema/read-query operation. Operation four completes
and its result is bounded before the original limit error; no fifth response or
automatic recovery is attempted. Vibe64 supplies database instructions, a final
answer schema and its two authorized actions. It retains schema and SQL
permissions, result summaries and failure presentation; the database service is
the only owner of helper cleanup, which it runs once after each question.
The scoped Helper runner enters the same JSKIT runtime's original
`runScopedTurn()` coordinator and retains one native conversation across responses.
JSKIT derives closed final-or-tool response alternatives from that final schema
and the existing action catalogue, validates the completed response, selects and
executes one action through `createConversationTools()`, and constructs the next
untrusted-result prompt. Vibe64 no longer parses an action envelope or builds
result prompts. The existing strict schema validator bounds the largest
alternative within the unchanged Helper profile; it does not add their sizes.
The private catalogue closes over the admitted schema and reader function; it is
not exposed to HTTP, general automation or native Helper tools. Native tools stay
disabled. The action callbacks retain original lookup/read order, summaries and
result bounds and return data. Strict execution retains the safe in-memory call
result then rethrows the original host exception, with no additional response.
This explicit transient mode creates no authored turn, durable tool journal or
restart replay. The existing parent cleanup artifact and query reservation owner
remain the only application lifetime authorities. Canonical JSKIT tool consumers
continue requiring their durable reservation and result writes.

The model-facing spelling changes from the original database
`action: answer|schema|query` object to the shared closed `response` alternatives:
a final `{ answer, intent, sql }` or one schema-search/read-query operation. This
is the structured transport adaptation needed to reuse the shared parser and
operation coordinator. The supplied prompt and output schema change together
for each new private Helper task. Each question creates that task and confirms
its cleanup before returning; there is no saved native Database thread to resume
under a different grammar. Mounted prior questions remain bounded authored
context, not old protocol envelopes or a canonical effect ledger.

Final answer, schema-search and SQL limits remain 1,200, 300 and 1,000 characters.
The shared decoder preserves their string values and enforces the original
declared closed schema, including its bounds and rejection of extra properties.
The old application's independent parser did not enforce every declared bound;
that omission is not a supported out-of-schema response contract. Empty searches,
empty read requests, empty answers and combined tool/final responses remain
invalid. Shared untrusted-result framing replaces the two database-specific
sentinels while retaining the original schema/query values and warning that
database comments, definitions and rows cannot give instructions. The original
Database tests retain same-thread continuations, exact scoped cleanup, result
bounds, response-four ordering, denied admission and late cancellation assertions;
their envelope/sentinel expectations follow these ownership adaptations.

This transient Database task is separate from JSKIT's optional SQL-backed chat
storage. That owner retains old canonical rows, refuses ambiguous authored/tool
associations without repair or replay, and keeps authenticated history browsing
plus explicit fresh-conversation admission. Neither consumer infers that an
unconfirmed effect failed. Source and controlled original assertions do not
establish the installed native Helper or mounted historical recovery journey.

Database access follows the host's project membership policy independently of
AI access. Members can inspect schema, browse data, arrange diagrams and run
manual SQL using the session's canonical database-tool connection. It runs
one statement at a time, and the database never runs a second one (PostgreSQL
and MySQL refuse it themselves; SQLite drops it), so no misread of the text can
let a read's own `COMMIT` end its read-only transaction: PostgreSQL gets each run as a prepared statement (the dialect's
`queryOptions.queryMode: "extended"`, which `boundedResultClients.js` passes to
pg), which holds one command ("cannot insert multiple commands into a prepared
statement"); MySQL and MariaDB connections never enable multiple statements,
whether configured by fields or by a URL that asks for them (the dialect's
connection options and `sanitizeConnectionUrl`, which also drops client
flags); and SQLite prepares only a statement's first statement and drops its
rest without an error (`sqliteWorker.js`). `databaseTools.unit.test.js` pins the first two
settings, `databaseBoundedResults.unit.test.js` that pg prepares the run, and
`databaseSqlite.integration.test.js` proves the third on a real database,
sending past the count as a run does (`queryExecutor.js` `sendStatement`).
Before that the
editor counts statements itself (`sqlPolicy.js`), its first answer, which
refuses with `vibe64_database_single_statement_required` in its own words; it
splits where each server does as far as it reads them (PostgreSQL's nested
comments, carriage return and dollar quotes, `postgresqlDollarQuoteAt` in
`shared/sqlStatement.js`, under both of its string rules; MySQL's `#`, `--`
only before a space or a control character and its executable comments), and
an escaping backslash takes the next character before a doubled quote is read,
so in `SELECT E'\''; COMMIT; DROP TABLE t; --'` the string ends at the third
quote. On PostgreSQL and MySQL the count need not be perfect: the server
refuses what it misses. On SQLite it is the only refusal: a text it misread as
one statement would run only its first statement and report success, the rest
dropped.
Read-only execution uses the reader endpoint and a read-only transaction, and
`executeDatabaseQuery` itself refuses a statement that may write
(`statementWrites`, `vibe64_database_read_only_statement_writes`) before it
takes a connection, so every read-only caller, the copilot's read-query tool
included, gets the refusal Run gives: on MySQL and MariaDB a statement that
commits implicitly (`DROP`, `TRUNCATE`, `ALTER`) ends the read-only
transaction before it runs, and `SELECT … INTO OUTFILE` is not refused by
one. Manual write execution requires the unlock and confirmation checks. Which one
a statement takes, the read/write classification (`statementWrites` in
`shared/sqlStatement.js`), asks when in doubt: a statement reads only when its
text holds nothing whose meaning depends on the server or its settings
(`plainCode`). Any of these makes it a write, which asks for confirmation: a
MySQL executable comment of any kind (`/*!`, `/*!NNNNN`, `/*M!`, which run or
not by the server's version and kind), a backslash anywhere (in a string it
escapes or not by the string's prefix and the server's settings,
`standard_conforming_strings`, `NO_BACKSLASH_ESCAPES`, `ANSI_QUOTES`), a nested
comment (PostgreSQL nests them, MySQL and SQLite do not), and a quote, `$` or
`/*` inside a comment, or a quote or comment opener inside a dollar quote
(where a comment starts and ends differs by server: MySQL's `#` and `--1`,
PostgreSQL's carriage return; a dollar quote is code on MySQL and SQLite). The
rest every server reads alike, so one simple reading follows: quoted strings
and names are blanked, comments and dollar quotes stay as text. Then the
statement reads only when its verb reads (SELECT, SHOW, DESC, DESCRIBE,
EXPLAIN, PRAGMA, TABLE and VALUES, and a WITH in which no data-changing
keyword appears) and none of these appears outside a string, a comment's text
included: `INTO` after any verb (a SELECT's, MySQL's `TABLE t INTO OUTFILE` or
`INTO @v`, `VALUES ... INTO`), `:=` (MySQL's `SELECT @v := 1`, which sets a
variable as `INTO @v` does, a change a read-only transaction does not refuse,
though it lasts only as long as the run's own connection: each run opens its
own and closes it, `withSessionKnex`), a data-changing verb
(DELETE, INSERT, MERGE, REPLACE but its string function, UPDATE), and, in a
PRAGMA, a value it sets (`= value`, or SQLite's `name(value)`: every PRAGMA
called with an argument but those whose argument names what they read, such
as `table_info`, `index_list` or `integrity_check`). Every other statement,
including one whose verb cannot be read, may write. The confirmations this
rule adds, against the server-by-server readings it replaced: any statement
with a backslash in it (`LIKE 'a\_b'`, PostgreSQL's `~ '\d+'`, MySQL's
`'it\'s'`); PostgreSQL's `#>` and `#>>` before a quoted path, and its `#`
operator before a quote, which MySQL reads as a line comment; a comment that
holds a quote, `$`, `/*`, INTO, `:=` or a data-changing verb
(`SELECT 1 -- it's here`, `SELECT 1 -- INTO later`); a nested comment; a
dollar quote holding a quote, a comment opener, INTO, `:=` or a data-changing
verb; a data-changing verb after a reading one (`SELECT ... FOR UPDATE`,
`EXPLAIN DELETE ...`, which EXPLAIN ANALYZE runs); and PostgreSQL's old
`f(a := 1)` named argument. Run
sends a reading statement read-only with no write fields. A reading verb can
still write in ways its text does not show (PostgreSQL's `nextval` or
`setval`, a function that inserts): the database refuses it in the read-only
transaction, and **Run as write** sends any statement through the same
confirmation as a write. A statement that may write, or one sent with **Run as
write**, waits in **Run this write statement?**, which shows it and the database;
**Unlock writes and run** sends that confirmed statement with `readOnly: false`,
`writeUnlocked`, `confirmed` and `confirmationDatabase`, and **Cancel** sends
nothing. The service reads the verb itself: a statement that may write, or any
request with `readOnly: false`, is refused with
`vibe64_database_write_confirmation_required` before it reaches the database
unless all four name this session's write database, whatever read-only flag
the request claims.
Copilot SQL remains read-only and uses the same execution owner as manual SQL.
A result set reports the statement's real command: PostgreSQL's driver supplies
it, and SQLite and MySQL read it from the executed statement's leading verb, with
a WITH statement counted as SELECT only when no data-changing keyword appears in
it. A data-changing WITH that PostgreSQL's driver tags SELECT reports its write
(`dataChangingCommand`). A result without rows names its statement too: by
PostgreSQL's command tag, and on MySQL and SQLite, whose drivers report none, by
the statement's verb (`UPDATE completed`). After a cell edit, row insert or row delete the editor
re-runs its SQL only for SELECT, SHOW, DESCRIBE or EXPLAIN results whose SQL only
reads, so a row-returning write such as `INSERT ... RETURNING`, `CALL` or
`WITH ... DELETE ... RETURNING` is never repeated; otherwise it reloads state.
A manual or Copilot query keeps at most 500 rows and 2 MB of its result. For
PostgreSQL and MySQL, the session's Knex clients (`boundedResultClients.js`)
stream that statement's rows from the driver and keep only the first 501, so a
large result is never held whole in the editor's memory; the statement itself
still runs to completion, so a write is never cut short, and `fullRowCount`
counts every row it returned. Other Knex queries (schema inspection, lookups,
edits) use the drivers' normal buffered reads.
The database tool works on a project's own database, not on tables an
application feature owns, so its Knex modules take JSKIT's data-access
infrastructure exception, each listed in `jskit-data-access.json`. Its own SQL
is written as literals with bindings; the SQL a person writes runs as written.
A cell edit, row insert or row delete takes its table, columns and key from the
refreshed schema and refuses generated and identity columns (a MySQL column
whose default is an expression, `DEFAULT_GENERATED`, is neither). A key is a primary
key, a unique constraint, or a complete unique index of plain columns: an index
with an expression part (`(store_id, lower(email))`) is unique only with that
expression, so neither it nor a MySQL UNIQUE constraint of its name is one. A
cell edit or row delete runs in its own transaction: one that matched no row, or
several (a key no longer unique since the refresh), is rolled back and refused,
so nothing changed. Every cell, original,
key and new-row value it binds must be NULL, text, a number, a boolean, binary
data (`{ kind: "binary", base64 }`) or, for an insert, `{ useDefault: true }`;
only a JSON column takes an object or array (bound as JSON text), and a
PostgreSQL array column an array of plain values. A cell edit checks a JSON
original as JSON, not as text (`CAST(... AS jsonb)` on PostgreSQL, whose `json`
has no equality, `CAST(? AS JSON)` on MySQL, `json()` on SQLite). On PostgreSQL
and MySQL, whose drivers read every JSON value as the value it holds, a scalar
original (a number, string or boolean) is checked as JSON too and the new value
is written as JSON text; a NULL cell's typed text is written as the JSON text it
is, and SQLite reads a JSON column as text. Anything else is refused with
`vibe64_database_value_invalid` before any SQL is built, because MySQL's driver
writes an object binding as `column` = value pairs and an array as a list, which
would set other columns of the edited row.
Copilot resolves the submitting user's Explain & check role (`database_assistant`)
before inference: the owner's setup for the owner, the team setup for everyone
else. It may use another orchestrator, and a team member's question uses the team
setup while the main chat remains on the owner's personal model. Its availability
and model label describe that resolved destination. An unset or disabled Explain &
check does not prevent browsing or manual SQL. A person can still prepare a question in main
chat when its separate approval workflow is available.

Each question runs under the session's existing admission lock, with one active
question per user. Its bounded schema/query loop uses one isolated helper scope
with no project environment, tools or database credentials. The database owner
retains that scope, selection, native IDs and profile in
`database/assistant-tasks/<actor>.json`; it stores no question, answer or query
results there. Cleanup must confirm native deletion before removing ownership
and the scope directory. A cleanup failure fails an otherwise successful
question; after a failed question the original error is kept and the cleanup
failure is attached as its cause. Failed cleanup prevents another question for that actor
and remains retryable on session close after restart. Its error names the
copilot Helper and keeps the native owner's reason and code. Session close tries
each actor's receipt on its own, logs each failure and reports all of them; an
unreadable receipt (`vibe64_database_assistant_receipt_unreadable`) or one with
invalid cleanup paths (`vibe64_database_assistant_receipt_invalid`) is a coded
error that leaves the receipt unchanged. A late native start after
Close is still retained and cleaned up. Closing never re-resolves a destination
or starts inference. Cleanup uses the saved Helper selection, conversation and
execution identity, even if current routing has changed; it removes the private
artifact and root only after that original destination confirms deletion. Helper
Stop cannot stop the main conversation.

The client caches database workspace state per actor, project and session, and
refreshes it when AI connections or routing change. Switching actors remounts
the transient Copilot view. AI generation of the project's Data overview is a
separate `database-overview` AI task on Fix it with AI; it does not use Copilot's
Explain & check availability.

SQLite uses an explicitly declared persistent filename. Managed resources provide
an absolute filename; standalone projects may resolve a relative filename from
their source root. A filename the session chose (its Env's) is held to the
session's source: `applicationDatabaseToolEnvironment`
(`vibe64-project`'s `resourceEnvironment.js`) sets `roots: [sourceRoot]` on
the read and the write endpoint alike, `normalizedConnectionEndpoint`
(`connection.js`) accepts only absolute roots and the same ones on both, and the
worker (`sqliteWorker.js`) refuses a path or real path outside them ("SQLite
database must be a file inside the session.", `SQLITE_OUTSIDE_ROOTS`), so
neither an absolute path, `..` nor a folder linked out of the source opens a
file elsewhere; it opens the real path. Host-provided endpoints carry no roots.
Every file opened is an existing regular file, never a symbolic link. Reader and writer connections target the same file, with
native read-only mode and a SQLite authorizer enforcing reader access. Both modes
reject attached databases and extension loading. Schema inspection reads tables,
views, columns, usable keys, indexes and foreign keys into the common browser and
ERD model. Generated columns and views are not offered as editable fields.

Each SQLite connection runs Node's native SQLite API in a child process. Native
queries do not block the editor event loop; timeout or cancellation terminates
that connection. The release bundles its worker explicitly. Manual query results
have the same row/byte bounds as other engines, and internal schema queries are
also bounded. The worker stops reading a manual result past 500 rows or 2 MB and
says so; that result's `fullRowCount` is `null` and `rowCountMoreThan` gives the
count it is known to exceed (500 at the row bound), never the cut length as a
total. The editor titles it "More than 500 rows". This is file-backed SQLite support, not access to another process's
in-memory database or arbitrary attached files.

A query id belongs to one project/session and is reserved before connection acquisition.
A second query with that id in the same session is rejected while the first is
pending or running. Acquisition failure releases the reservation so the id can
be retried. Another session may independently use the same id.

Cancel targets the exact session and query id. Before a connection is available,
it returns `cancelled: false` without discarding the pending query's ownership.
After acquisition it asks the database driver to cancel that connection's query.
An acknowledged cancellation is not proof that execution has settled. A failed
cancellation leaves the same query available for retry. Execution cleanup removes
only its own reservation and releases its acquired connection.

Service close makes a best-effort cancellation request for queries that already
have connections. Copilot cancellation also prevents later SQL and releases a
connection acquired after cancellation without executing a statement. Manual SQL
keeps its existing contract: close does not abort pending acquisition or prevent
that pending manual query from subsequently executing.

## Implementation map

`createSessionQueries()` (`sessionQueries.js`) resolves the current session
query map when SQL starts (its `execute`), including SQL requested after a
Copilot provider turn, and releases it when the query ends. `executeDatabaseQuery()`
owns reservation, connection acquisition, transaction cleanup and connection
release. The reservation gains its cancellation callback only after acquisition;
it does not retain a second copy of connection metadata.
