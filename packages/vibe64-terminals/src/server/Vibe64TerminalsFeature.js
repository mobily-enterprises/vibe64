import { defineFeature } from "@jskit-ai/kernel/server/features";

import {
  getStudioProjectContext
} from "@local/vibe64-core/server/studioProjectContext";
import { createTerminalActions } from "./terminalActions.js";
import { prepareCodexAttachmentStorage } from "./codexAttachments.js";
import {
  createConversationTurnPublishers,
  createProjectRuntimeChangedPublisher,
  createTerminalSessionChangedPublishers
} from "./events.js";
import { registerRoutes } from "./registerRoutes.js";
import { isLocalhostCheckBypassEnabled } from "@local/vibe64-core/server/localhostCheckBypass";
import { onServerStopBegins } from "@local/vibe64-execution/server/serverStop";
import { installVibe64SessionViewResolver, vibe64ManagedExecutionRequired } from "@local/vibe64-execution/server";
import { logOperationalEvent } from "@local/vibe64-core/server/logging";
import { NO_PLANNED_SLEEP_READINESS, PLANNED_SLEEP_READINESS_TOKEN } from "@local/vibe64-core/server/plannedRestart";
import { configureVibe64SessionDebugLog } from "@local/vibe64-runtime/server/sessionDebugLog";
import {
  NO_STAGING_ENVIRONMENT,
  TERMINALS_STAGING_ENVIRONMENT_TOKEN,
  assertStagingEnvironmentProvider
} from "./stagingEnvironment.js";
import { NO_SAVED_ENV_VALUE_LINKS, TERMINALS_SAVED_ENV_VALUE_LINKS_TOKEN, assertSavedEnvValueLinks } from "./savedEnvValueLinks.js";
import { NO_HELPER_COMMAND_GROUPS, TERMINALS_HELPER_COMMAND_GROUPS_TOKEN, assertHelperCommandGroups } from "./helperCommandGroups.js";
import { createRecordedCheckRunner } from "./checkRunnerRecords.js";
import {
  NO_CHECK_RUNNER, TERMINALS_CHECK_POLICY_TOKEN, TERMINALS_CHECK_RUNNER_TOKEN, assertCheckRunner, createCheckPolicy, projectCheckRecords
} from "./hostChecks.js";
import { NO_SERVICE_CONTROL, TERMINALS_SERVICE_CONTROL_TOKEN, assertServiceControl } from "./serviceControl.js";
import { NO_PREVIEW_LAUNCH_HOST, TERMINALS_PREVIEW_LAUNCH_HOST_TOKEN, assertPreviewLaunchHost } from "./previewLaunchHost.js";
import {
  NO_PRODUCTION_ENVIRONMENT,
  TERMINALS_PRODUCTION_ENVIRONMENT_TOKEN,
  assertProductionEnvironmentProvider
} from "./productionEnvironment.js";
import { createService } from "./service.js";
import { createProjectServices } from "./projectServices.js";
import { startProjectRuntimeDormancyCleanupSchedule } from "./projectRuntimeDormancy.js";
import { createSessionViewResolver } from "./sessionViewResolver.js";

/** @typedef {import("@jskit-ai/kernel/server/types").FeatureSetupContext} FeatureSetupContext */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEvents} RuntimeEvents */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeFastify} RuntimeFastify */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeHttp} RuntimeHttp */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-project/server/types").ProjectService} ProjectService */
/** @typedef {import("./types.js").TerminalsService} TerminalsService */
/** @typedef {import("./types.js").StagingEnvironmentProvider} StagingEnvironmentProvider */
/** @typedef {import("./types.js").ProductionEnvironmentProvider} ProductionEnvironmentProvider */
/** @typedef {import("./types.js").SavedEnvValueLinks} SavedEnvValueLinks */
/** @typedef {import("./types.js").HelperCommandGroup} HelperCommandGroup */
/** @typedef {import("./types.js").ServiceControl} ServiceControl */

// Each terminals service's idle-project sweep, started in setup and stopped at shutdown.
const cleanupSchedules = new WeakMap();
// Each terminals service's subscription to the server's stop, which begins its shutdown the moment the stop signal
// arrives: the planned-stop record the next server reads, and every AI engine's closing fence, come first, before the
// capability runtime's reverse order reaches any provider's shutdown.
const stopSubscriptions = new WeakMap();
// Each terminals service's session view resolver, installed in setup on a host that runs every command as a managed
// execution, and released at shutdown.
const sessionViewReleases = new WeakMap();

