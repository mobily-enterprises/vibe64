# Database relationship exploration

The database diagram makes a session's refreshed schema navigable without
requiring every table and field to be read at once.

## Sources

- `packages/vibe64-database-tools/src/client/components/DatabaseErd.vue`
- `packages/vibe64-database-tools/src/client/composables/useDatabaseErd.js`
- `packages/vibe64-database-tools/src/client/erdFlowGraph.js`
- `packages/vibe64-database-tools/src/client/erdLayoutWorker.js`
- `packages/vibe64-database-tools/src/client/browser.js`
- `packages/vibe64-database-tools/src/client/components/DatabaseErdNode.vue`
- `packages/vibe64-database-tools/src/client/components/DatabaseTableList.vue`
- `packages/vibe64-database-tools/src/client/components/DatabaseErdEdge.vue`
- Main: `packages/vibe64-database-tools/src/client/components/Vibe64DatabaseWorkspace.vue`
- `packages/vibe64-database-tools/src/client/components/DatabaseNavigator.vue`
- `packages/vibe64-database-tools/src/client/composables/useDatabaseDiagramLayout.js`
- `packages/vibe64-database-tools/src/client/composables/useDatabaseColleagueView.js`
- `packages/vibe64-database-tools/src/shared/databaseOverviewPrompt.js`
- `packages/vibe64-database-tools/src/client/composables/useVibe64DatabaseTools.js`
- `src/components/studio/vibe64-session/Vibe64AutopilotView.vue`
- `src/components/studio/vibe64-session/Vibe64AutopilotProjectPanel.vue`
- `packages/vibe64-database-tools/src/shared/erdModel.js`
- `packages/vibe64-database-tools/src/shared/sqlQuoting.js`
- `packages/vibe64-database-tools/src/shared/erdRelationships.js`
- `packages/vibe64-database-tools/src/shared/erdRouting.js`
- `packages/vibe64-database-tools/src/client/workers/erdLayout.js`
- `packages/vibe64-database-tools/src/client/workers/erdLayout.worker.js`
- `packages/vibe64-database-tools/src/server/sessionState.js`
- `packages/vibe64-database-tools/src/server/erdLayout.js`
- `packages/vibe64-database-tools/src/server/service.js`
- `packages/vibe64-database-tools/src/server/events.js`
- `packages/vibe64-database-tools/src/client/components/DatabaseOverview.vue`
- `packages/vibe64-database-tools/src/client/composables/useDataOverviewMap.js`
- `packages/vibe64-database-tools/src/client/components/DatabaseOverviewEdge.vue`
- `packages/vibe64-database-tools/src/client/dataOverviewModel.js`
- `packages/vibe64-database-tools/src/shared/dataOverview.js`
- `packages/vibe64-database-tools/src/server/dataOverview.js`
- `packages/vibe64-terminals/src/server/agentDatabaseCommand.js`
- `packages/vibe64-genesis/src/server/promptContext.js`

## Public contract

Overview exposes **Review N ungrouped tables** directly. It requests an exact
review of the current Other tables membership, including previously reviewed
tables, while preserving existing actors and manual choices. Actor details and
Other tables have a labelled **Data overview** header control; Escape
also closes them. MySQL/MariaDB default table SELECTs omit the database prefix;
PostgreSQL retains schema qualification. Other authored SQL remains unchanged.

Overview, ERD and Data selection lives in the Database URL's `databaseView` query
parameter. An absent or invalid value selects Overview without rewriting the
URL on mount, so initial loading cannot cancel navigation away. Manual view changes
update that selection, and reopening a warm route restores it. Switching the
three views preserves the mounted SQL draft and diagram state; disposing or
reloading the workspace does not persist an unsaved SQL draft. A new Subsystems table request selects ERD
through the same owner and updates the URL; its old request cannot override later
view navigation. Hidden workspaces defer route selection until active.

