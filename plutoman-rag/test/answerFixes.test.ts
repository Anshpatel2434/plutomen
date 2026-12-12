import { test } from "node:test";
import assert from "node:assert/strict";
import { applyFixes, enabledFixes, fieldsFix, namesVendor, statesDate, unrecordedFix, vendorsFix } from "../src/data/answerFixes";

const table = (columns: string[], rows: Record<string, unknown>[]) => ({ title: "t", columns, rows });

test("enabledFixes: off, all, list, shadow", () => {
  assert.equal(enabledFixes("").size, 0);
  assert.equal(enabledFixes("shadow").size, 0);
  assert.equal(enabledFixes("all").size, 3);
  assert.deepEqual([...enabledFixes("vendors, bogus")], ["vendors"]);
});

test("namesVendor: first word or initials", () => {
  assert.ok(namesVendor("Both lots are VendorA's.", "VendorA Cables Ltd."));
  assert.ok(namesVendor("The K&M lot passed.", "Kumar & Mehta Ltd. (Electrical Works)"));
  assert.ok(!namesVendor("Report POID-1 and POID-2.", "VendorA Cables Ltd."));
});

test("vendorsFix: adds only the vendors left out", () => {
  const t = table(["report_id", "job_id", "vendor"], [
    { report_id: "POID-1", job_id: "PH1", vendor: "VendorA Cables Ltd." },
    { report_id: "POID-2", job_id: "PH2", vendor: "VendorB India Ltd." },
  ]);
  assert.equal(vendorsFix("PH1 is VendorB's... no", [t]), "Vendor in the records: VendorA Cables Ltd. (Job PH1).");
  assert.equal(vendorsFix("VendorA and VendorB", [t]), null);
});

test("statesDate: common forms, with and without time", () => {
  assert.ok(statesDate("dated 18-Jun-2026", "2026-06-18"));
  assert.ok(statesDate("on June 18, 2026", "2026-06-18"));
  assert.ok(statesDate("2026-06-18", "2026-06-18"));
  assert.ok(!statesDate("in June 2026", "2026-06-18"));
  assert.ok(statesDate("Aug 12, 2026 at 1:05 PM", "2026-08-12 13:05"));
  assert.ok(!statesDate("Aug 12, 2026", "2026-08-12 13:05"));
});

test("fieldsFix: small results only, dropped fields only", () => {
  const t = table(["job_id", "vendor", "po_number", "po_date"], [{ job_id: "PH9", vendor: "VendorC Ltd.", po_number: "1000000009", po_date: "2026-06-18" }]);
  assert.equal(fieldsFix("The PO is 1000000009.", [t]), "Also recorded: Job PH9 (VendorC Ltd.): PO date 2026-06-18.");
  assert.equal(fieldsFix("PO 1000000009 dated 18 Jun 2026.", [t]), null);
  const big = table(["po_number"], [1, 2, 3, 4].map((i) => ({ po_number: String(i) })));
  assert.equal(fieldsFix("nothing", [big]), null);
});

test("unrecordedFix: only for figures reports never carry, only once", () => {
  assert.match(unrecordedFix("How far behind schedule is VendorA?", "VendorA averages 30 days.") ?? "", /do not record a delivery schedule/);
  assert.equal(unrecordedFix("How far behind schedule is VendorA?", "The reports do not record a schedule."), null);
  assert.equal(unrecordedFix("How many drums were offered?", "16 drums."), null);
});

test("applyFixes: off changes nothing", () => {
  const t = table(["job_id", "vendor"], [{ job_id: "PH1", vendor: "VendorA Ltd." }, { job_id: "PH2", vendor: "VendorB Ltd." }]);
  assert.equal(applyFixes("q", "PH1 and PH2", [t], enabledFixes("")), "PH1 and PH2");
  assert.match(applyFixes("q", "PH1 and PH2", [t], enabledFixes("all")), /Vendors in the records/);
});
