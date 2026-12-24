import assert from "node:assert/strict";
import test from "node:test";

import { buildOverviewAssistantRequest } from "../../packages/vibe64-database-tools/src/shared/databaseOverviewPrompt.js";

const SCHEMA_TABLES = [
  { qualifiedName: "shop.orders", reference: "orders" },
  { qualifiedName: "shop.users", reference: "users" },
  { qualifiedName: "public.audit_log" }
];

test("a whole regeneration names the abstraction level and asks for every table to be reviewed", () => {
  const request = buildOverviewAssistantRequest({ abstraction: "high", scope: "all", schemaTables: SCHEMA_TABLES, tables: [] });
  assert.equal(request.abstraction, "high");
  assert.equal(request.displayMessage, "Regenerate the data overview: Very abstract.");
  assert.match(request.message, /Selected abstraction: Very abstract \(high\)\./u);
  assert.match(request.message, /Aim for 3–5 broad business domains/u);
  assert.match(request.message, /Regenerate the whole grouping at the selected abstraction level/u);
  assert.match(request.message, /record every one in reviewedTables/u);
  assert.match(request.message, /abstraction set to "high"/u);
  assert.match(request.message, /vibe64-helper database overview --json/u);
  assert.doesNotMatch(request.message, /coverage\.unreviewed/u);
  assert.doesNotMatch(request.message, /ungrouped tables/u);
});

test("a review of new tables asks only for the unreviewed ones and keeps the person's choices", () => {
  const request = buildOverviewAssistantRequest({ abstraction: "none", scope: "new", schemaTables: SCHEMA_TABLES, tables: ["shop.orders"] });
  assert.equal(request.abstraction, "none");
  assert.equal(request.displayMessage, "Process new tables only: Not abstract.");
  assert.match(request.message, /Process only coverage\.unreviewed tables\. Preserve existing actors, names, descriptions, memberships and manual choices\./u);
  assert.match(request.message, /Selected abstraction: Not abstract \(none\)\./u);
  assert.doesNotMatch(request.message, /Regenerate the whole grouping/u);
  assert.doesNotMatch(request.message, /Review only these currently ungrouped tables/u);
});

test("a review of ungrouped tables lists each by its reference, falling back to its qualified name", () => {
  const request = buildOverviewAssistantRequest({
    abstraction: "balanced",
    scope: "ungrouped",
    schemaTables: SCHEMA_TABLES,
    tables: ["shop.orders", "public.audit_log", "shop.unknown"]
  });
  assert.equal(request.displayMessage, "Review 3 ungrouped tables: Balanced.");
  assert.match(request.message, /Review only these currently ungrouped tables: \["orders","public\.audit_log","shop\.unknown"\]\./u);
  assert.match(request.message, /Preserve reviewedTables and record this review\./u);
  assert.doesNotMatch(request.message, /coverage\.unreviewed/u);
  assert.doesNotMatch(request.message, /Regenerate the whole grouping/u);
});

test("an abstraction nobody knows falls back to balanced, and the request says so", () => {
  for (const abstraction of ["", "extreme", undefined]) {
    const request = buildOverviewAssistantRequest({ abstraction, scope: "all", schemaTables: [], tables: [] });
    assert.equal(request.abstraction, "balanced", String(abstraction));
    assert.equal(request.displayMessage, "Regenerate the data overview: Balanced.");
    assert.match(request.message, /abstraction set to "balanced"/u);
  }
});
