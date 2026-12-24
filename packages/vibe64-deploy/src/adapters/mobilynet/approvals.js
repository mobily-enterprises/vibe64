import { tellWait } from "../../report.js";

// A mobilynet key that needs approval (mobilynet's held keys, its docs/stages/held-keys.md at fb63dc9be) opens nothing
// alone: each request it makes but a few reads is answered `428 approval_required`, naming an approval (`apr_…`), until
// the organisation's approver answers it with `mn approve` on an owner's or admin's computer. The client (client.js)
// waits for that answer (approvalOf), telling the run that made the request (report.js tellWait), and sends an approved
// request again as it was, byte for byte with its Idempotency-Key, body or upload, naming the approval
// (`MobilyNet-Approval`), once: an approval admits its one request once. Any other answer stops the request, waiting
// for a person, in the engine's words (approvalWords): why, and what they do. A key that needs none is never answered
// 428, and nothing it sends changes.

// An approval as mobilynet names one (its approvalParts.js APPROVAL_ID); the client waits for no other.
const APPROVAL_ID = /^apr_[a-z2-7]{16}$/u;
// The approvals' own reads, which mobilynet answers with none, so never wait for one.
const APPROVALS_PATH = "/v1/approvals/";
// Each read of an approval (`GET /v1/approvals/{id}?wait=`) waits at mobilynet this long at most while it is waiting,
// mobilynet's longest; the client reads it at most APPROVAL_READS times (mobilynet refuses one unanswered after 60
// seconds, `timed_out`, so three reads see its answer), then stops as mobilynet would have.
const APPROVAL_WAIT_SECONDS = 25;
const APPROVAL_READS = 5;
// Why mobilynet refused a request of a key that needs approval, by its reason (its approvals.js REFUSALS).
const APPROVAL_WHY = Object.freeze({
  no_approver: "no approver of its mobilynet organisation is running mn approve",
  timed_out: "no approver answered within 60 seconds",
  refused: "the approver refused it",
  ended: "the mn approve that approved it ended (Ctrl-C, or its connection was lost)",
  expired: "its approval wasn't used within 60 seconds",
  used: "its approval was used already",
  other_request: "its approval was another request's"
});
// What the person does after any of them but the approver's no: mn approve runs where its organisation's approver is.
const RUN_APPROVE = "run mn approve on your computer (or ask an owner or admin of the mobilynet organisation to run it on theirs)";

/**
 * What the person reads when a request of a key that needs approval was refused, by mobilynet's reason, and what they
 * do: ask the approver who said no why, else run mn approve and try again.
 * @param {string | undefined} reason
 */
function approvalRefusedWords(reason) {
  const why = Object.hasOwn(APPROVAL_WHY, String(reason)) ? APPROVAL_WHY[reason] : `mobilynet refused its approval${reason ? ` (${reason})` : ""}`;
  return reason === "refused"
    ? `This key needs approval for each request, and ${why}: ask the approver why before trying again.`
    : `This key needs approval for each request, and ${why}: ${RUN_APPROVE}, then try again.`;
}

/**
 * The engine's words for a key that needs approval refused (`approval_refused`), or asked for an approval the client
 * didn't wait for (`approval_required`: one named none, or asked again once `approved` was sent); null for any other
 * refusal, which keeps mobilynet's words.
 * @param {string} code @param {any} errorBody @param {string | null} approved the approval the request was sent with
 */
function approvalWords(code, errorBody, approved) {
  if (code === "approval_refused") return approvalRefusedWords(errorBody?.details?.reason);
  if (code !== "approval_required") return null;
  const why = approved ? "mobilynet asked to approve it again once it was approved, so it wasn't sent again" : "mobilynet named no approval to wait for";
  return `This key needs approval for each request, and ${why}: ${RUN_APPROVE}, then try again.`;
}

/** The words of a run's wait for an approval: what the person does, and the line its approver sees. @param {string} [summary] */
const approvalWaitWords = (summary) => `Waiting for approval: ${RUN_APPROVE}, and approve this request${summary ? `: ${summary}` : ""}.`;

/**
 * The approval mobilynet's answer to a request asks the client to wait for: its `428 approval_required` naming one, to a
 * request not sent with one yet and not itself an approval's read; null for any other answer.
 * @param {{ status: number, code: string | null, errorBody: any, approved: string | null, path: string }} answered
 * @returns {{ id: string, summary?: string, expiresAt?: string } | null}
 */
function approvalAsked({ status, code, errorBody, approved, path }) {
  if (status !== 428 || code !== "approval_required" || approved || path.startsWith(APPROVALS_PATH)) return null;
  const asked = errorBody?.details?.approval;
  return APPROVAL_ID.test(String(asked?.id ?? "")) ? asked : null;
}

/**
 * Waits for the organisation's approver to answer a request of a key that needs approval (its `428`), telling the run
 * that made the request (report.js tellWait): reads the approval with `read` (the client's long poll, holding no slot in
 * flight) until it is no longer `waiting`. Answers `{ approved }`, its id, once approved; else `{ refused }`, the `403
 * approval_refused` a MobilynetError is made of, saying why (refused, timed out, no approver, ended), which waits for a
 * person.
 * @param {{ id: string, summary?: string, expiresAt?: string }} asked mobilynet's `details.approval`
 * @param {(path: string, wait: number) => Promise<any>} read the client's read of an approval, waiting `wait` seconds
 * @returns {Promise<{ approved: string } | { refused: { status: number, code: string, message: string, details: any } }>}
 */
async function approvalOf(asked, read) {
  tellWait({ for: "approval", words: approvalWaitWords(asked.summary), approval: { id: asked.id, summary: asked.summary ?? null, expiresAt: asked.expiresAt ?? null } });
  let reason = "timed_out";
  for (let reads = 0; reads < APPROVAL_READS; reads += 1) {
    const approval = (await read(`${APPROVALS_PATH}${encodeURIComponent(asked.id)}`, APPROVAL_WAIT_SECONDS))?.approval;
    if (approval?.state === "approved") return { approved: asked.id };
    if (approval?.state !== "waiting") {
      // Its reason, else its state where that is a reason of its own (ended, refused); never the approver's no for a
      // read that names none, or a state that isn't it, so only an approver who said no is asked why.
      reason = approval?.reason ?? approval?.state ?? null;
      break;
    }
  }
  return { refused: { status: 403, code: "approval_refused", message: approvalRefusedWords(reason), details: { reason, approval: { id: asked.id } } } };
}

export { approvalAsked, approvalOf, approvalWords };