const Vibe64TerminalsFeature = defineFeature({
  id: "vibe64.terminals",
  domain: "vibe64-terminals",
  requires: {
    env: "runtime.env",
    events: "runtime.events",
    fastify: "runtime.fastify",
    http: "runtime.http",
    logger: "runtime.logger",
    // Its provider registers the multipart parser that the attachment routes read.
    uploads: "runtime.uploads",
    project: "vibe64.project"
  },
  // A composed host's staging Env, Production Env and saved values for the agent Env command, its own
  // vibe64-helper groups, its control of the servers it runs for a project (vibe64-helper services), its part in a web
  // Preview's launch (previewLaunchHost.js), and whether its machine, stopped while unused, still takes a planned sleep.
  optional: {
    stagingEnvironmentProvider: TERMINALS_STAGING_ENVIRONMENT_TOKEN,
    productionEnvironmentProvider: TERMINALS_PRODUCTION_ENVIRONMENT_TOKEN,
    savedEnvValueLinks: TERMINALS_SAVED_ENV_VALUE_LINKS_TOKEN,
    helperCommandGroups: TERMINALS_HELPER_COMMAND_GROUPS_TOKEN,
    serviceControl: TERMINALS_SERVICE_CONTROL_TOKEN,
    checkRunner: TERMINALS_CHECK_RUNNER_TOKEN,
    previewLaunchHost: TERMINALS_PREVIEW_LAUNCH_HOST_TOKEN,
    plannedSleepReadiness: PLANNED_SLEEP_READINESS_TOKEN
  },
  provides: {
    terminals: "vibe64.terminals",
    // The rules a host's own vibe64-helper check calls by session id (hostChecks.js).
    checkPolicy: TERMINALS_CHECK_POLICY_TOKEN
  },
  /**
   * @param {object} capabilities
   * @param {RuntimeEnv} capabilities.env
   * @param {RuntimeEvents} capabilities.events
   * @param {RuntimeFastify} capabilities.fastify
   * @param {RuntimeHttp} capabilities.http
   * @param {RuntimeLogger} capabilities.logger
   * @param {StagingEnvironmentProvider | null} capabilities.stagingEnvironmentProvider
   * @param {ProductionEnvironmentProvider | null} capabilities.productionEnvironmentProvider
   * @param {ProjectService} capabilities.project
   * @param {SavedEnvValueLinks | null} capabilities.savedEnvValueLinks
   * @param {HelperCommandGroup[] | null} capabilities.helperCommandGroups
   * @param {ServiceControl | null} capabilities.serviceControl
   * @param {import("./types.js").CheckRunner | null} capabilities.checkRunner how the host runs checks (planItemChecks.js)
   * @param {import("./previewLaunchHost.js").PreviewLaunchHost | null} capabilities.previewLaunchHost
   * @param {import("@local/vibe64-core/server/plannedRestart").PlannedSleepReadiness | null} capabilities.plannedSleepReadiness
   * @param {FeatureSetupContext} context
   */
  setup({
    env,
    events,
    fastify,
    http,
    logger,
    stagingEnvironmentProvider,
    productionEnvironmentProvider,
    project,
    savedEnvValueLinks,
    helperCommandGroups,
    serviceControl,
    checkRunner,
    previewLaunchHost,
    plannedSleepReadiness
  }, { actionCatalogue }) {
    assertStagingEnvironmentProvider(stagingEnvironmentProvider);
    assertProductionEnvironmentProvider(productionEnvironmentProvider);
    assertSavedEnvValueLinks(savedEnvValueLinks);
    assertHelperCommandGroups(helperCommandGroups);
    assertServiceControl(serviceControl);
    assertCheckRunner(checkRunner);
    assertPreviewLaunchHost(previewLaunchHost);
    // Session debug logging, which the sessions and their agent work share, follows the server's env.
    configureVibe64SessionDebugLog(env);
    const projectContext = getStudioProjectContext();
    const terminals = createService({
      actions: actionCatalogue,
      env,
      logger,
      stagingEnvironmentProvider: stagingEnvironmentProvider ?? NO_STAGING_ENVIRONMENT,
      productionEnvironmentProvider: productionEnvironmentProvider ?? NO_PRODUCTION_ENVIRONMENT,
      projectServices: createProjectServices(),
      project,
      publishProjectRuntimeChanged: createProjectRuntimeChangedPublisher(events),
      publishSessionChanged: createTerminalSessionChangedPublishers(events),
      conversationTurns: createConversationTurnPublishers(events),
      runtimeProfile: projectContext.runtimeProfile,
      savedEnvValueLinks: savedEnvValueLinks ?? NO_SAVED_ENV_VALUE_LINKS,
      helperCommandGroups: helperCommandGroups ?? NO_HELPER_COMMAND_GROUPS,
      serviceControl: serviceControl ?? NO_SERVICE_CONTROL,
      previewLaunchHost: previewLaunchHost ?? NO_PREVIEW_LAUNCH_HOST,
      plannedSleepReadiness: plannedSleepReadiness ?? NO_PLANNED_SLEEP_READINESS,
      // The plan's own runs answer passes and are recorded, as a host's agent checks are (checkRunnerRecords.js).
      checkRunner: checkRunner ? createRecordedCheckRunner(checkRunner, { records: projectCheckRecords(project) }) : NO_CHECK_RUNNER
    });
    registerRoutes(http, {
      fastify,
      localhostCheckBypassed: isLocalhostCheckBypassEnabled({ env }),
      projectContext,
      terminals
    });
    // A unit of a session sees only the sessions its session's person made (sessionViewResolver.js), on a host whose
    // commands all run as managed executions, whose root helper gives each unit its view.
    if (vibe64ManagedExecutionRequired(env) && projectContext.projectCatalogEnabled) {
      sessionViewReleases.set(terminals, installVibe64SessionViewResolver(createSessionViewResolver({
        env,
        systemRoot: projectContext.systemRoot,
        projectsRoot: projectContext.slugProjectsRoot
      })));
    }
    stopSubscriptions.set(terminals, onServerStopBegins(() => {
      terminals.beginShutdown();
    }));
    // The idle-project sweep's timer runs from setup, so shutdown stops it even when boot never ran.
    cleanupSchedules.set(terminals, startProjectRuntimeDormancyCleanupSchedule({
      logger,
      serviceFactory: () => terminals
    }));
    fastify.addHook("onReady", async () => {
      // Every feature's boot hooks, including execution and sign-in configuration,
      // have completed before recovery can admit work.
      // A turn the previous server left working is reconciled: resumed once after an orderly restart, else stopped
      // with its reason (serviceTurnRecovery.js).
      setImmediate(() => void terminals.recoverInterruptedTurns().catch(error => {
        logOperationalEvent(logger, "warn", {
          component: "vibe64.turn_resume",
          event: "vibe64.turn_resume.recovery_failed",
          code: error.code,
          error: error.message
        }, "Interrupted turns could not be recovered after server restart.");
      }).then(recovery => terminals.resumeLimitedTurns(recovery?.listing)));
      // Each Preview idle cleanup left asleep listens at its address again, so the first visit finds it.
      setImmediate(() => void terminals.recoverSleepingPreviews().then(result => {
        if (result.ok) return;
        logOperationalEvent(logger, "warn", {
          component: "vibe64.preview_sleep",
          event: "vibe64.preview_sleep.recovery_failed",
          failed: result.failed
        }, "Some sleeping Previews could not listen again, or had their unreadable record rebuilt, after server restart.");
      }, error => {
        logOperationalEvent(logger, "warn", {
          component: "vibe64.preview_sleep",
          event: "vibe64.preview_sleep.recovery_failed",
          error: error.message
        }, "Sleeping Previews could not listen again after server restart.");
      }));
      setImmediate(() => void terminals.recoverActiveGoals().catch(error => {
        logOperationalEvent(logger, "warn", {
          component: "vibe64.agent_goal",
          event: "vibe64.agent_goal.recovery_failed",
          code: error.code,
          error: error.message
        }, "Active goals could not be recovered after server restart.");
      }));
    });
    return { terminals, checkPolicy: createCheckPolicy({ project }) };
  },
  actions({ terminals }) {
    return createTerminalActions({ terminals });
  },
  /**
   * @param {object} capabilities
   * @param {RuntimeEnv} capabilities.env
   * @param {{ outputs: { terminals: TerminalsService } }} context
   */
  async boot({ env }, { outputs }) {
    await prepareCodexAttachmentStorage({ env });
    await cleanupSchedules.get(outputs.terminals).runNow();
  },
  /**
   * @param {object} _dependencies
   * @param {{ outputs: { terminals: TerminalsService } }} context
   */
  async shutdown(_dependencies, { outputs }) {
    stopSubscriptions.get(outputs.terminals)?.();
    stopSubscriptions.delete(outputs.terminals);
    sessionViewReleases.get(outputs.terminals)?.();
    sessionViewReleases.delete(outputs.terminals);
    cleanupSchedules.get(outputs.terminals).stop();
    cleanupSchedules.delete(outputs.terminals);
    await outputs.terminals.close();
  }
});

export { Vibe64TerminalsFeature };
