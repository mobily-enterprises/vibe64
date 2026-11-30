// Production's secrets at mobilynet (secrets.js's ProductionSecrets), in mobilynet's calls (client.js):
//
// - Of an app's App Services (`{ app }`, the deployment's app, which the host names): the app's secrets, which every
//   App Service taking them (each the engine makes or hands a release names that app as its `secretsApp`: index.js)
//   takes as they are when its next release or settings refresh starts, so a change applies at the next Deploy. Their
//   revision is mobilynet's id of the value (`asr_…`); a service reports the revisions it took (`appSecrets`).
// - Of a machine's app (`{ vps, app }`, a signed release): its secrets, which the app takes at once (`now`). mobilynet
//   keeps no revision of one, so its set time stands for it (null before mobilynet kept set times: "").
//
// mobilynet's refusals become secrets.js's: `404` secret_not_found; `409 setting_restore_only` secret_restore_only;
// `422` under `name` (the release fixes it, a link fills it) secret_name_taken and under `value` secret_value_invalid;
// a read's `403` (or `429 authenticator_locked`) secret_read_refused with its reason. Anything else is thrown as the
// client threw it (an unanswered or `5xx` call tried again as every call is).
import { productionSecretsOf, secretError } from "../../secrets.js";

// A read's refusal by mobilynet's code: its reason in secret_read_refused's details.
const READ_REASONS = Object.freeze({
  scope_missing: "scope_missing",
  authenticator_code_required: "authenticator_code_required",
  authenticator_code_refused: "authenticator_code_refused",
  authenticator_locked: "authenticator_code_refused",
  authenticator_not_set_up: "authenticator_code_refused",
  key_creator_role_required: "authenticator_code_refused",
  secret_read_key_refused: "read_key_refused"
});

/**
 * A write's or removal's refusal in secrets.js's words, or the error as it came.
 * @param {any} error the client's @param {string} name
 */
function writeRefusal(error, name) {
  if (error?.status === 404) return secretError("secret_not_found", `mobilynet holds no secret ${name}.`, { name });
  if (error?.code === "setting_restore_only") return secretError("secret_restore_only", `${name} is restore only at mobilynet: only a restore writes it.`, { name });
  const fields = error?.code === "validation_failed" ? error.details?.fieldErrors ?? {} : {};
  if (fields.name) return secretError("secret_name_taken", `mobilynet keeps ${name} for itself: ${fields.name}`, { name });
  if (fields.value) return secretError("secret_value_invalid", `mobilynet refused the value: ${fields.value}`, { name });
  return error;
}

/**
 * A read's refusal in secrets.js's words, or the error as it came: who may read a value is mobilynet's rule (a
 * person's fresh code, a short-lived read key), whose refusal names its reason, mobilynet's code beside it.
 * @param {any} error the client's @param {string} name
 */
function readRefusal(error, name) {
  const reason = READ_REASONS[error?.code];
  if (!reason || ![403, 429].includes(error.status)) return writeRefusal(error, name);
  const used = error.code === "authenticator_code_refused" && error.details?.reason === "used";
  const retryAfterSeconds = error.details?.retryAfterSeconds;
  return secretError("secret_read_refused", error.message, {
    name,
    reason: used ? "authenticator_code_used" : reason,
    mobilynetCode: error.code,
    ...(Number.isInteger(retryAfterSeconds) ? { retryAfterSeconds } : {})
  });
}

/** Runs a call, its refusal put in secrets.js's words. */
const mapped = async (call, refusal, name) => {
  try {
    return await call();
  } catch (error) {
    throw refusal(error, name);
  }
};

/**
 * The ProductionSecrets of an app's App Services, or of a machine's app.
 * @param {{ client: any, calls: any }} mobilynet the client and its calls of the adapter's project
 * @param {{ app?: string, vps?: string }} where
 */
function mobilynetSecretsOf({ client, calls }, where) {
  const app = where?.app;
  if (typeof app !== "string" || app.length === 0) throw new TypeError("mobilynet's secrets are an app's: name the app.");
  if (where.vps) {
    const { vps } = where;
    return productionSecretsOf({
      applies: "now",
      list: async () => (await client.listVpsAppSecrets(vps, app)).map((one) => ({ name: one.name, setAt: one.setAt ?? null, revision: one.setAt ?? "", restoreOnly: one.restoreOnly === true })),
      read: async (name, { authenticatorCode } = {}) => {
        const secret = await mapped(() => client.readVpsAppSecret(vps, app, name, { authenticatorCode }), readRefusal, name);
        return { name: secret.name, value: secret.value, setAt: secret.setAt ?? null, revision: secret.setAt ?? "" };
      },
      set: async (name, value) => {
        const { secret } = await mapped(() => client.putVpsAppSecret(vps, app, name, value), writeRefusal, name);
        return { name: secret.name, setAt: secret.setAt ?? null, revision: secret.setAt ?? "" };
      },
      remove: (name) => mapped(() => client.deleteVpsAppSetting(vps, app, name), writeRefusal, name)
    });
  }
  return productionSecretsOf({
    applies: "deploy",
    list: async () => (await calls.listAppSecrets(app)).map((one) => ({ name: one.name, setAt: one.setAt ?? null, revision: one.revision })),
    read: (name, { authenticatorCode } = {}) => mapped(() => calls.readAppSecret(app, name, { authenticatorCode }), readRefusal, name),
    set: (name, value, { idempotencyKey }) => mapped(() => calls.putAppSecret(app, name, value, { idempotencyKey }), writeRefusal, name),
    remove: (name) => mapped(() => calls.deleteAppSecret(app, name), writeRefusal, name)
  });
}

export { mobilynetSecretsOf };
