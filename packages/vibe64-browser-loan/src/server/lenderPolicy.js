// Who may lend their browser: one of the two hooks a host composition may provide (the other is the editor addresses
// the extension pairs with). A host that signs people in, and has members, gives its own rule on this token; without
// one, the local editor's applies: the person at this computer lends from their own editor.
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { isLocalStudioRequest } from "@local/vibe64-core/server/localStudioRequest";
import { currentActorUser } from "@local/vibe64-execution/server";

import { UNTIL_STOPPED } from "../shared/browserExtension.js";

const BROWSER_LOAN_LENDER_POLICY_TOKEN = "vibe64.browser-loan.lender-policy";
// The longest loan with an end: its timer's delay must fit a timer (2^31 - 1 ms), or the loan would end at once.
const LONGEST_LOAN_MINUTES = Math.floor((2 ** 31 - 1) / 60_000);

/**
 * The lender admit answers. For a lend, a host that signs people in also gives `whileSignedIn(end)`: it calls `end`
 * when the sign-in that lent ends (sign-out, a new sign-in in that browser, the person disabled), and answers the
 * release the loan calls when it ends first.
 * @typedef {{ username: string, displayName: string, whileSignedIn?: (end: () => void) => () => void }} BrowserLender
 */

/**
 * The host's rule for who lends. admit answers the lender, or throws an AppError that says why not; the loan, its Stop,
 * its status and the site lists each call it, naming the operation, so a host can ask more of one (a recent sign-in to
 * lend) than of the others.
 * @typedef {object} BrowserLenderPolicy
 * @property {(request: { operation: "lend" | "stop" | "status" | "site-lists", request: object | null,
 *   vibe64User: { username?: string, displayName?: string, role?: string } | null,
 *   context: { colleague?: unknown, channel?: string } }) => Promise<BrowserLender>} admit
 * @property {ReadonlyArray<number | "until-stopped">} durations the loan lengths offered, in minutes
 */

/**
 * Refuses a host policy without admit or without lengths to offer, or with one longer than a timer can wait. A
 * missing one is null.
 * @param {BrowserLenderPolicy | null} policy
 */
function assertLenderPolicy(policy) {
  if (!policy) return;
  const durations = Array.isArray(policy.durations) ? policy.durations : [];
  const valid = durations.length > 0 && durations.every((duration) =>
    duration === UNTIL_STOPPED || (Number.isInteger(duration) && duration > 0 && duration <= LONGEST_LOAN_MINUTES));
  // readable-check: allow method-probe - input validation: a host's lender policy must have admit()
  if (typeof policy.admit !== "function" || !valid) {
    throw new TypeError(`Vibe64 browser lender policy must have admit() and durations of whole minutes, at most ${LONGEST_LOAN_MINUTES}, or "until-stopped".`);
  }
}

/**
 * The lender the policy admits for an operation, from the action's trusted user and context, or its refusal.
 * @param {BrowserLenderPolicy} lenderPolicy
 * @param {"lend" | "stop" | "status" | "site-lists"} operation
 * @param {object | null | undefined} vibe64User
 * @param {{ requestMeta?: { request?: object } }} context
 */
function admitLender(lenderPolicy, operation, vibe64User, context) {
  return lenderPolicy.admit({ operation, request: context.requestMeta?.request || null, vibe64User: vibe64User || null, context });
}

/**
 * The local editor's rule: the person at this computer, from their own editor's page. Never Colleague or an
 * automation, which act for a session's AI, not for the person; never a request from another computer, unless the host
 * signed its person in. The lender is the editor's own account, the actor the session's helper commands carry here, so
 * only this person's sessions drive the browser.
 * @param {{ localhostCheckBypassed: boolean }} check
 * @returns {BrowserLenderPolicy}
 */
function createLocalLenderPolicy({ localhostCheckBypassed }) {
  async function admit({ request, vibe64User, context = {} }) {
    if (context.colleague || context.channel === "automation") {
      const message = "The browser is the person's alone to lend: Colleague cannot lend or stop it.";
      throw new AppError(403, message, { code: "vibe64_browser_owner_page_required" });
    }
    if (vibe64User) {
      if (vibe64User.role !== "owner" || !vibe64User.username) {
        throw new AppError(403, "Only the workspace owner can lend their browser.", { code: "vibe64_owner_required" });
      }
      return { username: vibe64User.username, displayName: vibe64User.displayName || vibe64User.username };
    }
    // Only the user admit is given lends as a signed-in person: one found on the request does not make it this
    // computer's, so the request is checked as anyone's (as actionContext.js's local owner is).
    if (!request || !isLocalStudioRequest(Object.create(request, { vibe64User: { value: null } }), { localhostCheckBypassed })) {
      throw new AppError(403, "Lend your browser from the editor on this computer.", { code: "vibe64_browser_local_request_required" });
    }
    const { username, displayName } = currentActorUser();
    return { username, displayName: displayName || username };
  }

  return Object.freeze({
    admit,
    durations: Object.freeze([15, 30, 60, UNTIL_STOPPED])
  });
}

export { BROWSER_LOAN_LENDER_POLICY_TOKEN, admitLender, assertLenderPolicy, createLocalLenderPolicy };
