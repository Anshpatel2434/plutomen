import { test } from "node:test";
import assert from "node:assert/strict";
import { addConflicts } from "../src/data/answerChecks";

const t = (rows: Record<string, unknown>[]) => ({ title: "Outcome", columns: Object.keys(rows[0]), rows });
const CONFLICT = {
  report_id: "POID-1",
  outcome_conflict: true,
  outcome_summary: "Test Results: Not Ok | Technical Clearance: Yes | Declaration: Present lot is not cleared for dispatch.",
};

test("a conflicting report gets every conclusion when the answer leaves one out", () => {
  const out = addConflicts("No. Test Results are Not Ok and the Declaration says the lot is not cleared.", [t([CONFLICT])]);
  assert.match(out, /conclusions disagree \(POID-1\): Test Results: Not Ok \| Technical Clearance: Yes/);
});

test("nothing is added when the answer already gives all three, or there is no conflict", () => {
  const full = "Test Results: Not Ok, but Technical Clearance says Yes, and the Declaration says not cleared.";
  assert.equal(addConflicts(full, [t([CONFLICT])]), full);
  const calm = "Cleared.";
  assert.equal(addConflicts(calm, [t([{ ...CONFLICT, outcome_conflict: false }])]), calm);
});

test("a long list of conflicting reports is not padded", () => {
  const rows = [1, 2, 3, 4].map((i) => ({ ...CONFLICT, report_id: `POID-${i}` }));
  assert.equal(addConflicts("Four reports.", [t(rows)]), "Four reports.");
});
