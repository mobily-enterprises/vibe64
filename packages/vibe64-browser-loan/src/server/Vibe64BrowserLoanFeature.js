import { defineFeature } from "@jskit-ai/kernel/server/features";
import { isLocalhostCheckBypassEnabled } from "@local/vibe64-core/server/localhostCheckBypass";
import { vibe64SessionViewersRoom } from "@local/vibe64-core/server/sessionRealtimeEvents";
import { getStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";

import { ALLOWED_OPS, EXTENSION_IDS, PROTOCOL_VERSION } from "../../extension/protocol.js";
import { BROWSER_LOAN_CHANGED_EVENT } from "../shared/browserExtension.js";
import { createBrowserCommandGroup } from "./browserCommandGroup.js";
import { assertEditorOrigins, BROWSER_EXTENSION_EDITOR_ORIGINS_TOKEN, createBrowserExtensionDownload } from "./browserExtensionZip.js";
import { createBrowserLoan } from "./browserLoan.js";
import { createBrowserLoanActions, createBrowserLoanOperations } from "./browserLoanActions.js";
import { createBrowserLoanRelay } from "./browserLoanRelay.js";
import { registerBrowserLoanRoutes, registerBrowserLoanSocketRoute } from "./browserLoanRoutes.js";
import { createBrowserSiteLists } from "./browserSiteLists.js";
import { BROWSER_LOAN_LENDER_POLICY_TOKEN, assertLenderPolicy, createLocalLenderPolicy } from "./lenderPolicy.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEnv} RuntimeEnv */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeEvents} RuntimeEvents */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeFastify} RuntimeFastify */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeHttp} RuntimeHttp */
/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeLogger} RuntimeLogger */
/** @typedef {import("@local/vibe64-terminals/server/types").TerminalsService} TerminalsService */
/** @typedef {import("./types.js").BrowserLenderPolicy} BrowserLenderPolicy */
/** @typedef {import("./types.js").BrowserLoan} BrowserLoan */
/** @typedef {import("./types.js").BrowserLoanRelay} BrowserLoanRelay */
/** @typedef {import("./types.js").BrowserSiteLists} BrowserSiteLists */

const BROWSER_LOAN_TOKEN = "vibe64.browser-loan";
const BROWSER_LOAN_RELAY_TOKEN = "vibe64.browser-loan.relay";
const BROWSER_SITE_LISTS_TOKEN = "vibe64.browser-loan.site-lists";

/**
 * The host's lender policy, or the local editor's own rule without one.
 * @param {{ env: RuntimeEnv, lenderPolicy: BrowserLenderPolicy | null }} capabilities
 */
function lenderPolicyOf({ env, lenderPolicy }) {
  return lenderPolicy ?? createLocalLenderPolicy({ localhostCheckBypassed: isLocalhostCheckBypassEnabled({ env }) });
}

/**
 * The browser loan: a person lends their own browser to one session, whose AI drives it through the relay while the
 * loan holds, within the lender's site lists. Who may lend is the host's lender policy, the local editor's own rule
 * without one (lenderPolicy.js).
 */
