import { test } from "node:test";
import assert from "node:assert/strict";
import { addConflicts, addTotal } from "../src/data/answerChecks";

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

test("a per-lot list gets its total when the question asks for one and no total survived", () => {
  const lots = {
    title: "Each lot under the PO",
    sql: "SELECT report_id, amount FROM lot_quantities WHERE po_number = '4500160123' AND unit = 'mtr'",
    columns: ["report_id", "job_id", "amount"],
    rows: [{ report_id: "POID-1", job_id: "PH1", amount: 5000 }, { report_id: "POID-2", job_id: "PH2", amount: "3000" }],
  };
  const a = "Job PH1 offered 5000 mtr and Job PH2 offered 3000 mtr.";
  assert.match(addTotal("How many metres were offered under PO 4500160123?", a, [lots]), /Total: 8000 mtr across 2 lots/);
  // already there, or not asked, or a SUM table exists: unchanged
  assert.equal(addTotal("How many metres?", `${a} In all 8,000 mtr.`, [lots]), `${a} In all 8,000 mtr.`);
  assert.equal(addTotal("Which lots fall under PO 4500160123?", a, [lots]), a);
  const sum = { title: "Total", columns: ["total"], rows: [{ total: 8000 }] };
  assert.equal(addTotal("How many metres?", a, [sum, lots]), a);
  // mixed units are never added
  const mixed = { ...lots, sql: "SELECT * FROM lot_quantities", columns: ["amount", "unit"], rows: [{ amount: 5, unit: "drum" }, { amount: 5000, unit: "mtr" }] };
  assert.equal(addTotal("How much in total?", a, [mixed]), a);
});
