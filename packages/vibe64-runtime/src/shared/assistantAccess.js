import { AppError } from "@jskit-ai/kernel/server/runtime/errors";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";

const VIBE64_ASSISTANT_ACCESS_ERROR_CODES = Object.freeze({
  RESTRICTED: "vibe64_assistant_owner_required",
  UNAVAILABLE: "vibe64_assistant_connection_unavailable"
});

function defineVibe64AssistantAccess(value = {}) {
  const source = value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
  const ownerOnly = source.ownerOnly === true;
  return Object.freeze({
    accessLabel: toText(source.accessLabel) || (ownerOnly ? "Personal use" : "Workspace use"),
    available: source.available !== false,
    connectionIdentity: toText(source.connectionIdentity),
    endpointCode: toText(source.endpointCode),
    // The account the selection needs, named as AI Accounts names it, when the
    // reader knows that this account is what is not connected.
    missingAccountLabel: toText(source.missingAccountLabel),
    ownerOnly
  });
}

/**
 * Whether the caller may use the connection: a personal (owner-only) one only for the workspace owner, as the server
 * decided it (`options.owner`, from actsAsWorkspaceOwner, the one rule that may make a caller with no person the owner,
 * on the standalone editor alone); without that decision only a signed-in owner, never no person.
 * @param {object} [accessValue]
 * @param {{ role?: string } | null} [vibe64User]
 * @param {{ owner?: boolean }} [options]
 */
function canUseVibe64Assistant(accessValue = {}, vibe64User = null, options = {}) {
  const access = defineVibe64AssistantAccess(accessValue);
  const owner = typeof options.owner === "boolean" ? options.owner : vibe64User?.role === "owner";
  return access.available && (!access.ownerOnly || owner);
}

function assertCanUseVibe64Assistant(accessValue = {}, vibe64User = null, options = {}) {
  const access = defineVibe64AssistantAccess(accessValue);
  if (canUseVibe64Assistant(access, vibe64User, options)) {
    return access;
  }
  if (access.available !== false) {
    throw new AppError(403, "Only the workspace owner can use this personal AI connection.", {
      code: VIBE64_ASSISTANT_ACCESS_ERROR_CODES.RESTRICTED
    });
  }
  throw unavailableAssistantError(access);
}

/**
 * The refusal of a connection that can't be used now: it names the account the selection needs, as AI Accounts names
 * it, when the access reader knows that account is what is not connected (signed out, or never connected).
 */
function unavailableAssistantError(accessValue = {}) {
  const { missingAccountLabel } = defineVibe64AssistantAccess(accessValue);
  if (missingAccountLabel) {
    return new AppError(409, `${missingAccountLabel} isn't connected. Reconnect it in AI Accounts or choose another model.`, {
      code: VIBE64_ASSISTANT_ACCESS_ERROR_CODES.UNAVAILABLE,
      messageCode: "vibe64_assistant_account_not_connected",
      messageParams: { accountLabel: missingAccountLabel }
    });
  }
  return new AppError(409, "The selected AI connection is unavailable.", { code: VIBE64_ASSISTANT_ACCESS_ERROR_CODES.UNAVAILABLE });
}

export {
  VIBE64_ASSISTANT_ACCESS_ERROR_CODES,
  assertCanUseVibe64Assistant,
  canUseVibe64Assistant,
  defineVibe64AssistantAccess,
  unavailableAssistantError
};
