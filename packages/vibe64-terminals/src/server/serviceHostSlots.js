import { assertBuiltInHelperCommandGroup } from "./helperCommandGroups.js";

/** @typedef {import("./types.js").ServiceState} ServiceState */

/**
 * What other owners fill after construction: the source editor, plan
 * completion, session Save and Update, a session's AI chosen at its first message, database tools and Report a
 * problem providers, vibe64-helper's own groups other packages run, and the assistant runtime's functions.
 * @param {object} dependencies
 * @param {ServiceState} dependencies.state
 */
function createServiceHostSlots({ state }) {
  /**
   * Replaces the named assistant runtime functions an owner supplies; the rest keep their defaults.
   * vibe64.accounts fills them (signInStatusRuntime.js and aiConnectionRuntime.js), and so does a
   * composing host's auth setup.
   * @param {object} input
   */
  function configureAssistantRuntime(input) {
    for (const name of [
      "claudeConnectionStatus",
      "codexConnectionStatus",
      "listConnections",
      "readAssistantAccess",
      "resolveAssistantUser",
      "createActionContext",
      "authorizeProjectMessage",
      "resolveConnection",
      "updateModelAccess"
    ]) {
      if (Object.hasOwn(input, name)) {
        // readable-check: allow method-probe - input validation: a host's assistant runtime configuration names functions
        if (typeof input[name] !== "function") {
          throw new TypeError(`Assistant runtime ${name} must be a function.`);
        }
        state.assistantRuntime[name] = input[name];
      }
    }
    return { configured: true, ok: true };
  }

  /**
   * The action context of work done for a person outside any request of theirs (an MCP client's call, a watch's
   * reading): the assistant host resolves them now, refusing one who has lost workspace access, and its context
   * resolves them again on every action, so each action checks their current access. `null` is the standalone
   * editor's local person.
   * @param {{ username?: string } | null} person
   */
  async function personActionContext(person) {
    const actor = await state.assistantRuntime.resolveAssistantUser(person);
    return state.assistantRuntime.createActionContext(actor);
  }

  /**
   * The person as the assistant host resolves them now (null for the standalone editor's local person), for an owner
   * that takes the actor itself; it refuses one who has lost workspace access.
   * @param {{ username?: string } | null} person
   */
  function resolvePerson(person) {
    return state.assistantRuntime.resolveAssistantUser(person);
  }

  /**
   * Fills or, at its owner's shutdown, clears the source editor provider.
   * @param {object | null} provider
   */
  function setSourceEditorProvider(provider) {
    if (provider !== null && typeof provider !== "object") {
      throw new TypeError("The source editor provider must be an object or null.");
    }
    state.slots.sourceEditorProvider = provider;
  }

  /**
   * Fills or, at its owner's shutdown, clears what follows a completed plan.
   * @param {Function | null} handler
   */
  function setPlanCompleted(handler) {
    if (handler !== null && typeof handler !== "function") {
      throw new TypeError("The completed plan handler must be a function or null.");
    }
    state.slots.planCompleted = handler;
  }

  /**
   * Fills or, at its owner's shutdown, clears the sessions owner's conversation size limit as routing reads it: the
   * host's measure of a native conversation, and whether a person's held message waits to reach its assistant. With it,
   * a pass's full conversation is zapped at a turn's end and the pass carried on (passConversationZap.js).
   * @param {{ measure: Function, messageWaiting: Function } | null} limit
   */
  function setConversationLimit(limit) {
    if (limit !== null && typeof limit !== "object") {
      throw new TypeError("The conversation limit must be an object or null.");
    }
    state.slots.conversationLimit = limit;
  }

  /**
   * Fills or, at its owner's shutdown, clears the session's own Update, which `vibe64-helper session update` runs.
   * @param {Function | null} handler
   */
  function setSessionUpdate(handler) {
    if (handler !== null && typeof handler !== "function") {
      throw new TypeError("The session Update handler must be a function or null.");
    }
    state.slots.sessionUpdate = handler;
  }

  /**
   * Fills or, at its owner's shutdown, clears the session's own Save, which `vibe64-helper session save` runs.
   * @param {Function | null} handler
   */
  function setSessionSave(handler) {
    if (handler !== null && typeof handler !== "function") {
      throw new TypeError("The session Save handler must be a function or null.");
    }
    state.slots.sessionSave = handler;
  }

  /**
   * Fills or, at its owner's shutdown, clears the sessions owner's choice of a new session's AI, which the first message
   * of a session with none records (assistantRoutingAdmission.js).
   * @param {Function | null} handler
   */
  function setSessionStart(handler) {
    if (handler !== null && typeof handler !== "function") {
      throw new TypeError("The session start handler must be a function or null.");
    }
    state.slots.sessionStart = handler;
  }

  /**
   * Fills or, at its owner's shutdown, clears Colleague's answer to whether one of its turns runs for a project
   * (`(projectSlug) => Promise<boolean>`), which idle cleanup reads: a project under a running Colleague turn stays open.
   * @param {Function | null} reader
   */
  function setColleagueTurnRunning(reader) {
    if (reader !== null && typeof reader !== "function") {
      throw new TypeError("The Colleague turn reader must be a function or null.");
    }
    state.slots.colleagueTurnRunning = reader;
  }

  /**
   * Fills or, at its owner's shutdown, clears the database tools provider.
   * @param {object | null} provider
   */
  function setDatabaseToolsProvider(provider) {
    if (provider !== null && typeof provider !== "object") {
      throw new TypeError("The database tools provider must be an object or null.");
    }
    state.slots.databaseToolsProvider = provider;
  }

  /**
   * Fills or, at its owner's shutdown, clears Report a problem, through which `vibe64-helper raise-problem` and a
   * shared database server's restart or stop raise a problem.
   * @param {object | null} service
   */
  function setProblemReports(service) {
    if (service !== null && typeof service !== "object") {
      throw new TypeError("The problem reports service must be an object or null.");
    }
    state.slots.problemReports = service;
  }

  /**
   * Fills or, at its owner's shutdown, clears secret questions, which `vibe64-helper secret` asks, lists and forgets.
   * @param {object | null} service
   */
  function setSecretQuestions(service) {
    if (service !== null && typeof service !== "object") {
      throw new TypeError("The secret questions service must be an object or null.");
    }
    state.slots.secretQuestions = service;
  }

  /**
   * Fills or, at its owner's shutdown, clears the pages service the agent's pages command publishes through.
   * @param {object | null} provider
   */
  function setPagesProvider(provider) {
    if (provider !== null && typeof provider !== "object") {
      throw new TypeError("The pages provider must be an object or null.");
    }
    state.slots.pagesProvider = provider;
  }

  /**
   * Adds one of vibe64-helper's own groups that another package runs (browser, by vibe64.browser-loan). It runs through
   * the session control's group route, as services does, before a host's groups; a host group never takes its name.
   * @param {import("./types.js").HelperCommandGroup} group
   */
  function registerBuiltInHelperCommandGroup(group) {
    assertBuiltInHelperCommandGroup(group, state.slots.builtInHelperCommandGroups);
    state.slots.builtInHelperCommandGroups = Object.freeze([...state.slots.builtInHelperCommandGroups, group]);
  }

  return Object.freeze({
    // readable-check: allow setter-seam - cycle: vibe64.accounts requires vibe64.terminals, and a composing host's auth setup fills it too
    configureAssistantRuntime,
    personActionContext,
    resolvePerson,
    // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
    // readable-check: allow setter-seam - cycle: vibe64.browser-loan requires vibe64.terminals
    registerBuiltInHelperCommandGroup,
    // readable-check: allow setter-seam - cycle: vibe64.colleague requires vibe64.terminals
    setColleagueTurnRunning,
    // readable-check: allow setter-seam - cycle: vibe64.database-tools requires vibe64.terminals
    setDatabaseToolsProvider,
    // readable-check: allow setter-seam - cycle: vibe64.problem-reports requires vibe64.terminals
    setProblemReports,
    // readable-check: allow setter-seam - cycle: vibe64.secret-questions requires vibe64.terminals
    setSecretQuestions,
    // readable-check: allow setter-seam - cycle: vibe64.pages requires vibe64.terminals
    setPagesProvider,
    // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
    setConversationLimit,
    // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
    setPlanCompleted,
    // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
    setSessionSave,
    // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
    setSessionStart,
    // readable-check: allow setter-seam - cycle: vibe64.sessions requires vibe64.terminals
    setSessionUpdate,
    // readable-check: allow setter-seam - cycle: vibe64.source-editor requires vibe64.terminals
    setSourceEditorProvider
  });
}

export {
  createServiceHostSlots
};