The active workspace publishes only its project/session identity, selected view
and loading/unavailable/workspace state, plus the selected table identity in Data,
for Colleague. Publication ends on hiding
or disposal, and never includes SQL, column details, rows or driver errors.
Colleague can request one of those views through its existing navigation action;
the browser acknowledges the matching loaded workspace, not merely its URL.
A failed database load cannot be acknowledged as a selected workspace. Data keeps
its ordinary initial table-read behavior and existing draft-preservation rules;
view selection is not a request to run authored SQL.

Colleague can also request an exact fully qualified table through the workspace's
existing table-opening operation. The host opens Overview first, avoiding an
unrelated first-table query, then selects the requested table in the matching
loaded workspace. Missing tables, inactive/disposed workspaces and running queries
fail selection. A first visit uses the ordinary read-only table query; returning
to a visited table restores its mounted draft and results without executing that
draft. The acknowledgement reports the actual Data/table selection, not query
success. The table identity stays local to the mounted workspace; it is not a
new persisted selection or part of the URL. Reload uses the normal initial table.

Automatic database reads follow the visible Database pane. A retained hidden
workspace defers automatic table opening until it is active again, including
when schema data arrives after leaving. Returning to the same selected table
keeps its mounted SQL draft and results rather than running that table again.
Putting Copilot SQL, a snippet or a history entry into the editor preserves that
SQL on the first Data visit. It waits for Run; initial table selection cannot
replace it with a default query or execute it automatically.
The editor and server build a table's default query with the same shared
`defaultTableQuery()`: MySQL names the table alone, other engines qualify it by
schema. The server recognises an automatic run of that exact query and leaves it
out of query history.
When a command finishes after the workspace is hidden, its follow-up state
reload also defers to normal activation. The command keeps its result without
creating an unavailable-resource error behind the hidden pane.

Given the selected session's schema snapshot and its shared saved
diagram, the ERD starts in Keys only mode unless another mode was saved. Initial
loading uses one small, faint table skeleton and a politely announced Preparing
diagram label, with the canvas geometry reserved. Its short delayed fade avoids
flashing on quick openings; reduced-motion users get a static indicator. The table list
and faded overview stay visible while an actor's diagram is prepared.
All columns, per-table expansion, and collapse change visible detail without moving
any table or changing the camera. Extra fields may overlap neighbouring cards;
they never trigger automatic arrangement, even for very large tables. Fit and
Reset positions remain explicit controls. Search finds
tables or columns, reveals the matching field, and centres its table. Selecting
a table highlights its immediate relationships and linked fields, keeping that
table and its immediate neighbours fully opaque while dimming unrelated tables.
With no selection, all tables are opaque. Hovering a connection adds endpoint
and field highlights without dimming tables or replacing the clicked selection;
clearing selection restores all tables. This applies to the full and scoped ERD.
Highlighting updates the existing graph objects in place, without reparsing every
node and edge on pointer movement. Immutable schema metadata stays outside deep
Vue reactivity; replacing the schema snapshot still rebuilds the diagram.
The camera (zoom and pan) is each viewer's own: zooming and panning save
nothing, and no shared save carries it, so a pan never makes other viewers
reload. Table moves and explicit layout changes save immediately; undo steps
and saved views keep their own camera.
Focus hides
everything except that table and its immediate neighbours. Open data retains
the database workspace's table-selection operation.

Connections point from referenced parent columns to child foreign-key columns.
Every pair in a composite foreign key is drawn and selects the same constraint.
Selected or hovered connections show endpoint multiplicity; the inspector lists
all field pairs and delete/update actions. Multiplicity derives from known
unique keys and nullability, never implies that a parent must have children,
and marks unknown nullability with `?`. Optional or unknown-requiredness links
are dashed. Collapsed tables use header ports instead of pretending their
hidden fields are visible.

