import assert from "node:assert/strict";
import test from "node:test";

import { ENV, awsWorld } from "./deployAwsHelpers.js";
import { refuseNetwork } from "./deployNoNetwork.js";

// What a deployment keeps at AWS as Deploys go by, against AWS's stand-in: every Deploy adds a release to the releases
// bucket, an image to ECR, a task definition revision or launch template version to each service it rolls and a spec
// beside it. The bucket expires releases after 90 days, and a live Deploy keeps each service's revision or version and
// the one before, and in each image repository their images and its newest 10, so what stays does not grow with the
// Deploys.
// Its own file: each size is a run of real Deploys through the engine.

const network = refuseNetwork();
const shortOf = (record) => record.deploymentId.slice(-8);

/** `count` Deploys of the two-service app, each a new commit and a new mail password, all live: the last record. */
async function deploys({ run, record }, count) {
  let current = record;
  for (let index = 1; index <= count; index += 1) {
    const done = await run({ record: current, commit: `c${index}`, env: { ...ENV, MAIL_PASSWORD: `mail-${index}` } });
    assert.equal(done.outcome, "live", done.message);
    current = done.record;
  }
  return current;
}

// Nothing expired the releases (up to 48 MiB each) or the images (a few hundred MB each) a Deploy left at AWS.
test("the releases bucket expires uploads under releases/ after 90 days, and no image repository keeps a rule that counts by push time alone", async () => {
  const world = awsWorld();
  const { standIn, record } = world;
  await deploys(world, 1);
  const short = shortOf(record);
  const bucket = standIn.view().buckets.find((one) => one.name === `v64-${short}-releases`);
  const rules = [...String(bucket.lifecycle ?? "").matchAll(/<Rule>(.*?)<\/Rule>/gu)].map(([, rule]) => rule);
  assert.equal(rules.length, 1, String(bucket.lifecycle));
  assert.match(rules[0], /<Filter><Prefix>releases\/<\/Prefix><\/Filter><Status>Enabled<\/Status><Expiration><Days>90<\/Days><\/Expiration>/u,
    "releases alone: the specs machines read as they start are never expired by age");
  const repositories = standIn.view().repositories.filter((one) => one.name.startsWith(`v64-${short}-images/`));
  assert.deepEqual(repositories.map((one) => one.name).sort(), [`v64-${short}-images/shop-web`, `v64-${short}-images/shop-workers`]);
  for (const repository of repositories) assert.equal(repository.lifecyclePolicy, undefined, repository.name);
});

// Every roll registered a task definition revision or a launch template version (a template stops at 10,000) and kept
// a spec, and nothing removed one.
test("a live Deploy keeps each service's revision or template version and the one before, with their specs, removing the older, at 3 Deploys and at 5", async () => {
  const kept = {};
  for (const count of [3, 5]) {
    const world = awsWorld();
    const { standIn, client, adapter, record } = world;
    const last = await deploys(world, count);
    const short = shortOf(record);
    const revisions = () => standIn.view().taskDefinitions.filter((one) => one.family === `v64-${short}-service-web` && one.status === "ACTIVE")
      .map((one) => one.revision);
    const versions = () => standIn.view().templates.find((one) => one.name === `v64-${short}-service-workers`).versions
      .flatMap((data, index) => (data ? [index + 1] : []));
    const specs = () => standIn.view().buckets.find((one) => one.name === `v64-${short}-releases`).keys.filter((key) => key.startsWith("specs/")).length;
    const allRevisions = standIn.view().taskDefinitions.filter((one) => one.family === `v64-${short}-service-web`).length;
    const allVersions = standIn.view().templates.find((one) => one.name === `v64-${short}-service-workers`).versions.length;

    await adapter.secretsOf({ deploymentId: last.deploymentId, app: last.app }).deployed([]);

    const web = standIn.view().services.find((one) => one.name === "shop-web" && one.status === "ACTIVE");
    const running = Number(web.deployments.find((one) => one.status === "PRIMARY").taskDefinition.split(":").pop());
    assert.deepEqual(revisions(), [running - 1, running], "web's revision and the one before (ECS's rollback)");
    assert.equal(running, allRevisions);
    const group = standIn.view().scalingGroups.find((one) => one.name === `v64-${short}-service-workers`);
    assert.deepEqual(versions(), [1, Number(group.template.version) - 1, Number(group.template.version)],
      "workers' version, the one before, and the default version EC2 never deletes");
    assert.equal(Number(group.template.version), allVersions);
    // Each kept revision and version still names a spec that is there: the machines read theirs as they start.
    const bucket = `v64-${short}-releases`;
    for (const key of standIn.view().buckets.find((one) => one.name === bucket).keys.filter((one) => one.startsWith("specs/"))) {
      assert.ok(JSON.parse((await client.s3("GET", bucket, key)).text).service, key);
    }
    kept[count] = { revisions: revisions().length, versions: versions().length, specs: specs() };
    if (count === 5) {
      // The next Deploy rolls from what was kept.
      const next = await world.run({ record: last, commit: "c6", env: { ...ENV, MAIL_PASSWORD: "mail-6" } });
      assert.equal(next.outcome, "live", next.message);
    }
  }
  assert.deepEqual(kept[3], kept[5], "what stays does not grow with the Deploys");
});

