// The types of Genesis results this boundary returns, which its readers share.

/**
 * One pass in Genesis's list (contract genesis.passes.v1). Genesis's entries also carry skill and stackGuidance, which
 * its own prompt uses.
 * @typedef {object} GenesisPass
 * @property {string} id the Genesis prompt task the pass runs
 * @property {string} title its name, as the person reads it
 * @property {string} description one line on what it does
 * @property {{ when: string, hint: string }} recommend when Genesis advises running it: "after-change", "periodic", or
 *   "on-request" for a pass that runs only when a person names it (the Visual identity and the UI masterclass pass), and
 *   a line saying so; a Genesis up to 1.10.41 gives the Visual identity "first-version" instead, which Vibe64 reads as
 *   "on-request". Vibe64 decides when to suggest a pass, and never suggests, ticks After a plan for or runs in several
 *   passes one that runs only when named
 * @property {string} request the pass's own request, over the whole app
 * @property {string | null} lastRun when it last completed, from Genesis's committed record (a UTC ISO time), or null
 * @property {string | null} unavailable why the Genesis serving the project cannot run it, or null
 * @property {{ id: string, label: string, request: string, files?: number, lines?: number, commit?: string }[]} runs
 *   the runs Genesis offers now, none while the pass is unavailable: "whole", and "since-last" while its `commit` is in
 *   HEAD's history (the commit the pass's last completed run started from; an earlier Genesis gives the commit that saved
 *   its record), from which Vibe64 counts the files changed since. An earlier Genesis also offers "deep", which Vibe64
 *   never sends. A run may carry the files and lines it reads, which its label shows. Run sends a run's request verbatim,
 *   and Genesis records the pass only for these requests
 * @property {{ request: string, deep: string | null } | null} sinceBase the requests of a run over the changes since a
 *   base commit Vibe64 chooses (`{base}` standing for it), which Genesis never records; null for a pass that runs only
 *   when a person names it, and for one the Genesis serving the project cannot run
 */

/**
 * The Master pass in Genesis's list: it runs `passes` (pass ids, in its order) deeply, one after another, and
 * `lastPasses` are those it ran when it last completed. `onlyWhenNamed` (Genesis 1.10.35 on) lists the passes it runs
 * only when its request names them, which `passes` leaves out: the UI masterclass pass, and the Visual identity from the
 * Genesis after 1.10.41. Each of its `runs` ("whole", then "since-last" once one has
 * completed) carries `request`, for every pass, and `selectedRequest`, whose `{passes}` the chosen passes' titles
 * replace, comma-separated, with its size in `files`, `lines` and its label.
 * @typedef {{ id: string, title: string, description: string, request: string, lastRun: string | null,
 *   lastPasses: string[] | null, unavailable: string | null, passes: string[], onlyWhenNamed?: string[], runs: object[] }}
 *   GenesisMasterPass
 */

export {};