Reset positions uses port-aware orthogonal layout within automatic relationship
neighbourhoods or user-named groups, packs those groups with space between them,
and separates disconnected tables. Named membership takes precedence over
automatic membership. Pinned tables cannot be dragged and retain their exact
positions on Reset; other cards are placed outside occupied bounds. Connection
routing also runs in the worker, keeping typing and navigation responsive while dense schemas are arranged. It checks clear corridors before
a bounded obstacle-grid search. Clear corridor candidates penalize shared
horizontal/vertical runs and crossings; the fallback search prioritizes progress
towards the target and card clearance so crossing costs do not consume its budget.
A route that exhausts the search budget
remains visible with the same notice as an obstructed route. Enclosed endpoints
are detected without searching for an impossible path. The router does not promise a crossing-free graph or clear routes through overlapping
pinned cards. An obstructed-route notice explains how to recover. Worker
failures use an announced basic arrangement where available, or show an error
with Retry; they do not silently claim the recommended layout succeeded.

During dragging, incident paths use inexpensive temporary corridors while
unchanged unrelated routes remain stable. Pending worker updates are coalesced;
only the latest graph can be applied. Superseded routing completions do not save
or start moving the camera, and only the current restore or arrangement unlocks
controls. Acknowledging an unchanged saved graph does not reroute it or disable
its controls. Drop reroutes paths obstructed by the moved
card and persists positions. Undo/Redo retains up to 30 diagram snapshots for
the mounted view, including moves, Reset, display/focus/group changes and
loading a saved view; it does not undo saving or deleting named views.

Up to 20 named views store positions, pins, groups, focus, column display, and
viewport. Saving an existing name replaces that view with a visible notice.
Views and the current layout belong to the session, not an individual user.
Positions, pins, groups, focus and display choices are saved in one shared
session artifact, separate from database tables and the schema snapshot. A
successful save sends a project/session-scoped refresh hint. Other active
viewers reload protected state and apply the layout without saving it back;
hidden workspaces catch up on activation. A remote move leaves the viewer's
current camera and selection alone. Reload restores the exact positions, even
if cards overlap, and fits the diagram; automatic placement only moves new
tables unless Reset positions was requested. Writes are serialized and assigned
increasing revisions; older refreshes cannot replace newer acknowledged layouts,
and acknowledging a viewer's own save never undoes a change that viewer made since.
A viewer's save names the revision the server last acknowledged to it, or the
one it took from the server; a newer layout that arrives while its saves wait is
taken, revision and all, only once they end. A save made while another viewer or
an agent changed the layout is therefore refused
(`vibe64_database_erd_layout_conflict`, "The diagram changed meanwhile…") and the
viewer takes the newer layout, so no save overwrites a change it did not see.
Reading the layout only reads and normalises that shared artifact; it never writes.
SQL history and snippets remain user-specific. Fullscreen keeps
controls, menus, and dialogs inside the fullscreen element.

Diagram controls use one compact search/Fit/options toolbar in the shared ERD.
The options surface retains column modes, table filtering, reset, undo/redo,
saved views, named groups and fullscreen; choosing a saved view closes Saved
views and the options at once (Vuetify's own nested close would shut options
again 80 ms later, even when reopened meanwhile). Filter labels distinguish all tables,
automatic clusters around named tables, named groups, connected tables and
unconnected tables. Only active filters occupy a chip row. The overview hides
its toolbar while a concept is expanded, and puts occasional overview actions
and connection visibility in its own options menu. Concept editing/promotion
is available through the scoped ERD's options slot, using the existing editor.

Opening a resolved table from Subsystems switches to the ERD, reveals and focuses
that table after layout is ready, and preserves a return to the selected subsystem.
This navigation does not execute a table-record query. PostgreSQL schema inspection
also records its current default schema for exact subsystem reference resolution;
older snapshots remain unresolved for default-schema references until refreshed.

## Implementation map

Overview is the default Database view, followed by ERD and Data. Opening Overview or ERD does not automatically query table records; Data admits the first table query when selected.

