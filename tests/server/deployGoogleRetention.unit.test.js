import assert from "node:assert/strict";
import test from "node:test";

import { ENV, googleWorld } from "./deployGoogleHelpers.js";
import { refuseNetwork } from "./deployNoNetwork.js";

// What a deployment keeps at Google Cloud as Deploys go by, against the stand-in: a service given a secret setting by
// value keeps it in a secret of its own (`<service>-<KEY>`), and every Deploy that gives it one adds a version, each
// enabled version billed. Once live, the versions it runs, the one before and the latest stay; the older are
// destroyed. Its own file: each size is a run of real Deploys through the engine.

const network = refuseNetwork();

test("Google: once live, a service's own secret keeps the version it runs, the one before and the latest, at 3 Deploys and at 5", async () => {
  const enabled = {};
  for (const count of [3, 5]) {
    const { standIn, adapter, run, record } = googleWorld();
    let current = record;
    for (let index = 1; index <= count; index += 1) {
      const done = await run({ record: current, commit: `c${index}`, env: { ...ENV, MAIL_PASSWORD: `mail-${index}` } });
      assert.equal(done.outcome, "live", done.message);
      current = done.record;
    }
    const states = () => standIn.platform.secretVersions("shop-web-MAIL_PASSWORD").map((version) => [Number(version.version), version.state]);
    const added = states().length;
    assert.ok(added >= count, `each Deploy added a version: ${JSON.stringify(states())}`);

    await adapter.secretsOf({ deploymentId: current.deploymentId, app: current.app }).deployed([]);

    const kept = states().filter(([, state]) => state === "ENABLED").map(([version]) => version);
    assert.deepEqual(kept, [added - 1, added], "the version web runs, its latest, and the one before");
    assert.ok(states().filter(([, state]) => state !== "ENABLED").every(([version]) => version < added - 1));
    assert.equal(standIn.environmentOf("shop-web").MAIL_PASSWORD, `mail-${count}`, "web still reads what it runs");
    enabled[count] = kept.length;
  }
  assert.equal(enabled[3], enabled[5], "what stays does not grow with the Deploys");
});

test("Google: nothing here reached for the network", () => {
  assert.deepEqual(network.attempts, []);
});
