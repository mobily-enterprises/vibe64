import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { needsOfStack } from "../../packages/vibe64-deploy/src/needsOfStack.js";
import { createRecordStore, newRecord } from "../../packages/vibe64-deploy/src/record.js";
import { SIGNED_RELEASE_RECORD_FORMAT, signedRelease } from "../../packages/vibe64-deploy/src/signedRelease.js";

// What a person reads when the Deploy engine refuses: a Deployment section that can't be used, a damaged record file, and
// a release whose app can't be read. Each says what is wrong and what to do, never a parser's or a socket's words.

const RULES = { preferredAlternative: () => ({ bindings: {} }), resourceKindIsDatabase: () => false };

test("a Deployment section the Stack's grammar refused reads as two sentences, whether or not the diagnostic ends its own", () => {
  const read = (diagnostics) => needsOfStack({ status: "blocked", diagnostics }, RULES).problem;
  const noMessage = read([{ code: "VIBE64_DEPLOYMENT_INVALID" }]);
  assert.equal(noMessage.code, "production_deployment_invalid");
  assert.equal(noMessage.message, "genesis/stack.md's Deployment section can't be used: it isn't valid. "
    + "Fix it in genesis/stack.md (the coding agent can do this), Save, then deploy to production.");
  assert.match(read([{ message: "Service `web` has no task" }]).message, /: Service `web` has no task\. Fix it in genesis\/stack\.md/u);
  assert.match(read([{ message: "Service `web` has no task!" }]).message, /no task! Fix it in genesis\/stack\.md/u);
});

test("a damaged record file is refused as the environment's record, not as the parser's error, and a stale write over it is refused too", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "vibe64-deploy-damaged-record-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createRecordStore({ root });
  const where = { project: "shop", environment: "production" };
  mkdirSync(path.dirname(store.fileOf(where.project, where.environment)), { recursive: true });
  writeFileSync(store.fileOf(where.project, where.environment), '{"format": "vibe64.');

  const refused = (error) => {
    assert.equal(error.code, "production_deploy_record_invalid");
    assert.equal(error.message, "The production record can't be read: its file is damaged. It can be made again from the labels on what the provider holds.");
    assert.deepEqual(error.details, { environment: "production" });
    return true;
  };
  await assert.rejects(store.read(where), refused);
  await assert.rejects(store.write({ ...where, record: newRecord({ app: "shop", environment: "production", provider: { id: "mobilynet", project: "prj_1" } }), expectedRevision: 0 }), refused);
});

test("a release whose app can't be read says so once it starts failing, and keeps the reason when its reads run out", async () => {
  const entry = {
    name: "Control plane release", commit: "a".repeat(40), target: { vps: "vps_1", app: "shop" }, key: "k".repeat(43), settings: [],
    state: "following", releaseDir: null, manifest: null, output: null, signature: null, request: null, version: "v1", message: "",
    startedAt: new Date().toISOString(), changedAt: new Date().toISOString()
  };
  const record = { format: SIGNED_RELEASE_RECORD_FORMAT, releases: [entry] };
  const events = [];
  const kept = [];
  let reads = 0;
  const adapter = {
    title: "mobilynet",
    readVpsApp: async () => {
      reads += 1;
      throw new Error("mobilynet did not answer: fetch failed.");
    }
  };
  const outcome = await signedRelease({ adapter, record, maxReads: 3, report: (event) => events.push(event), save: (saved) => kept.push(structuredClone(saved)) });
  assert.equal(reads, 3);
  assert.equal(outcome.outcome, "following");
  assert.equal(outcome.message, "mobilynet could not read shop: mobilynet did not answer: fetch failed. It is read again when the release is next read.");
  assert.equal(kept.at(-1).releases.at(-1).message, outcome.message, "kept for the page to show");
  assert.deepEqual(events.filter((event) => event.kind === "wait").map((event) => [event.for, event.words]),
    [["provider", "mobilynet could not read shop: mobilynet did not answer: fetch failed. Trying again."]], "said once, not on every read");
  assert.equal(events.at(-1).words, outcome.message, "the end carries it");

  // A read that answers again clears it: nothing stale is kept for a release that went on.
  let answered = 0;
  const recovering = {
    title: "mobilynet",
    readVpsApp: async () => {
      answered += 1;
      if (answered === 1) throw new Error("fetch failed");
      return { name: "shop", version: "v1", wantedVersion: null, state: "starting", lastFailure: null };
    }
  };
  const later = await signedRelease({ adapter: recovering, record: { format: SIGNED_RELEASE_RECORD_FORMAT, releases: [{ ...entry }] }, maxReads: 3 });
  assert.deepEqual([later.outcome, later.message], ["following", ""]);
});
