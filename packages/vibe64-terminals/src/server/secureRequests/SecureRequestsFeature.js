import { defineFeature } from "@jskit-ai/kernel/server/features";
import { isLocalhostCheckBypassEnabled } from "@local/vibe64-core/server/localhostCheckBypass";
import { getStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { createEnvScopes } from "../envScopes.js";
import { NO_PRODUCTION_ENVIRONMENT, TERMINALS_PRODUCTION_ENVIRONMENT_TOKEN } from "../productionEnvironment.js";
import { NO_STAGING_ENVIRONMENT, TERMINALS_STAGING_ENVIRONMENT_TOKEN } from "../stagingEnvironment.js";
import { createSecureRequestsActions } from "./secureRequestsActions.js";
import { createSecureRequestsService } from "./secureRequestsService.js";
import { createSecureRequestTools } from "./secureRequestTools.js";
import { registerSecureRequestsRoutes } from "./registerSecureRequestsRoutes.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEvents} RuntimeEvents */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeHttp} RuntimeHttp */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("../types.js").StagingEnvironmentProvider} StagingEnvironmentProvider */
/** @typedef {import("../types.js").ProductionEnvironmentProvider} ProductionEnvironmentProvider */

/**
 * An action as the person whose context it carries: the nested action resolves that person's authority itself, so
 * the outer action's resolved authority stays behind.
 * @param {import("@jskit-ai/kernel/server/types").ActionCatalogue} actionCatalogue
 */
function nestedActionExecutor(actionCatalogue) {
  return (actionId, input, context = {}) => {
    const { vibe64Action: _authority, actor: _actor, projectSlug, ...rest } = context;
    return actionCatalogue.execute({ actionId, input: { ...input, projectSlug }, context: { ...rest, projectSlug } });
  };
}

// Secure requests: an asker (Colleague, or an MCP client) asks the signed-in person for a secret or a confirmation,
// answered in Vibe64's own UI; the value goes straight to its store (the session's secret questions, or an Env through
// envScopes.js, the same writes vibe64-helper env uses), and the asker reads only the outcome.
const SecureRequestsFeature = defineFeature({
  id: "vibe64.secure-requests",
  domain: "vibe64-secure-requests",
  requires: {
    env: "runtime.env",
    events: "runtime.events",
    http: "runtime.http",
    project: "vibe64.project",
    secretQuestions: "vibe64.secret-questions"
  },
  // A composed host's Staging Env and Production Env, as the terminals' Env command receives them.
  optional: {
    stagingEnvironmentProvider: TERMINALS_STAGING_ENVIRONMENT_TOKEN,
    productionEnvironmentProvider: TERMINALS_PRODUCTION_ENVIRONMENT_TOKEN
  },
  provides: {
    secureRequests: "vibe64.secure-requests"
  },
  /**
   * @param {object} capabilities
   * @param {RuntimeEnv} capabilities.env
   * @param {RuntimeEvents} capabilities.events
   * @param {RuntimeHttp} capabilities.http
   * @param {ProjectService} capabilities.project
   * @param {object} capabilities.secretQuestions
   * @param {StagingEnvironmentProvider | null} capabilities.stagingEnvironmentProvider
   * @param {ProductionEnvironmentProvider | null} capabilities.productionEnvironmentProvider
   * @param {import("@jskit-ai/kernel/server/types").FeatureSetupContext} context
   */
  setup({ env, events, http, project, secretQuestions, stagingEnvironmentProvider, productionEnvironmentProvider }, { actionCatalogue }) {
    const secureRequests = createSecureRequestsService({
      envScopes: createEnvScopes({
        project,
        stagingEnvironmentProvider: stagingEnvironmentProvider ?? NO_STAGING_ENVIRONMENT,
        productionEnvironmentProvider: productionEnvironmentProvider ?? NO_PRODUCTION_ENVIRONMENT
      }),
      secretQuestions,
      executeAction: nestedActionExecutor(actionCatalogue),
      publish: (event) => events.publish(event),
      inProject: (projectSlug, operation) => project.runInProjectContext(projectSlug, operation)
    });
    // A session secret answered on the session's own card ends its request too. A publisher may hold the session's
    // write lock, so the read waits for the next turn of the loop.
    events.register({
      id: "vibe64.secure-requests.session-cards",
      matches: (event) => event.type === "entity.changed" && event.source === "vibe64" && event.entity === "session",
      handle(event) {
        setImmediate(() => {
          void secureRequests.followSession(String(event.entityId || "")).catch(() => null);
        });
      }
    });
    registerSecureRequestsRoutes(http, {
      localhostCheckBypassed: isLocalhostCheckBypassEnabled({ env }),
      projectContext: getStudioProjectContext()
    });
    return { secureRequests };
  },
  actions({ secureRequests }) {
    return createSecureRequestsActions({ secureRequestTools: createSecureRequestTools(secureRequests) });
  },
  shutdown(_capabilities, { outputs }) {
    outputs.secureRequests.close();
  }
});

export { SecureRequestsFeature, nestedActionExecutor };
