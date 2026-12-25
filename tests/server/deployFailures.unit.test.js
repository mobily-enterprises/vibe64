import assert from "node:assert/strict";
import test from "node:test";

import { backoffPauses, deployError, firstRead, retryable } from "../../packages/vibe64-deploy/src/failures.js";
import { LEASE_SECONDS, takeDeployLease } from "../../packages/vibe64-deploy/src/lease.js";
import { migrationDue, migrationsOf, noteHandOver, noteTask } from "../../packages/vibe64-deploy/src/migrations.js";

// The parts of a Deploy that decide how long it waits and what it says: the schedule of its retries, the reads it makes
// before it changes anything, the lease it holds, and its migrations' bookkeeping. The pauses a Deploy's own tests pass
// are no-ops, so the schedule is asserted here, by counting them.

const FIRST = "a".repeat(64);
const NEXT = "b".repeat(64);

test("a read tried again waits one pause, then two, four, and at most six, however many reads failed", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 20].map(backoffPauses), [1, 2, 4, 6, 6, 6, 6, 6, 6]);
});

test("a first read answered late is tried again with those pauses, saying each retry, and answers once it does", async () => {
  const pauses = [];
  const told = [];
  let reads = 0;
  const adapter = { title: "mobilynet" };
  const answer = await firstRead(adapter, async () => {
    reads += 1;
    if (reads < 5) throw Object.assign(new Error(`not yet ${reads}`), { retryable: true });
    return "the offer";
  }, { tell: (event) => told.push(event), pause: () => pauses.push(reads) });
  assert.equal(answer, "the offer");
  assert.equal(reads, 5);
  assert.deepEqual(pauses.length, 1 + 2 + 4 + 6, "1, 2, 4 and 6 pauses after the four failed reads");
  assert.deepEqual(told.map((event) => [event.kind, event.words, event.attempt, event.message]), [1, 2, 3, 4].map((attempt) => [
    "retry", "Reading mobilynet again", attempt, `not yet ${attempt}`
  ]));
});

test("a first read that never answers stops the Deploy after five reads, saying nothing changed, and one that is refused stops it at once", async () => {
  let reads = 0;
  const pauses = [];
  const adapter = { title: "Google Cloud" };
  const context = { tell() {}, pause: () => pauses.push(1) };
  await assert.rejects(firstRead(adapter, async () => {
    reads += 1;
    throw Object.assign(new Error("busy"), { retryable: true });
  }, context), (error) => {
    assert.deepEqual([error.code, error.status], ["production_deploy_unanswered", 503]);
    assert.equal(error.message, "Google Cloud didn't answer, so the Deploy stopped before changing anything. Deploy again.");
    return true;
  });
  assert.equal(reads, 5);
  assert.equal(pauses.length, 1 + 2 + 4 + 6, "no pause after the last read");

  reads = 0;
  await assert.rejects(firstRead(adapter, async () => {
    reads += 1;
    throw Object.assign(new Error("quota"), { retryable: false, code: "quota" });
  }, context), { code: "quota" });
  assert.equal(reads, 1);
  assert.deepEqual([retryable(new Error("x")), retryable({ retryable: true }), retryable(null)], [false, true, false]);
  assert.deepEqual(deployError("code_1", "Words."), Object.assign(new Error("Words."), { code: "code_1", status: 409, details: {} }));
});

test("a Deploy's lease is taken by the deployment, and a held one is refused naming who holds it since when; any other failure is the adapter's own", async () => {
  const taken = [];
  const lease = { take: async (name, holder, seconds) => { taken.push([name, holder, seconds]); return { name }; } };
  const record = { deploymentId: "dep_abcdefgh" };
  assert.equal(await takeDeployLease({}, record, "Vibe64 on laptop"), null, "an adapter with no leases takes none");
  assert.deepEqual(await takeDeployLease({ lease }, record, "Vibe64 on laptop"), { name: "deploy:dep_abcdefgh" });
  assert.deepEqual(taken, [["deploy:dep_abcdefgh", "Vibe64 on laptop", LEASE_SECONDS]]);

  const held = (details) => ({ lease: { take: async () => { throw Object.assign(new Error("held"), { code: "lease_held", details }); } } });
  await assert.rejects(takeDeployLease(held({ holder: "Vibe64 on desk", since: "2026-11-20T09:41:00.000Z" }), record, "x"), (error) => {
    assert.deepEqual([error.code, error.status], ["production_deploy_lease_held", 409]);
    assert.equal(error.message, "Another Vibe64 on desk is deploying this since 2026-11-20 09:41 UTC; try again when it finishes.", "an earlier day's lease names its date");
    assert.equal(error.details.holder, "Vibe64 on desk");
    return true;
  });
  await assert.rejects(takeDeployLease(held(undefined), record, "x"), {
    message: "Another Vibe64 is deploying this a moment ago; try again when it finishes."
  });
  // A time that is no time never throws a RangeError over the refusal; today's lease needs no date.
  await assert.rejects(takeDeployLease(held({ holder: "Vibe64 on desk", since: "not a time" }), record, "x"), {
    code: "production_deploy_lease_held", status: 409,
    message: "Another Vibe64 on desk is deploying this a moment ago; try again when it finishes."
  });
  const justNow = new Date().toISOString();
  await assert.rejects(takeDeployLease(held({ since: justNow }), record, "x"), {
    message: `Another Vibe64 is deploying this since ${justNow.slice(11, 16)} UTC; try again when it finishes.`
  });
  const broken = { lease: { take: async () => { throw Object.assign(new Error("no answer"), { code: "unreachable" }); } } };
  await assert.rejects(takeDeployLease(broken, record, "x"), { code: "unreachable", message: "no answer" });
});

