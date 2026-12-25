import { personTyped } from "@local/vibe64-core/server/actionContext";
import { runtimeConfigKeyLooksSecret } from "@local/vibe64-core/server/runtimeConfig";

// A secret value never travels through an assistant: a patch that is not the person's own request and carries one is
// refused, naming the secure request whose card the person types it into. The Env page's own save is the
// person's, and the agent's `vibe64-helper env set` reads its value from stdin, never from a model's tool call.

/**
 * An assistant's Env patch that carries a secret value (marked secret, or named like one and not marked plain): refused
 * by name, never repeating a value, for the secure request whose card the person types it into. Null when there is none.
 * A host's own Env a tool writes (Staging Env) refuses the same, naming its own destination.
 * @param {Record<string, { value?: string, secret?: boolean }>} values
 * @param {{ destination?: string }} [options] the secure request destination the refusal names
 */
function assistantSecretValues(values, { destination = "development" } = {}) {
  const names = Object.entries(values).filter(([key, entry]) => typeof entry?.value === "string" && entry.value !== ""
    && (entry.secret === true || (entry.secret !== false && runtimeConfigKeyLooksSecret(key)))).map(([key]) => key);
  if (!names.length) return null;
  return {
    ok: false,
    code: "vibe64_env_secret_by_request",
    error: `A secret value never travels through an assistant, so nothing was saved. Ask for ${names.join(", ")} with `
      + `secure-requests.secret.request (destination ${destination}): the person types it into its card, and you are told `
      + "only that it is set. A value that is not secret is saved with secret false."
  };
}

/**
 * The Env save the project's actions run: the project's own, except that one that is not positively the person's own
 * request (personTyped: Colleague's tools, Main chat's turns, automation, or a caller with no context) with a secret
 * value in it is refused, by name, before anything is saved.
 * @param {{ saveEnvUserValues: (input: object) => Promise<object> }} project
 */
function createAssistantGuardedEnvSaves(project) {
  /** @param {{ values?: Record<string, { value?: string, secret?: boolean }> }} input @param {{ context?: object | null }} options */
  async function save(input, { context = null } = {}) {
    const refusal = personTyped(context) ? null : assistantSecretValues(input.values ?? {});
    return refusal ?? project.saveEnvUserValues(input);
  }
  return Object.freeze({ save });
}

export { assistantSecretValues, createAssistantGuardedEnvSaves };
