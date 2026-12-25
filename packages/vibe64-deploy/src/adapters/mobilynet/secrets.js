// Production's secrets at mobilynet (secrets.js's ProductionSecrets), in mobilynet's calls (client.js):
//
// - Of an app's App Services (`{ app }`, the deployment's app, which the host names): the app's secrets, which every
//   App Service taking them (each the engine makes or hands a release names that app as its `secretsApp`: index.js)
//   takes as they are when its next release or settings refresh starts, so a change applies at the next Deploy. Their
//   revision is mobilynet's id of the value (`asr_…`); a service reports the revisions it took (`appSecrets`).
// - Of a machine's app (`{ vps, app }`, a signed release): its secrets, which the app takes at once (`now`). mobilynet
//   keeps no revision of one, so its set time stands for it (null before mobilynet kept set times: "").
//
// mobilynet's refusals become secrets.js's: `404` on a read or a removal secret_not_found (on a write it stays
// mobilynet's own, for it means the project, app or machine isn't reachable); `409 setting_restore_only` secret_restore_only, as
// is a machine app's removal of a restore-only setting, which mobilynet refuses `422` under its name with the field
// code `setting_restore_only`; `422` under `name` with the field code `app_secrets_full` (an app holding 100 secrets
// given a new name) secret_limit_reached; any other `422` under `name` secret_name_taken, saying mobilynet's own
// reason (the release fixes it, a link fills it, a machine's app doesn't declare it, or not as a secret), which no
// code tells apart, and under `value` secret_value_invalid. Only a field code tells a refusal apart, never its words:
// one without codes (mobilynet before its release 3) is the generic refusal, which says why in mobilynet's words (a
// removal's under the setting's name stays mobilynet's `422`);
// a read's `403` (or `429 authenticator_locked`) secret_read_refused with its reason. Anything else is thrown as the
// client threw it (an unanswered or `5xx` call tried again as every call is).
import { productionSecretsOf, secretError } from "../../secrets.js";
import { MobilynetError } from "./client.js";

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

/** @param {string} name */
const restoreOnly = (name) => secretError("secret_restore_only", `${name} is restore only at mobilynet: only a restore writes it.`, { name });

/**
 * The code mobilynet gives a refused field (`details.fieldCodes`), or undefined: none before its release 3.
 * @param {any} error the client's @param {string} field
 */
const fieldCodeOf = (error, field) => (error?.code === "validation_failed" ? error.details?.fieldCodes?.[field] : undefined);

/**
 * A write's or removal's refusal in secrets.js's words, or the error as it came.
 * @param {any} error the client's @param {string} name
 */
function writeRefusal(error, name) {
  if (error?.status === 404) return secretError("secret_not_found", `mobilynet holds no secret ${name}.`, { name });
  if (error?.code === "setting_restore_only") return restoreOnly(name);
  const fields = error?.code === "validation_failed" ? error.details?.fieldErrors ?? {} : {};
  if (fields.name) {
    const code = fieldCodeOf(error, "name") === "app_secrets_full" ? "secret_limit_reached" : "secret_name_taken";
    return secretError(code, `mobilynet refused ${name}: ${fields.name}`, { name });
  }
  if (fields.value) return secretError("secret_value_invalid", `mobilynet refused the value: ${fields.value}`, { name });
  return error;
}

/**
 * A write's refusal in secrets.js's words, or the error as it came. A `404` on a write is the project, app or machine
 * not being reachable, not a missing secret (a write makes it), so it stays mobilynet's, saying which in its own words.
 * @param {any} error the client's @param {string} name
 */
const setRefusal = (error, name) => (error?.status === 404 ? error : writeRefusal(error, name));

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

/**
 * A machine app's removal's refusal in secrets.js's words: a restore-only setting's is `422` under its own name with
 * the field code `setting_restore_only`; any other under its name (a required one's, or a restore-only one's without
 * codes) stays mobilynet's, saying why in mobilynet's words; anything else as a write's.
 * @param {any} error the client's @param {string} name
 */
function machineRemoveRefusal(error, name) {
  if (fieldCodeOf(error, name) === "setting_restore_only") return restoreOnly(name);
  const why = error?.code === "validation_failed" ? error.details?.fieldErrors?.[name] : undefined;
  if (!why) return writeRefusal(error, name);
  const { status, code, details, requestId } = error;
  return new MobilynetError({ status, code, message: `mobilynet refused ${name}: ${why}`, details, requestId });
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
        const { secret } = await mapped(() => client.putVpsAppSecret(vps, app, name, value), setRefusal, name);
        return { name: secret.name, setAt: secret.setAt ?? null, revision: secret.setAt ?? "" };
      },
      remove: (name) => mapped(() => client.deleteVpsAppSetting(vps, app, name), machineRemoveRefusal, name)
    });
  }
  return productionSecretsOf({
    applies: "deploy",
    list: async () => (await calls.listAppSecrets(app)).map((one) => ({ name: one.name, setAt: one.setAt ?? null, revision: one.revision })),
    read: (name, { authenticatorCode } = {}) => mapped(() => calls.readAppSecret(app, name, { authenticatorCode }), readRefusal, name),
    set: (name, value, { idempotencyKey }) => mapped(() => calls.putAppSecret(app, name, value, { idempotencyKey }), setRefusal, name),
    remove: (name) => mapped(() => calls.deleteAppSecret(app, name), writeRefusal, name)
  });
}

export { mobilynetSecretsOf };
