import { currentProjectVibe64User } from "@local/vibe64-core/server/projectRequestContext";
import { turnStopFields } from "../shared/turnStopText.js";

// Who a Stop names. JSKIT's assistant words every engine's stopped turn from the signed-in person of the Stop's context
// (`context.actor`, its displayName) or, when JSKIT itself gives the stop (a host command's cancel), from that stop. The
// editor's person is its trusted signed-in Vibe64 user, never the request's input; a stop never shows an email or an id.

const clean = value => String(value || "").replace(/\s+/gu, " ").trim();

/**
 * The person a Stop names, as JSKIT's stop reads it (`context.actor`): their display name, else none (JSKIT then says
 * "someone"). An email is never a display name.
 * @param {object | null | undefined} vibe64User the Stop request's signed-in user
 * @returns {{ id: string, displayName?: string } | null}
 */
function conversationStopActor(vibe64User) {
  if (!vibe64User || typeof vibe64User !== "object" || Array.isArray(vibe64User)) return null;
  const id = clean(vibe64User.username || vibe64User.id);
  if (!id) return null;
  const name = [vibe64User.preferredName, vibe64User.displayName, vibe64User.name, vibe64User.username]
    .map(clean).find(value => value && !value.includes("@"));
  return { id, ...(name ? { displayName: name } : {}) };
}

/**
 * The context and cancel options a Stop opens its conversation with, so JSKIT records it as the stop it is: the stop
 * JSKIT gave (`context.conversationStop`, a host command's), or for a person's own Stop (`personStop`) the context's
 * signed-in user. A stop no person made names no one, whoever the context's user is.
 * @param {object} context the provider call's context
 * @param {{ personStop?: boolean }} [options] personStop: the call is the person's own Stop
 * @returns {{ context: object, cancelOptions: { timeLimit?: boolean } }}
 */
function conversationStopContext(context, { personStop = false } = {}) {
  const { actor: _actor, conversationStop, ...rest } = context;
  const given = turnStopFields(conversationStop?.stopped);
  if (given) {
    if (given.by === "timeLimit") return { context: rest, cancelOptions: { timeLimit: true } };
    if (given.by !== "person") return { context: rest, cancelOptions: {} };
    const person = conversationStopActor(context.vibe64User) || { id: "person" };
    return { context: { ...rest, actor: { id: person.id, ...(given.name ? { displayName: given.name } : {}) } }, cancelOptions: {} };
  }
  const actor = personStop ? conversationStopActor(context.vibe64User) : null;
  return { context: actor ? { ...rest, actor } : rest, cancelOptions: {} };
}

/**
 * A stop's fields for a record the editor keeps (a stopped request): the stop JSKIT gave, else the signed-in person of
 * the options or of the current request, else the application.
 * @param {{ conversationStop?: { stopped?: object }, vibe64User?: object | null }} [options]
 * @returns {{ by: string, name?: string, at: string }}
 */
function conversationStopFields(options = {}) {
  const given = turnStopFields(options.conversationStop?.stopped);
  if (given) return given;
  const at = new Date().toISOString();
  const person = conversationStopActor(Object.hasOwn(options, "vibe64User") ? options.vibe64User : currentProjectVibe64User());
  if (!person) return { by: "application", at };
  return { by: "person", ...(person.displayName ? { name: person.displayName } : {}), at };
}

export { conversationStopActor, conversationStopContext, conversationStopFields };