// ECR's own rule kept each repository's newest 10 images by push time, whatever ran them: Deploys that built an image and
// never went live (ECS's circuit breaker put the revision before back) pushed the running one out, and ECS could no
// longer start a task of the service.
test("images of Deploys that never went live never push out the image a service runs, and a live Deploy keeps the newest 10", async () => {
  const world = awsWorld();
  const { standIn, client } = world;
  let current = await deploys(world, 1);
  const short = shortOf(current);
  const webRunning = async () => {
    const web = standIn.view().services.find((one) => one.name === "shop-web" && one.status === "ACTIVE");
    const { taskDefinition } = await client.json("ecs", "DescribeTaskDefinition", { taskDefinition: web.deployments.find((one) => one.status === "PRIMARY").taskDefinition });
    return taskDefinition.containerDefinitions[0].image;
  };
  const running = await webRunning();
  const webImages = () => standIn.view().repositories.find((one) => one.name === `v64-${short}-images/shop-web`).images;
  // What ECR does on its own, at any time: each repository's lifecycle rule applied, by push order.
  const expire = () => {
    for (const repository of standIn.view().repositories.filter((one) => one.lifecyclePolicy)) {
      for (const { selection, action } of JSON.parse(repository.lifecyclePolicy).rules) {
        if (action.type !== "expire" || selection.countType !== "imageCountMoreThan") continue;
        const imageIds = repository.images.slice(0, Math.max(0, repository.images.length - selection.countNumber)).map((imageTag) => ({ imageTag }));
        if (imageIds.length > 0) standIn.handlers.ecr.BatchDeleteImage({ repositoryName: repository.name, imageIds });
      }
    }
  };
  standIn.faults.tasksFail = true;
  for (let index = 2; index <= 12; index += 1) {
    const failed = await world.run({ record: current, commit: `c${index}`, env: { ...ENV, MAIL_PASSWORD: `mail-${index}` } });
    assert.equal(failed.outcome, "failed", `c${index}`);
    current = failed.record;
  }
  expire();
  assert.equal(await webRunning(), running, "web still runs the first release");
  assert.ok(webImages().includes(running.split(":").pop()), "the image web runs is still in ECR");
  assert.equal(webImages().length, 12, "nothing is removed before a Deploy is live");

  standIn.faults.tasksFail = false;
  const live = await world.run({ record: current, commit: "c13", env: { ...ENV, MAIL_PASSWORD: "mail-13" } });
  assert.equal(live.outcome, "live", live.message);
  await world.adapter.secretsOf({ deploymentId: live.record.deploymentId, app: live.record.app }).deployed([]);
  expire();
  const kept = webImages();
  assert.equal(kept.length, 10, kept.join(" "));
  assert.ok(kept.includes((await webRunning()).split(":").pop()), "the image web runs now is kept");
});

test("nothing here reached for the network", () => {
  assert.deepEqual(network.attempts, []);
});
