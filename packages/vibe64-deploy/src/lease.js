// The lease a Deploy holds while it runs (steps.js deploy), where the adapter takes leases: `deploy:<deployment id>`,
// renewed at each step and given up at the end, so two Deploys of one deployment never run at once.
import { deployError } from "./failures.js";

const LEASE_SECONDS = 600;

/**
 * When the holder took the lease, as a phrase: `since 09:41 UTC` (with the date when it was not today), or `a moment ago`
 * when the provider gave no time or one that is no time.
 * @param {unknown} since an ISO time
 * @param {Date} [now]
 */
function sinceWords(since, now = new Date()) {
  const at = since ? new Date(String(since)) : null;
  if (!at || Number.isNaN(at.getTime())) return "a moment ago";
  const iso = at.toISOString();
  const today = iso.slice(0, 10) === now.toISOString().slice(0, 10);
  return `since ${today ? "" : `${iso.slice(0, 10)} `}${iso.slice(11, 16)} UTC`;
}

/**
 * The lease a Deploy holds, where the adapter takes leases: taken, or refused naming who holds it and since when.
 * @param {any} adapter @param {any} record @param {string} holder such as "Vibe64 on my-workstation"
 */
async function takeDeployLease(adapter, record, holder) {
  if (!adapter.lease) return null;
  try {
    return await adapter.lease.take(`deploy:${record.deploymentId}`, holder, LEASE_SECONDS);
  } catch (error) {
    if (error?.code !== "lease_held") throw error;
    const held = error.details ?? {};
    throw deployError("production_deploy_lease_held", `Another ${held.holder ?? "Vibe64"} is deploying this ${sinceWords(held.since)}; try again when it finishes.`, 409, held);
  }
}

export { LEASE_SECONDS, takeDeployLease };