The Overview tab uses a source-owned `data-overview.json` definition:

```json
{"version":1,"actors":[{"table":"public.bookings","name":"Bookings","description":"Bookings with invoice groups and their checklists and transactions","tables":["public.bookings","public.invoice_groups","public.checklists","public.transactions"]}]}
```

Membership is explicit and independent of relationship distance. Each table has
one home; genuinely shared concepts can be separate actors. Every actor includes
its main table. Persisted references come from the `reference` fields returned by
`vibe64-helper database overview --json`: MySQL uses database-relative table names and
`table:constraint` relationships; PostgreSQL retains `schema.table` and
`schema.table:constraint` so same-named tables in different schemas stay distinct.
The server resolves the stored definition to current physical identities for the
UI and removes the selected MySQL database prefix when saving. This covers actor
roots, membership, reviewed tables, rings, positions and main relationships;
the inspected schema, detailed ERD and SQL identities stay fully qualified.
A MySQL definition that names tables with a database prefix is invalid: the UI
shows that MySQL table references must omit the database name and keeps all
physical tables available, while the authoring command still returns the
original definition. Reads never rewrite project source or guess that a missing
table was renamed. A PostgreSQL partition is part of its parent table, which
the schema inspector reads from the catalog (`pg_inherits`, partitions only)
and records as the partition's `partitionOf`, its root table through nested
partitioning. The definition lists only the parent; partitions, however many
are added or dropped, are left out of the overview's schema and coverage and
never count as Other tables or missing. MySQL's partitions are not tables of
their own and SQLite has none. Unassigned
tables appear under Other tables, and missing references remain visible as a
warning until reviewed. An invalid definition falls back to all tables in Other
tables with its error visible. Opening each actor exposes every current table
exactly once across the groups.

Opening an actor leaves the map mounted at its exact viewport and positions,
reduces its opacity, and layers a scoped `DatabaseErd` over it. This is the existing
ERD component with the group's physical tables. Incident FK metadata preserves
the normal key columns and icons; the existing router draws only relationships
whose two endpoints are visible in that group. The existing worker uses shared rectangular rings to
centre the main table and distribute its supporting tables around it. Tables in this scoped mode and the full ERD can be dragged by their headers. Search, fields,
selection, highlighting, focus, zoom and other ERD interactions use the same owner.
The shared `DatabaseTableList` renders tables and fields in both the database
navigator and the scoped layer; ERD selections update its selected table, and its
table/field choices locate the corresponding ERD content. Scoped layout/view state
is kept only in the mounted overview, separately per actor, and is never written
over the shared full ERD layout. The overview and detail view share one stable
heading and toolbar row. Physical tables fade in only after layout, routing and
the initial camera fit finish. Close details or Escape restores the unchanged
overview, including after clicking empty diagram space. Late worker completions
cannot reopen it.

Optional `mainRelationships` lists portable schema foreign-key references chosen for their
business significance. The overview normally draws only these, bundled by directed
actor pair. All connections exposes the complete cross-actor FK graph. Definitions
without a selection show all connections with guidance to review them with AI;
an explicit empty selection shows none. Missing FK IDs produce a schema-drift
warning. Neither the underlying schema nor the full/actor ERD loses relationships.
Inspection names actual endpoints and constraints rather than asserting inferred
main-table cardinalities. Shared ownership, authorship and infrastructure references
normally stay out of the main view unless meaningful to the application.

AI-authored `rings` choose business actors at the centre and supporting actors
clockwise farther out. The worker fills spare cells in compact rectangular rings
before expanding, with at least 64 pixels between cards. Collapsed cards start at
360 pixels wide; their area reflects table count and is capped at twice the
smallest card. Other tables fill remaining ring space. Connections use facing
card sides and 24-pixel obstacle clearance. Without authored
placement, larger groups start nearer the centre. Fit shows the entire map; opening
and closing a scoped ERD never refits it. Overview uses the full workspace width,
including intermediate sidebar breakpoints and chat/copilot layouts. Unchanged
refreshes retain zoom without another routing request.