const Vibe64BrowserLoanFeature = defineFeature({
  id: "vibe64.browser-loan",
  domain: "vibe64-browser-loan",
  requires: {
    env: "runtime.env",
    events: "runtime.events",
    fastify: "runtime.fastify",
    http: "runtime.http",
    logger: "runtime.logger",
    terminals: "vibe64.terminals"
  },
  // A composed host may replace who lends (the default is the local editor's person), and add its own editor addresses
  // to the extension's download (the default is only the editor on this computer).
  optional: {
    editorOrigins: BROWSER_EXTENSION_EDITOR_ORIGINS_TOKEN,
    lenderPolicy: BROWSER_LOAN_LENDER_POLICY_TOKEN
  },
  provides: {
    browserLoan: BROWSER_LOAN_TOKEN,
    browserLoanRelay: BROWSER_LOAN_RELAY_TOKEN,
    browserSiteLists: BROWSER_SITE_LISTS_TOKEN
  },
  /**
   * @param {object} capabilities
   * @param {RuntimeEnv} capabilities.env
   * @param {ReadonlyArray<string> | null} capabilities.editorOrigins
   * @param {RuntimeEvents} capabilities.events
   * @param {RuntimeFastify} capabilities.fastify
   * @param {RuntimeHttp} capabilities.http
   * @param {BrowserLenderPolicy | null} capabilities.lenderPolicy
   * @param {RuntimeLogger} capabilities.logger
   * @param {TerminalsService} capabilities.terminals
   */
  setup({ editorOrigins, env, events, fastify, http, lenderPolicy, logger, terminals }) {
    assertLenderPolicy(lenderPolicy);
    assertEditorOrigins(editorOrigins);
    const localhostCheckBypassed = isLocalhostCheckBypassEnabled({ env });
    const policy = lenderPolicyOf({ env, lenderPolicy });
    const browserLoan = createBrowserLoan({
      lenderPolicy: policy,
      // Only who can open the session hears it: the banner then reads the loan again.
      publish: async ({ projectSlug, sessionId }) => {
        try {
          await events.publish({
            type: "entity.changed",
            source: "vibe64",
            entity: "browser-loan",
            operation: "updated",
            entityId: sessionId,
            scope: { kind: "global", id: null },
            occurredAt: new Date().toISOString(),
            realtime: {
              audience: { room: vibe64SessionViewersRoom(projectSlug, sessionId) },
              event: BROWSER_LOAN_CHANGED_EVENT,
              payload: { projectSlug, sessionId }
            }
          });
        } catch (error) {
          logger.warn({ error, projectSlug, sessionId }, "Browser loan change could not be published.");
        }
      }
    });
    // Archiving the session the browser is lent to ends the loan, as the archive announces it.
    events.register({
      id: "vibe64.browser-loan.archived-session",
      matches: (event) => event.type === "entity.changed" && event.entity === "session" &&
        (event.realtime?.payload?.status === "archived" || event.realtime?.payload?.reason === "session-archived"),
      handle: (event) => {
        browserLoan.sessionArchived({ projectSlug: event.realtime?.payload?.projectSlug, sessionId: event.entityId });
      }
    });
    // A change to the lender's site lists reaches the lent browser at once.
    const browserSiteLists = createBrowserSiteLists({
      systemRoot: getStudioProjectContext().systemRoot,
      lenderPolicy: policy,
      onChange: (lists) => browserLoanRelay.sendSiteLists(lists)
    });
    const browserLoanRelay = createBrowserLoanRelay({
      browserLoan,
      extensionIds: EXTENSION_IDS,
      ops: ALLOWED_OPS,
      protocolVersion: PROTOCOL_VERSION,
      siteLists: () => browserSiteLists.current(),
      logger
    });
    // vibe64-helper browser: one of vibe64-helper's own groups, which the session control runs for the lender.
    // readable-check: allow setter-seam - cycle: vibe64.browser-loan requires vibe64.terminals, whose session control runs vibe64-helper browser
    terminals.registerBuiltInHelperCommandGroup(createBrowserCommandGroup({ browserLoan, relay: browserLoanRelay }));
    registerBrowserLoanRoutes(http, { localhostCheckBypassed });
    registerBrowserLoanSocketRoute(fastify, { relay: browserLoanRelay });
    return { browserLoan, browserLoanRelay, browserSiteLists };
  },
  /**
   * @param {object} capabilities
   * @param {BrowserLoan} capabilities.browserLoan
   * @param {BrowserSiteLists} capabilities.browserSiteLists
   * @param {ReadonlyArray<string> | null} capabilities.editorOrigins
   * @param {RuntimeEnv} capabilities.env
   * @param {BrowserLenderPolicy | null} capabilities.lenderPolicy
   */
  actions({ browserLoan, browserSiteLists, editorOrigins, env, lenderPolicy }) {
    return createBrowserLoanActions({
      browserExtensionDownload: createBrowserExtensionDownload({ editorOrigins: editorOrigins ?? [] }),
      browserLoan,
      browserLoanOperations: createBrowserLoanOperations({ browserLoan, lenderPolicy: lenderPolicyOf({ env, lenderPolicy }) }),
      browserSiteLists
    });
  },
  /**
   * The loan ends with the editor, and the lent browser's socket closes.
   * @param {object} _capabilities
   * @param {{ outputs: { browserLoanRelay: BrowserLoanRelay } }} context
   */
  shutdown(_capabilities, { outputs }) {
    outputs.browserLoanRelay.close();
  }
});

export { BROWSER_LOAN_RELAY_TOKEN, BROWSER_LOAN_TOKEN, BROWSER_SITE_LISTS_TOKEN, Vibe64BrowserLoanFeature };