test("migrations belong to the services whose declaration runs the migrate task, fingerprinted by the archive, and none where the adapter runs no task", () => {
  const needs = { services: [{ id: "web" }, { id: "workers" }] };
  const release = { archive: Buffer.from("code"), declarations: { web: { task: "migrate" }, workers: { task: "serve" } } };
  const adapter = { taskOf: (declaration) => declaration.task };
  const migrations = migrationsOf(adapter, needs, release);
  assert.deepEqual(migrations.services, ["web"]);
  assert.match(migrations.fingerprint, /^sha256:[0-9a-f]{64}$/u);
  assert.notEqual(migrationsOf(adapter, needs, { ...release, archive: Buffer.from("other") }).fingerprint, migrations.fingerprint);
  assert.equal(migrationsOf({}, needs, release), null, "an adapter with no task runs them as each instance starts");
  assert.equal(migrationsOf(adapter, needs, { ...release, declarations: { web: { task: "serve" }, workers: { task: "serve" } } }), null);
});

test("the first hand-over of a Deploy carries the migrations unless the database already ran this code's, and says which", () => {
  const migrations = { services: ["web"], fingerprint: FIRST };
  const record = (more = {}) => ({ run: { services: { web: {}, workers: {} } }, ...more });
  assert.equal(migrationDue(null, record(), "web"), false);
  assert.equal(migrationDue(migrations, record(), "web"), true);
  assert.equal(migrationDue(migrations, record(), "workers"), false, "only the services that migrate");
  assert.equal(migrationDue(migrations, { ...record(), migrated: [{ fingerprint: FIRST }] }, "web"), false, "this code's migrations ran");
  assert.equal(migrationDue(migrations, { ...record(), migrated: [{ fingerprint: NEXT }] }, "web"), true);
  const asked = record();
  asked.run.migration = { service: "web", state: "ran" };
  assert.equal(migrationDue(migrations, asked, "web"), false, "this Deploy's first hand-over already carried them");

  const handed = record();
  assert.equal(noteHandOver(handed, migrations, { service: "web", task: "migrate" }),
    "Its refresh runs the migrations once, on a temporary machine of the new release, before any instance starts.");
  assert.deepEqual(handed.run.migration, { service: "web", state: "asked" });
  assert.equal(handed.run.services.web.migrating, FIRST);
  assert.equal(noteHandOver(handed, migrations, { service: "workers" }), null, "only the first hand-over");
  assert.equal(noteHandOver(record(), null, { service: "web", task: "migrate" }), null);

  const skipped = record({ migrated: [{ fingerprint: FIRST, release: "r1" }] });
  assert.equal(noteHandOver(skipped, migrations, { service: "web" }), "Migrations skipped: the database already ran this code's migrations.");
  assert.deepEqual(skipped.run.migration, { service: "web", state: "skipped" });
  const later = record({ migrated: [{ fingerprint: NEXT, release: "r2" }] });
  assert.match(noteHandOver(later, migrations, { service: "web" }), /^Migrations skipped: the database already ran this code's migrations, and those of a later release \(r2\), so this code runs on the later schema/u);
});

test("a refresh that ran the migrations is noted in the record once it succeeded, and said in words when it failed, naming the instance", () => {
  const record = { run: { release: "r3", migration: { service: "web", state: "asked" } }, migrated: [{ fingerprint: NEXT, release: "r2", at: "t" }] };
  const state = { migrating: FIRST };
  assert.deepEqual(noteTask(record, {}, { task: { state: "succeeded" } }), { task: null }, "a service that migrated nothing");
  assert.deepEqual(noteTask(record, state, { task: null }), { task: null });

  const ran = noteTask(record, state, { finishedAt: "2026-11-20T10:00:00.000Z", task: { name: "migrate", state: "succeeded", instanceId: "i-1" } });
  assert.equal(ran.message, "The migrations ran once. Their output is in the logs of i-1.");
  assert.deepEqual(record.migrated, [{ fingerprint: FIRST, release: "r3", at: "2026-11-20T10:00:00.000Z" }, { fingerprint: NEXT, release: "r2", at: "t" }]);
  assert.equal(record.run.migration.state, "ran");

  const failed = { run: { release: "r4", migration: { service: "web", state: "asked" } } };
  const outcome = noteTask(failed, state, { task: { state: "failed", outcome: "timeout", instanceId: "i-2" } });
  assert.equal(outcome.message, "The migrations failed: they ran past their time limit. Their output is in the logs of i-2.");
  assert.equal(failed.run.migration.state, "failed");
  assert.equal(failed.migrated, undefined, "a failed run is never kept as run");
  const unknown = noteTask({ run: { migration: {} } }, state, { task: { state: "failed" } });
  assert.equal(unknown.message, "The migrations failed.");
  const unrun = { run: { migration: { state: "asked" } } };
  assert.equal(noteTask(unrun, state, { task: { state: "asked" } }).message, "The migrations did not run: the refresh ended before them.");
  assert.equal(unrun.run.migration.state, "asked");
});
