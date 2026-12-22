// Irreversible publishing runs only after the person confirms the exact plan:
// with Publish on Vibe64's own Packages page, or with their own typed yes to the
// Main chat AI's question (releaseOrchestrator.js confirmAnswered, the owner,
// 22 Dec 2026). No assistant opens or redeems a confirmation: they come only
// from the person's own request on the "api" channel. Tokens are never stored;
// the record keeps their hash.
import path from "node:path";

import {
  issuePublishConfirmation,
  publishConfirmationTokenMatches,
  redeemPublishConfirmation
} from "@local/vibe64-packaging/server/confirmationToken";
import { publishPlanDisplayId } from "@local/vibe64-packaging/server/plan";
import { PACKAGES_PAGE } from "@local/vibe64-core/shared/pageNames";

import { readJsonFile, serialized, writeJsonFile } from "./state/jsonFile.js";
import { publishingError } from "./publishingError.js";

const CONFIRMATIONS_CONTRACT = "vibe64.publishing-confirmations.v1";
const PLAN_HASH = /^sha256:[0-9a-f]{64}$/u;
const KEEP = 20;

/**
 * Who is acting, from the execution context: only a person's own page request
 * is a person. Colleague turns, automation and internal calls never are.
 */
function confirmingActor({ channel, assistant, user }) {
  if (assistant || channel !== "api") {
    return { kind: "assistant", id: "assistant" };
  }
  return { kind: "person", id: String(user?.id || user?.userKey || user?.username || "local-person") };
}

/**
 * @param {object} dependencies
 * @param {string} dependencies.runtimeRoot
 * @param {() => number} [dependencies.now]
 * @param {number} [dependencies.ttlMs]
 */
function createConfirmationService({
  runtimeRoot,
  now = () => Date.now(),
  ttlMs
}) {
  if (!path.isAbsolute(runtimeRoot || "")) throw new TypeError("Confirmations need the project's publishing folder.");
  const file = path.join(runtimeRoot, "confirmations.json");
  const exclusive = serialized();

  async function read() {
    const value = await readJsonFile(file, () => ({ contract: CONFIRMATIONS_CONTRACT, records: [], pendingRequest: null }));
    if (value?.contract !== CONFIRMATIONS_CONTRACT) {
      throw publishingError("Saved confirmations are not readable.", "vibe64_publishing_confirmations_unreadable");
    }
    return value;
  }

  async function write(value) {
    await writeJsonFile(file, { ...value, contract: CONFIRMATIONS_CONTRACT, records: value.records.slice(-KEEP) });
  }

  async function pendingRequest() {
    return (await read()).pendingRequest || null;
  }

  /**
   * An assistant (or the person) asks for the confirmation prompt to open for
   * this plan and its targets. Nothing runs; the Packages page shows the request.
   */
  function request({ planHash, targetIds, requestedBy = "assistant" } = {}) {
    return exclusive(async () => {
      if (!PLAN_HASH.test(planHash || "")) {
        throw publishingError("A confirmation request needs the plan hash.", "vibe64_publishing_confirmation_invalid");
      }
      if (!Array.isArray(targetIds) || !targetIds.length || !targetIds.every((id) => typeof id === "string" && id)) {
        throw publishingError("A confirmation request needs the plan's target ids.", "vibe64_publishing_confirmation_targets_required");
      }
      const value = await read();
      value.pendingRequest = {
        planHash,
        planId: publishPlanDisplayId(planHash),
        targetIds: [...targetIds],
        requestedBy: requestedBy === "person" ? "person" : "assistant",
        requestedAt: new Date(now()).toISOString()
      };
      await write(value);
      return value.pendingRequest;
    });
  }

  function dismissRequest() {
    return exclusive(async () => {
      const value = await read();
      value.pendingRequest = null;
      await write(value);
      return null;
    });
  }

  /**
   * The person opens the confirmation for one plan: a one-shot token for this
   * page only, bound to the plan hash and to them.
   */
  function open({ planHash, actor } = {}) {
    return exclusive(async () => {
      const { token, record } = issuePublishConfirmation({ planHash, actor, now: now(), ...(ttlMs ? { ttlMs } : {}) });
      const value = await read();
      value.records.push(record);
      await write(value);
      return { token, expiresAt: record.expiresAt };
    });
  }

  /**
   * Redeems and persists the used record before anything irreversible runs.
   */
  function redeem({ planHash, token, actor } = {}) {
    return exclusive(async () => {
      if (actor?.kind !== "person") {
        throw publishingError(
          `Only you can confirm publishing, on the ${PACKAGES_PAGE} page. An assistant's request is not a confirmation.`,
          "VIBE64_PUBLISH_CONFIRMATION_NOT_PERSON",
          { messageCode: "vibe64_publishing_confirmation_person_only" }
        );
      }
      const value = await read();
      // The token names this person's record; redeeming it says what else is
      // wrong (already used, expired or another plan).
      const index = value.records.findIndex((record) => record.actorId === actor.id && publishConfirmationTokenMatches(record, token));
      if (index === -1) {
        throw publishingError(`Open the confirmation on the ${PACKAGES_PAGE} page first.`, "VIBE64_PUBLISH_CONFIRMATION_INVALID", {
          messageCode: "vibe64_publishing_confirmation_not_opened"
        });
      }
      const redeemed = redeemPublishConfirmation({ token, planHash, actor, record: value.records[index], now: now() });
      value.records[index] = redeemed;
      if (value.pendingRequest?.planHash === planHash) value.pendingRequest = null;
      await write(value);
      return redeemed;
    });
  }

  return Object.freeze({
    file,
    pendingRequest,
    request,
    dismissRequest,
    open,
    redeem
  });
}

export { createConfirmationService, confirmingActor };