Dragging a collapsed actor moves the concept itself; dragging a scoped table
moves that physical card within its actor’s retained diagram. During movement, incident connections use the existing Vue Flow inexpensive
path calculation. Routing keeps the existing cards and connections mounted at
their displayed positions; it never exposes the temporary layout grid. A new
gesture retires older routing replies. Saving and routing do not disable dragging:
successive drops retain the latest local positions while source writes run in
order, coalescing intermediate drops. Each next write uses the preceding save's
acknowledged hash, so a concurrent source edit still conflicts. Save acknowledgements
and routing replies do not rewind a newer drag or the camera.
Drop reroutes in the worker and saves optional `positions`, keyed
by actor main table or `other-tables`, through the same hash-protected overview
operation. Saved positions override automatic placement, including after a reload or
connection-visibility change. Reset actor positions clears these overrides and fits
the compact arrangement, without changing membership or AI rings. A stale save cannot overwrite another editor;
failed saves restore the current persisted arrangement and use command feedback.
These positions belong to the overview source, never the full ERD layout. Actor
edits prune overrides for removed actors; incremental AI review preserves them.

Edit actors writes the definition through the existing source editor with a
content-hash conflict check, including when two viewers have old forms open.
It does not write database records. Definitions belong to each session's source
and follow ordinary Save/Update versioning. Overview reload and schema refresh
reread the file; successful saves/refreshes notify other active database viewers.

Make main actor promotes an internal table into its own group. Edit or merge actor moves an actor and all its tables into another actor, through the same reviewable editor and conflict check. These changes preserve review history and keep authored rings valid.

Create/Review with AI offers Not abstract (one actor per table), Balanced (normally 5–10 business concepts), and Very abstract (normally 3–5 domains). These are semantic targets, not hard caps; AI also selects main business connections by real FK IDs. Users choose full regeneration, which explicitly replaces authored choices, or new-tables-only generation, which preserves existing actors and manual adjustments. `reviewedTables` records reviewed names, including tables deliberately left under Other tables; only unseen names are pending. Older definitions treat assigned tables as reviewed without assuming that unassigned tables were considered. AI instructions cover both classification and logical radial placement.

Create/Review with AI and Review N ungrouped tables start the `database-overview`
[AI task](../conversation/ai-tasks.md), which works with source-write permission.
The request is built once, in `shared/databaseOverviewPrompt.js`, for that task and
for the main chat's draft when the fix assistant is unavailable. The task's check
reads the overview back through the database service: it is Done once the file
is present and valid against the refreshed schema and, for a whole or new-tables
review, no table is left unreviewed; otherwise the AI continues in the same
conversation. Overview reloads when the task is Done. `vibe64-helper database overview --json` returns the schema,
current definition, coverage, warnings and complete authoring instructions through
the bound session bridge. Instructions ask the agent to inspect relevant models
and documentation, preserve authored choices, classify new tables and repair
renamed/removed references. They explicitly permit either broad multi-hop actors
or smaller actors linked by the actual relationships. The normal managed agent
guide carries the maintenance entry point for every assistant: with the managed
database refresh, it gives the overview and ERD authoring rules, keeping
`data-overview.json` current as the schema changes, and
`vibe64-helper spec database-diagrams` lists the same texts. Rendering
and coverage checks are deterministic and make no AI calls. Routine agents refresh
the schema after database changes; an already-running conversation receives new
stable guidance at its normal context-refresh boundary.

