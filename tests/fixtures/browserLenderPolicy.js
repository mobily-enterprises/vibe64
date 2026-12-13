// A host's lender policy, as a host that signs people in and has members writes it: only the workspace owner lends,
// stops the loan and keeps the site lists, on their own page (never a member, Colleague or an automation), and lending
// needs a sign-in less than 5 minutes old. Every member sees the banner; only the owner sees the loan's details.
import { AppError } from "@jskit-ai/kernel/server/runtime/errors";

const FRESH_SIGN_IN_MS = 5 * 60_000;
const HOST_LOAN_MINUTES = Object.freeze([15, 30, 60]);

/**
 * @param {{ signedInAt?: (request: object | null) => Promise<string>, signInUrl?: string, now?: () => number }} [options]
 */
function ownerLenderPolicy({ signedInAt = async () => "", signInUrl = "", now = Date.now } = {}) {
  async function admit({ operation, request, vibe64User, context }) {
    if (vibe64User?.role !== "owner" || !vibe64User.username) {
      throw new AppError(403, "Only the workspace owner can lend their browser.", { code: "vibe64_owner_required" });
    }
    const lender = { username: vibe64User.username, displayName: vibe64User.displayName || vibe64User.username };
    if (operation === "status") return lender;
    if (context?.colleague || context?.channel === "automation") {
      throw new AppError(403, "The browser is the owner's alone to lend: Colleague cannot lend or stop it.",
        { code: "vibe64_browser_owner_page_required" });
    }
    if (operation === "lend") {
      const signed = await signedInAt(request);
      const age = now() - Date.parse(signed);
      if (!signed || !(age >= -60_000 && age <= FRESH_SIGN_IN_MS)) {
        const message = "Confirm it's you first: lending your browser needs a sign-in less than 5 minutes old.";
        throw new AppError(403, message, { code: "vibe64_browser_confirmation_required", details: { signInUrl } });
      }
    }
    return lender;
  }

  return Object.freeze({ admit, durations: HOST_LOAN_MINUTES });
}

export { HOST_LOAN_MINUTES, ownerLenderPolicy };
