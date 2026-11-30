// The lease a Deploy holds while it runs (steps.js deploy), where the adapter takes leases: `deploy:<deployment id>`,
// renewed at each step and given up at the end, so two Deploys of one deployment never run at once.
import { deployError } from "./failures.js";

const LEASE_SECONDS = 600;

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
    const since = held.since ? new Date(held.since).toISOString().slice(11, 16) : "a moment ago";
    throw deployError("production_deploy_lease_held", `Another ${held.holder ?? "Vibe64"} is deploying this since ${since} UTC; try again when it finishes.`, 409, held);
  }
}

export { LEASE_SECONDS, takeDeployLease };
