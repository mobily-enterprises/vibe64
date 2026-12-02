// Which kinds of unit the exec helper starts for the workspace daemon see only their own view (executionView.js): the
// one table the helper starts each unit by and answers `session-reach` from, and the editor's gateway names a view by
// (request.js). It imports nothing, so the editor reads it without the helper's other modules.
//
// A kind is one of executionIdentity.js's MANAGED_EXECUTION_KINDS, and each is:
// - "viewed": its unit sees the folders its request's view names, and when the request names none, none of the
//   daemon's folders at all (an empty view), so a caller that forgot its view fails closed: its working folder in the
//   daemon's folders starts nothing, with a refusal naming the fix. The gateway gives every such command of the
//   daemon's that names no view its allowedRoots as its writable folders.
// - "not yet": a unit whose request names no view keeps the daemon's folders, the private parts hidden; session-reach
//   names it until it is viewed.
// - "exempt: <why>": it needs no view; the reason says why.
// A person's units and a Staging account's are outside views, whatever their kind, and managed services start through
// their own operation (serviceOperations.js).

const VIEWED = "viewed";
const NOT_YET = "not yet";

const UNIT_VIEWS = Object.freeze({
  // A project's code and its packages, which the session's AI and its source decide: an AI's command, a test run, a
  // build, Workspace setup and the editor's own commands in a session's or project's folders.
  job: VIEWED,
  // A Preview, a project service or an output target's launch: the project's own server.
  preview: VIEWED,
  // A managed browser, which loads the project's pages.
  browser: VIEWED,
  // The browser-test wrapper, which runs in the session's source with what that source declares.
  control: VIEWED,
  // A long-running service of the daemon's: nothing starts one today, so one that names no view fails closed.
  service: VIEWED,
  // The engines' units (an agent's provider, its sign-ins in the daemon's home) and the AI Terminal's and sign-in
  // terminals' units keep the daemon's home until their own view keeps the home and lists the rest.
  assistant: NOT_YET,
  terminal: NOT_YET
});

/** The kinds whose unit, its request naming no view, sees none of the daemon's folders. */
const VIEWED_EXECUTION_KINDS = Object.freeze(Object.keys(UNIT_VIEWS).filter((kind) => UNIT_VIEWS[kind] === VIEWED));

export {
  UNIT_VIEWS,
  VIEWED,
  VIEWED_EXECUTION_KINDS
};
