// A host's part in Report a problem, optional: what it adds to a report (its own pages' state, its versions, and
// the exact secret values its masking must also hide), and whether and how it delivers a report, which the person
// raises from Report a problem or a session's AI raises with vibe64-helper raise-problem. Its answer may give a link
// the person follows it at, and ask the person a question (such as leave to read the project to diagnose it), which
// the session shows as a card until the person allows it (`answerConsent`) or puts it away, which tells the host
// nothing. Without a host, a report is reviewed and then downloaded or copied, and Vibe64 sends it nowhere.
import { AppError } from "@jskit-ai/kernel/server/runtime";

const PROBLEM_REPORT_HOST_TOKEN = "vibe64.problem-reports.host";

/**
 * @typedef {object} ProblemReportPlace
 * @property {string} page the page's name, as the person saw it
 * @property {string} route the page's path
 * @property {string} projectSlug "" outside a project
 * @property {string} sessionId "" outside a session
 */

/**
 * @typedef {object} ProblemReportHostSection
 * @property {string} id
 * @property {string} title
 * @property {string} [state]
 * @property {{ code?: string, message?: string, at?: string } | null} [lastError]
 * @property {Record<string, string | number | boolean | null>} [fields]
 */

/**
 * @typedef {object} ProblemReportConsent
 * @property {string} id
 * @property {string} label
 * @property {string} description
 * @property {boolean} default
 */

/**
 * A question the host asks the person about a problem it was given: `id` at most 64 characters, `question` one line of
 * at most 300.
 * @typedef {object} ProblemReportConsentQuestion
 * @property {string} id
 * @property {string} question
 */

/**
 * What a delivered problem is known by: `link` an absolute https address the person follows it at.
 * @typedef {object} ProblemReportAnswer
 * @property {string} reference
 * @property {string} [message]
 * @property {string} [link]
 * @property {ProblemReportConsentQuestion} [consent]
 */

/**
 * @typedef {object} ProblemReportDelivery
 * @property {object} bundle the masked report, its note the person's words or the AI's
 * @property {Record<string, boolean>} consents the person's answers to the delivery's consents; none when an AI raises it
 * @property {object} actor the person it is raised for
 * @property {"person" | "agent"} raisedBy the person, from Report a problem, or the session's AI working for them
 * @property {string} title one line of at most 300 characters
 */

/**
 * @typedef {object} ProblemReportHost
 * @property {(request: { actor: object, place: ProblemReportPlace }) => Promise<{ sections?: ProblemReportHostSection[],
 *   versions?: Record<string, string>, secrets?: string[] }>} contribute
 * @property {(request: { actor: object }) => Promise<null | { label: string, description: string,
 *   consents: ProblemReportConsent[] }>} delivery how this host delivers a report to this person, or null
 * @property {(request: ProblemReportDelivery) => Promise<ProblemReportAnswer>} deliver
 * @property {(request: { consentId: string, allow: true, actor: object }) => Promise<{ message: string }>} [answerConsent]
 *   the signed-in person allows what the host asked; it refuses as a host refuses (an AppError). A host without it
 *   asks nothing.
 */

/** @type {ProblemReportHost} */
const NO_PROBLEM_REPORT_HOST = Object.freeze({
  async contribute() {
    return {};
  },
  async delivery() {
    return null;
  },
  async deliver() {
    throw new AppError(409, "This editor sends problem reports nowhere: download or copy the report instead.", {
      code: "vibe64_problem_report_no_delivery"
    });
  }
});

export { NO_PROBLEM_REPORT_HOST, PROBLEM_REPORT_HOST_TOKEN };
