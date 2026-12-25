import { AppError } from "@jskit-ai/kernel/server/runtime";
import { authenticatedVibe64User } from "@local/vibe64-core/server/actionContext";
import { currentActorUser } from "@local/vibe64-execution/server";
import { withParams } from "./mcpOAuth.js";

// The person's own side of Colleague's MCP door, behind the Connected agents page's actions: answering an agent's
// sign-in, and listing and revoking the agents and personal access tokens that act for them. Each person sees and
// changes only their own; the person is the one the editor's sign-in admitted to this request.

/**
 * The person a grant acts for, as the editor's sign-in gave them: a host's signed-in user, or the standalone
 * editor's own person (its loopback browser), named after this computer's user.
 * @param {{ username?: string, preferredName?: string, displayName?: string } | null} user
 * @param {string} [localName]
 * @returns {import("./mcpAccessStore.js").McpPerson}
 */
function personFromUser(user, localName = "") {
  const username = String(user?.username || "").trim();
  if (username) {
    return { key: `user:${username}`, username, displayName: String(user.preferredName || user.displayName || username).trim() };
  }
  return { key: "local", username: "", displayName: String(localName || "").trim() || "you" };
}

const requestEnded = () => new AppError(404, "This sign-in request has ended or was already answered. Start the agent's sign-in again.", {
  code: "vibe64_colleague_agent_request_missing"
});

/**
 * @param {object} dependencies
 * @param {import("../types.js").McpAccessStore} dependencies.store
 * @param {(accessId: string) => void} dependencies.endAccess closes a revoked grant's or token's connections at once
 */
function createConnectedAgents({ store, endAccess }) {
  const signedIn = context => personFromUser(authenticatedVibe64User(context), currentActorUser()?.username);

  async function list(_input, { context }) {
    return { ok: true, ...await store.listFor(signedIn(context)) };
  }

  function readRequest(input) {
    const request = store.readRequest(input.requestId);
    if (!request) throw requestEnded();
    return {
      ok: true,
      clientName: request.clientName,
      redirectHost: new URL(request.redirectUri).host,
      expiresAt: new Date(request.expiresAt).toISOString()
    };
  }

  /** The person's answer, and where their browser takes it back to the agent. */
  function answerRequest(input, { context }) {
    const answered = store.answerRequest(input.requestId, input.approve ? signedIn(context) : null);
    if (!answered) throw requestEnded();
    const { request, code } = answered;
    return {
      ok: true,
      approved: Boolean(code),
      redirectTo: withParams(request.redirectUri, code
        ? { code, state: request.state, iss: request.issuer }
        : { error: "access_denied", error_description: "The person declined.", state: request.state, iss: request.issuer })
    };
  }

  async function revoke(input, { context }) {
    const revoked = await store.revokeGrant({ grantId: input.grantId, person: signedIn(context) });
    if (revoked) endAccess(revoked);
    return { ok: true, revoked: Boolean(revoked) };
  }

  async function createToken(input, { context }) {
    try {
      return { ok: true, ...await store.createToken(signedIn(context), input.name.trim(), { neverExpires: input.neverExpires === true }) };
    } catch (error) {
      if (error?.code === "too_many_tokens") throw new AppError(409, error.message, { code: "vibe64_colleague_agent_tokens_full" });
      throw error;
    }
  }

  async function revokeToken(input, { context }) {
    const revoked = await store.revokeToken(signedIn(context), input.tokenId);
    if (revoked) endAccess(revoked);
    return { ok: true, revoked: Boolean(revoked) };
  }

  return Object.freeze({
    list,
    readRequest,
    answerRequest,
    revoke,
    createToken,
    revokeToken
  });
}

export { createConnectedAgents, personFromUser };
