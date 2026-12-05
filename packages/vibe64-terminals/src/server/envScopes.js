import { ENV_USER_VALUE_SOURCE } from "@local/vibe64-core/server/envUserValues";
import { toText } from "@jskit-ai/kernel/shared/support/normalize";
import { offersStagingEnvironment } from "./stagingEnvironment.js";
import { NO_PRODUCTION_ENVIRONMENT, offersProductionEnvironment } from "./productionEnvironment.js";
import {
  assertOperationResult,
  heldByOf,
  ENV_SCOPE_DEVELOPMENT,
  ENV_SCOPE_PRODUCTION
} from "./agentEnvCommandText.js";

/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").StagingEnvironmentProvider} StagingEnvironmentProvider */
/** @typedef {import("./types.js").ProductionEnvironmentProvider} ProductionEnvironmentProvider */

// The project's three Envs as one owner writes each: Development Env through the project's own save, Staging Env and
// Production Env through the host's providers, which apply the person's permission. The agent's `vibe64-helper env`
// and a secure request's secret (secureRequests/) both write through these, so neither has a path of its own.

/**
 * @param {object} dependencies
 * @param {ProjectService} dependencies.project
 * @param {StagingEnvironmentProvider} dependencies.stagingEnvironmentProvider a host's staging Env values
 * @param {ProductionEnvironmentProvider} [dependencies.productionEnvironmentProvider] a host's Production Env, which
 *   is written and listed by name, never read back
 */
function createEnvScopes({ project, stagingEnvironmentProvider, productionEnvironmentProvider = NO_PRODUCTION_ENVIRONMENT }) {
  // These delegates are the complete boundary to the services that own each scope.
  const developmentEnvironment = Object.freeze({
    isUserValueRecord(record = null) {
      return toText(record?.source) === ENV_USER_VALUE_SOURCE;
    },
    async readRecords({ sessionId = "" } = {}) {
      const result = assertOperationResult(await project.readEnv({
        environment: "dev",
        sessionId
      }), "Development Env could not be read.");
      return Array.isArray(result?.env?.records) ? result.env.records : [];
    },
    async removeVariable({
      key = "",
      sessionId = ""
    } = {}) {
      assertOperationResult(await project.saveEnvUserValues({
        environment: "dev",
        sessionId,
        values: {
          [key]: {
            remove: true
          }
        }
      }), `Development Env ${key} could not be removed.`);
    },
    // readable-check: allow setter-seam - not a slot: setVariable saves one Development Env variable
    async setVariable({
      key = "",
      secret = false,
      sessionId = "",
      value = ""
    } = {}) {
      assertOperationResult(await project.saveEnvUserValues({
        environment: "dev",
        sessionId,
        values: {
          [key]: {
            ...(secret ? { secret: true } : {}),
            value
          }
        }
      }), `Development Env ${key} could not be saved.`);
    }
  });
  // The session binding is the authority for which project an agent may
  // manage. Carry only that validated identity across the host's persistence
  // boundary instead of relying on ambient request context surviving it.
  // Changes also carry the person whose request prepared the agent, so the
  // host applies that person's permission to change staging values.
  const stagingEnvironment = Object.freeze({
    isUserValueRecord(record = null) {
      return stagingEnvironmentProvider.isUserValueRecord(record);
    },
    async readRecords({ projectSlug = "" } = {}) {
      const result = assertOperationResult(
        await stagingEnvironmentProvider.readRecords({ projectSlug }),
        "Staging Env could not be read."
      );
      return Array.isArray(result?.records) ? result.records : [];
    },
    async removeVariable({
      actor = null,
      key = "",
      projectSlug = ""
    } = {}) {
      assertOperationResult(
        await stagingEnvironmentProvider.removeVariable({ actor, key, projectSlug }),
        `Staging Env ${key} could not be removed.`
      );
    },
    // readable-check: allow setter-seam - not a slot: setVariable saves one staging Env variable
    async setVariable({
      actor = null,
      key = "",
      projectSlug = "",
      secret = false,
      value = ""
    } = {}) {
      assertOperationResult(
        await stagingEnvironmentProvider.setVariable({ actor, key, projectSlug, secret, value }),
        `Staging Env ${key} could not be saved.`
      );
    }
  });

  // The host's Production Env: every entry in it is the project's own, and its records never carry a value. The
  // person whose request prepared the agent is the one the host lets change it, or refuses.
  const productionEnvironment = Object.freeze({
    isUserValueRecord: (record = null) => Boolean(record),
    async readRecords({ actor = null, projectSlug = "" } = {}) {
      const result = assertOperationResult(
        await productionEnvironmentProvider.readRecords({ actor, projectSlug }),
        "Production Env could not be read."
      );
      return Array.isArray(result?.records) ? result.records : [];
    },
    // A host that keeps Production's secrets at its provider says so of each it set or removed there (`source`).
    async removeVariable({ actor = null, key = "", projectSlug = "", sessionId = "" } = {}) {
      return heldByOf(assertOperationResult(
        await productionEnvironmentProvider.removeVariable({ actor, key, projectSlug, sessionId }),
        `Production Env ${key} could not be removed.`
      ));
    },
    // readable-check: allow setter-seam - not a slot: setVariable saves one Production Env variable
    async setVariable({ actor = null, key = "", projectSlug = "", secret = false, services = null, sessionId = "", value = "" } = {}) {
      return heldByOf(assertOperationResult(
        await productionEnvironmentProvider.setVariable({ actor, key, projectSlug, secret, services, sessionId, value }),
        `Production Env ${key} could not be saved.`
      ));
    },
    // A secret the person sets themselves (a secure request's card): the host's Production card's own write.
    async setSecretAsPerson({ actor = null, key = "", projectSlug = "", value = "" } = {}) {
      return heldByOf(assertOperationResult(
        await productionEnvironmentProvider.setSecretAsPerson({ actor, key, projectSlug, value }),
        `Production secret ${key} could not be set.`
      ));
    }
  });

  function environmentForScope(scope = "") {
    if (scope === ENV_SCOPE_DEVELOPMENT) {
      return developmentEnvironment;
    }
    if (scope === ENV_SCOPE_PRODUCTION) {
      return offersProductionEnvironment(productionEnvironmentProvider) ? productionEnvironment : null;
    }
    return offersStagingEnvironment(stagingEnvironmentProvider) ? stagingEnvironment : null;
  }

  return Object.freeze({ environmentForScope });
}

export { createEnvScopes };
