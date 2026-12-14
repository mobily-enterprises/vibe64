// The project page supplies its Reopen to what it shows, so a closed project's Preview can reopen it the same way the
// page's own notice does.

/**
 * @typedef {object} Vibe64ProjectReopen
 * @property {() => unknown} reopen The page's reopen of its project.
 * @property {import("vue").Ref<boolean> | boolean} reopening Whether that reopen is under way.
 */

const VIBE64_PROJECT_REOPEN_KEY = Symbol("vibe64-project-reopen");

/**
 * What a host without a project page supplies: no Reopen, so the Preview offers none.
 * @type {Vibe64ProjectReopen}
 */
const NO_PROJECT_REOPEN = Object.freeze({ reopen: () => false, reopening: false });

export { NO_PROJECT_REOPEN, VIBE64_PROJECT_REOPEN_KEY };
