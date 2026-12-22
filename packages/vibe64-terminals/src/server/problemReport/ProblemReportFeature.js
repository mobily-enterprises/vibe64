import { defineFeature } from "@jskit-ai/kernel/server/features";
import { isLocalhostCheckBypassEnabled } from "@local/vibe64-core/server/localhostCheckBypass";
import { currentOsUser } from "@local/vibe64-core/server/osUserIdentity";
import { createSessionChangedPublisher } from "@local/vibe64-core/server/sessionRealtimeEvents";
import { getStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { VIBE64_SYSTEM_ROOT_ENV, studioAppVersion } from "@local/vibe64-core/server/studioRoots";
import { createProblemConsentsService } from "./problemConsentsService.js";
import { createProblemReportActions } from "./problemReportActions.js";
import { NO_PROBLEM_REPORT_HOST, PROBLEM_REPORT_HOST_TOKEN } from "./problemReportHost.js";
import { createProblemReportService } from "./problemReportService.js";
import { registerProblemReportRoutes } from "./registerProblemReportRoutes.js";

/** @typedef {import("../types.js").TerminalsService} TerminalsService */

/**
 * Who reports: the person the action context names. Only an editor without a host (Vibe64 on a person's own computer,
 * where every request is already the loopback Studio's) lets that computer's person stand in for a missing one; with a
 * host, a missing person refuses.
 * @param {boolean} hosted
 */
function createReporter(hosted) {
  return function reporter(user) {
    if (user) return user;
    if (hosted) return null;
    const person = currentOsUser();
    return person?.username ? { uid: person.uid, username: person.username, role: "owner" } : null;
  };
}

// Report a problem: one masked bundle of what the editor saw around a problem, reviewed by the person, then
// downloaded, copied or (when a host delivers it) sent; or raised by a session's AI (vibe64-helper raise-problem, which
// reaches it through the terminals, which this fills), sent at once. A host's question about a problem is the
// session's card until the person answers it.
const ProblemReportFeature = defineFeature({
  id: "vibe64.problem-reports",
  domain: "vibe64-problem-reports",
  requires: {
    env: "runtime.env",
    events: "runtime.events",
    http: "runtime.http",
    logger: "runtime.logger",
    project: "vibe64.project",
    terminals: "vibe64.terminals"
  },
  optional: {
    host: PROBLEM_REPORT_HOST_TOKEN
  },
  provides: {
    problemConsents: "vibe64.problem-consents",
    problemReports: "vibe64.problem-reports"
  },
  /**
   * @param {object} capabilities
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} capabilities.env
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEvents} capabilities.events
   * @param {import("@jskit-ai/kernel/server/types").RuntimeHttp} capabilities.http
   * @param {import("@jskit-ai/kernel/server/types").RuntimeLogger} capabilities.logger
   * @param {import("@local/vibe64-project/server/types").ProjectService} capabilities.project
   * @param {TerminalsService} capabilities.terminals
   * @param {import("./problemReportHost.js").ProblemReportHost | null} capabilities.host
   */
  setup({ env, events, http, logger, project, terminals, host }) {
    const reporter = createReporter(Boolean(host));
    const problemConsents = createProblemConsentsService({
      project,
      host: host ?? NO_PROBLEM_REPORT_HOST,
      reporter,
      publishSessionChanged: createSessionChangedPublisher({ events })
    });
    const problemReports = createProblemReportService({
      sessions: { read: (sessionId, window) => terminals.readProblemReportSession(sessionId, window) },
      host: host ?? NO_PROBLEM_REPORT_HOST,
      reporter,
      systemRoot: String(env[VIBE64_SYSTEM_ROOT_ENV] || ""),
      consents: problemConsents,
      runInProject: (projectSlug, operation) => project.runInProjectContext(projectSlug, operation),
      logger,
      appVersion: studioAppVersion({ env })
    });
    // readable-check: allow setter-seam - cycle: vibe64.problem-reports requires vibe64.terminals
    terminals.setProblemReports(problemReports);
    registerProblemReportRoutes(http, {
      localhostCheckBypassed: isLocalhostCheckBypassEnabled({ env }),
      projectContext: getStudioProjectContext()
    });
    return { problemConsents, problemReports };
  },
  actions({ problemConsents, problemReports }) {
    return createProblemReportActions({ problemConsents, problemReports });
  },
  /**
   * @param {{ terminals: TerminalsService }} capabilities
   */
  shutdown({ terminals }) {
    // readable-check: allow setter-seam - cycle: vibe64.problem-reports requires vibe64.terminals
    terminals.setProblemReports(null);
  }
});

export { ProblemReportFeature, createReporter };