The definition accepts version 1, up to 2000 actors and 2000 assigned/reviewed tables,
with a 256 KiB file limit. The ERD places, and the overview's coverage counts,
at most the schema's first 2,000 tables (`DIAGRAM_TABLE_LIMIT`, what a saved
layout and a definition hold), and both say "Showing 2,000 of N tables." when
there are more: coverage's `total` counts the covered tables and `tableCount`
every table, so a new-tables-only review finishes. A table past them that an
actor names is not reported missing. It rejects duplicate membership, absent main tables,
unknown properties and invalid text. Files must be regular source files, not
symlinks. Invalid files keep table access available rather than failing the whole
Database pane.

`erdModel.js` owns column visibility, cardinality, one-hop focus, deterministic
neighbourhood grouping, and collision placement. The layout worker supplies
ELK fixed-port routes as well as node coordinates. `erdRelationships.js` assigns
per-column handles and accepts clear worker routes; `erdRouting.js` repairs
cross-group and moved routes using obstacle-aware orthogonal routing with
lane-sharing penalties. Applying routes keeps typing responsive on dense schemas
by drawing each connection once: the cards' ports are set on the data Vue Flow
shares and measured first, and only then are the connections handed over. Ports
are plain elements Vue Flow measures as handles, connection ends are looked up in
strict mode among their own kind of port, cards and connections receive only the
values they draw, each connection draws its two paths itself, and immutable key
sets, ports and route points stay outside Vue's deep reactivity. Connection labels
name their tables from one name map per schema (`erdTableNames`), so each drag
frame's relabelling costs one lookup per connection, not a scan of every table.
`sessionState.js` normalizes bounded layout/view data and stores the shared
diagram through the existing session artifact boundary.

## Data navigation and agent layout access

Overview, full ERD and Data are instantiated on first use and retained in one
workspace grid cell. Visibility, inertness and a reduced-motion-aware fade select
the active view without destroying diagram state. Open data records one return
view/label and focus target; Back reveals that exact diagram. Workspace reloads
with the same schema identity do not rebuild it. Actual schema refreshes preserve
the camera; only initial layout and explicit Reset/Fit arrange the view.
Scoped layouts remain browser-local per actor and survive Data navigation; they
are not persisted across a page reload. The full layout remains session-shared.
The table list scrolls only its own container when selection, visibility or
filter results change. Open data selects Tables and clears the old sidebar search.

`vibe64-helper database erd --json` inspects the bound session’s main ERD. It returns
positioned/visible table rectangles, field names, pins, scope, actual FK
endpoints, routed polyline points, lengths, bends, detour ratios and obstruction
counts. It explicitly distinguishes visible from total relationships. Hidden
tables are named only (`visible:false`). Above 300 visible tables (about 250 KB
of an agent's context) every table is named only, no paths are listed, the
metrics stay, and a `notice` asks the agent to have the person focus a table or
show one table group first. Open the
ERD once to create its initial saved positions. It uses the same shared node
geometry, visibility and routing functions as the browser. Saved connection paths
retain readable manual arrangements and survive reload; changed endpoints or
obstructed paths are rerouted. This is layout inspection, not a database row query.

`vibe64-helper database erd apply --json < moves.json` accepts
`{"revision":7,"moves":[{"table":"public.orders","x":400,"y":200}]}`.
The `--json` flag can appear before, between or after the command words.
It refuses a field the batch (`revision`, `moves`) or a move (`table`, `x`, `y`,
`pinned`) does not read, and a missing one it needs, naming the fields it takes,
before anything moves (`refuseUnreadFields`).
It validates all table identities, coordinates and pins before saving. Explicit
`pinned:false` is required to move a pinned table. The existing serialized layout
writer checks the inspected revision atomically; a conflict leaves the saved
layout untouched. Other nodes, groups and named views are retained.
The result includes recalculated paths/metrics and `previousMoves` for reversal
against the new revision. Open diagrams receive the ordinary shared refresh event;
a remote arrangement also creates a local Undo checkpoint. The agent must inspect
the resulting paths before claiming readability improved. It cannot alter schema
or records through these commands. Overview authoring remains a separate operation.
