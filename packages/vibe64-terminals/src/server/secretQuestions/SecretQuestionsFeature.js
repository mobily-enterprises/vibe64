import { defineFeature } from "@jskit-ai/kernel/server/features";
import { isLocalhostCheckBypassEnabled } from "@local/vibe64-core/server/localhostCheckBypass";
import { createSessionChangedPublisher } from "@local/vibe64-core/server/sessionRealtimeEvents";
import { getStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { createSecretQuestionsActions } from "./secretQuestionsActions.js";
import { createSecretQuestionsService } from "./secretQuestionsService.js";
import { registerSecretQuestionsRoutes } from "./registerSecretQuestionsRoutes.js";

/** @typedef {import("../types.js").TerminalsService} TerminalsService */

// Secret questions: a session's AI asks the person for a private value by name; the person gives it on the session's
// card, which writes it to a private file the AI is told the path of, or declines. The AI's vibe64-helper secret
// reaches it through the terminals, which this fills; the person's card through its routes.
const SecretQuestionsFeature = defineFeature({
  id: "vibe64.secret-questions",
  domain: "vibe64-secret-questions",
  requires: {
    env: "runtime.env",
    events: "runtime.events",
    http: "runtime.http",
    project: "vibe64.project",
    terminals: "vibe64.terminals"
  },
  provides: {
    secretQuestions: "vibe64.secret-questions"
  },
  /**
   * @param {object} capabilities
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEnv} capabilities.env
   * @param {import("@jskit-ai/kernel/server/types").RuntimeEvents} capabilities.events
   * @param {import("@jskit-ai/kernel/server/types").RuntimeHttp} capabilities.http
   * @param {import("@local/vibe64-project/server/types").ProjectService} capabilities.project
   * @param {TerminalsService} capabilities.terminals
   */
  setup({ env, events, http, project, terminals }) {
    const secretQuestions = createSecretQuestionsService({
      project,
      publishSessionChanged: createSessionChangedPublisher({ events }),
      noteMainChat: (sessionId, input, options) => terminals.noteMainChat(sessionId, input, options)
    });
    // readable-check: allow setter-seam - cycle: vibe64.secret-questions requires vibe64.terminals
    terminals.setSecretQuestions(secretQuestions);
    registerSecretQuestionsRoutes(http, {
      localhostCheckBypassed: isLocalhostCheckBypassEnabled({ env }),
      projectContext: getStudioProjectContext()
    });
    return { secretQuestions };
  },
  actions({ secretQuestions }) {
    return createSecretQuestionsActions({ secretQuestions });
  },
  /**
   * @param {{ terminals: TerminalsService }} capabilities
   */
  shutdown({ terminals }) {
    // readable-check: allow setter-seam - cycle: vibe64.secret-questions requires vibe64.terminals
    terminals.setSecretQuestions(null);
  }
});

export { SecretQuestionsFeature };
