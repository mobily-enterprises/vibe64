import { createHash } from "node:crypto";

// mobilynet's keys that need approval in front of a fetch, as its gate answers them (its docs/stages/held-keys.md, and
// its customers package's approvals.js and approvalParts.js at fb63dc9be): a request the key makes with no approval is
// answered `428 approval_required` naming a new approval (`apr_…`, until when, and the line its approver sees), filed
// bound to the request's method, path, query, body (an upload's by its MobilyNet-Content-SHA256) and Idempotency-Key;
// its read (`GET /v1/approvals/{id}`, which needs none) answers its state; and the same request sent again naming an
// approved approval (`MobilyNet-Approval`) reaches the fetch behind, once. Another request naming it, or a second use,
// is `403 approval_refused` (`other_request`, `used`), a waiting one named `428` again, a refused one `403` with its
// reason.

// What an approval's read answers, by the word a test gives: its state and reason (approvals.js keyView).
const DECIDED = Object.freeze({
  waiting: { state: "waiting", reason: null },
  approved: { state: "approved", reason: null },
  refused: { state: "refused", reason: "refused" },
  timed_out: { state: "refused", reason: "timed_out" },
  no_approver: { state: "refused", reason: "no_approver" },
  ended: { state: "ended", reason: "ended" }
});
const APPROVAL_READ = /^\/v1\/approvals\/([^/]+)$/u;

/** mobilynet's JSON answer. @param {number} status @param {unknown} body */
const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A request's body as its bytes: a string or Buffer as it is, a streamed one (a prebuilt release's tar) read whole. */
async function bytesOf(body) {
  if (body === undefined || body === null) return null;
  if (typeof body === "string" || Buffer.isBuffer(body)) return Buffer.from(body);
  const chunks = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** The id of the `count`-th approval, sixteen letters as mobilynet's are (`apr_[a-z2-7]{16}`). @param {number} count */
function approvalId(count) {
  let letters = "";
  for (let left = count; left > 0; left = Math.floor(left / 26)) letters = String.fromCharCode(97 + (left % 26)) + letters;
  return `apr_${letters.padStart(16, "a")}`;
}

/**
 * @param {(input: any, init?: any) => Promise<Response>} fetch what answers a request that needs no approval, and one
 *   sent again with its approval
 * @param {object} [options]
 * @param {(request: { method: string, path: string }) => boolean} [options.gated] which requests need approval: every
 *   one but a read, by default
 * @param {(request: { method: string, path: string }) => string[]} [options.decide] what each approval's reads answer in
 *   turn (DECIDED's words), its last again after: `waiting`, then `approved`, by default
 */
function heldKeyFetch(fetch, { gated = ({ method }) => method !== "GET", decide = () => ["waiting", "approved"] } = {}) {
  const approvals = new Map();
  /** Every request as it came: its method, path and query, Idempotency-Key, approval named, headers and body's bytes. */
  const sent = [];

  return {
    sent,
    approvals,
    async fetch(input, init = {}) {
      const url = new URL(String(input));
      const method = String(init.method ?? "GET").toUpperCase();
      const headers = new Headers(init.headers ?? {});
      const bytes = await bytesOf(init.body);
      const named = headers.get("mobilynet-approval");
      sent.push({
        method, path: url.pathname, search: url.search, idempotencyKey: headers.get("idempotency-key"), approval: named,
        headers: Object.fromEntries(headers), bytes
      });
      const read = APPROVAL_READ.exec(url.pathname);
      if (method === "GET" && read) {
        const approval = approvals.get(read[1]);
        if (!approval) return answer(404, { error: { code: "not_found", message: "No such approval." } });
        const word = approval.answers.length > 1 ? approval.answers.shift() : approval.answers[0];
        Object.assign(approval, DECIDED[word]);
        const { id, state, reason, summary, requestedAt, expiresAt } = approval;
        return answer(200, { approval: { id, state, reason, summary, requestedAt, expiresAt } });
      }
      const request = { method, path: url.pathname };
      if (!gated(request)) return fetch(input, { ...init, body: bytes ?? undefined });
      const upload = init.body !== undefined && typeof init.body !== "string" && !Buffer.isBuffer(init.body);
      const body = upload ? `upload:${headers.get("mobilynet-content-sha256")}` : createHash("sha256").update(bytes ?? "null").digest("hex");
      const binding = JSON.stringify([method, url.pathname, url.search, body, headers.get("idempotency-key")]);
      if (named) {
        const approval = approvals.get(named);
        if (!approval || approval.binding !== binding) return answer(403, { error: { code: "approval_refused", message: "This approval is for another request.", details: { reason: "other_request", approval: null } } });
        if (approval.state === "waiting") return answer(428, { error: { code: "approval_required", message: "waiting", details: { approval: { id: approval.id } } } });
        if (approval.state !== "approved") return answer(403, { error: { code: "approval_refused", message: approval.reason, details: { reason: approval.reason, approval: { id: approval.id } } } });
        if (approval.used) return answer(403, { error: { code: "approval_refused", message: "This approval was used already.", details: { reason: "used", approval: { id: approval.id } } } });
        approval.used = true;
        return fetch(input, { ...init, body: bytes ?? undefined });
      }
      const id = approvalId(approvals.size + 1);
      const summary = `deploy from 203.0.113.9 in memobot: ${method} ${url.pathname}`;
      const approval = {
        id, binding, summary, answers: [...decide(request)], state: "waiting", reason: null, used: false, sentAt: sent.length - 1,
        requestedAt: "2026-12-01T09:00:00.000Z", expiresAt: "2026-12-01T09:01:00.000Z"
      };
      approvals.set(id, approval);
      return answer(428, {
        error: {
          code: "approval_required",
          message: `This key needs approval for each operation: waiting for an approver of the organisation (mn approve) to approve ${summary}`,
          details: { approval: { id, expiresAt: approval.expiresAt, summary } }
        }
      });
    }
  };
}

export { approvalId, heldKeyFetch };
