import { AppError } from "@jskit-ai/kernel/server/runtime";
import { authenticatedVibe64User } from "@local/vibe64-core/server/actionContext";
import { isLocalStudioRequest } from "@local/vibe64-core/server/localStudioRequest";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { getStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";

/**
 * Original Main facade request projection. Keep contributor grants out of the
 * retained context so later native effects resolve current authority again.
 * A Fastify request's method, route, headers and transport (its socket,
 * protocol, address and host) are getters on its prototype, which a spread
 * leaves behind: the copy names them, so what the send does (its session
 * timeline line among them) still says which request asked, and the person is
 * read again from the request they sent, by the cookie its transport names,
 * also while its delivery is held past the request's answer (a copy without
 * its transport read as plain HTTP behind a host's TLS edge and found no one,
 * 25 Dec 2026). Work for a person
 * outside any request of theirs (an MCP client's send) has no request: its
 * host's resolver (`resolveAssistantUser`, the assistant runtime's
 * createActionContext) is kept, so every action of the send resolves that
 * person afresh.
 */
function mainConversationRequestContext(context = {}) {
  const request = context.requestMeta?.request;
  return {
    surface: "app",
    channel: "internal",
    ...(request ? {} : { resolveAssistantUser: context.resolveAssistantUser }),
    requestMeta: request ? {
      ...context.requestMeta,
      request: {
        ...request,
        method: request.method,
        routeOptions: request.routeOptions,
        headers: request.headers,
        socket: request.socket,
        protocol: request.protocol,
        ip: request.ip,
        host: request.host,
        hostname: request.hostname,
        vibe64User: authenticatedVibe64User(context)
      }
    } : context.requestMeta
  };
}

/**
 * What a Main conversation action may reach: the access its context grants,
 * and the authority a person's Main chat send carries.
 * @param {import("@local/vibe64-core/server/localStudioRequest").LocalStudioRequestCheck} check
 */
function createMainConversationAuthority({ localhostCheckBypassed }) {
  /**
   * The conversation access an action's context grants: its actor, project and
   * person. A standalone editor's local request for its selected project is the
   * local actor; any other request without the policy's grant is refused.
   * @param {object} _input
   * @param {object} context
   */
  function conversationContextGrant(_input, context) {
    if (!context.vibe64Action) {
      const request = context.requestMeta?.request;
      const project = currentProjectRequestContext();
      if (getStudioProjectContext().projectCatalogEnabled !== false || !project || !request ||
          !isLocalStudioRequest(Object.assign(Object.create(request), { vibe64User: null }), { localhostCheckBypassed })) {
        throw new AppError(403, "Open this conversation from the local editor for its selected project.", {
          code: "conversation_forbidden",
          messageCode: "vibe64_conversation_local_editor_required"
        });
      }
      // Standalone requests already resolve the selected project in the action
      // policy. No account or authority context contributor serves them.
      return { actor: { id: "local" }, project, user: null };
    }
    return {
      actor: context.actor,
      project: context.vibe64Action.project,
      user: authenticatedVibe64User(context)
    };
  }

  /**
   * The authority a person's Main chat send carries to the browser conversation:
   * the session, its project, the actor and the original request.
   * @param {string} sessionId
   * @param {object} context
   */
  function mainBrowserAuthority(sessionId, context) {
    const grant = conversationContextGrant({ sessionId }, context);
    return {
      sessionId,
      projectSlug: grant.project.slug,
      actorId: grant.actor.id,
      requestContext: mainConversationRequestContext(context)
    };
  }

  return Object.freeze({
    conversationContextGrant,
    mainBrowserAuthority
  });
}

export {
  createMainConversationAuthority,
  mainConversationRequestContext
};
