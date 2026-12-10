import { test, after } from "node:test";
import assert from "node:assert/strict";
import { addGroupBy, cleanSql, countOverRows, missingFilterHint, repairHint, tablesIn, TABLE_COLUMNS } from "../src/data/sqlRepair";
import { guardSql } from "../src/data/sqlGuard";
import { SCHEMA } from "../src/data/dataEngine";
import { closePool } from "../src/db";
import { cacheClient } from "../src/cache";

after(async () => {
  cacheClient.disconnect();
  await closePool();
});

test("cleanSql strips a sentence, a title line and whole-line comments, then the guard accepts it", () => {
  const raw = "Here is the query:\n-- count lots\nSELECT vendor, COUNT(*) AS lots FROM report_summary GROUP BY vendor";
  const out = cleanSql(raw);
  assert.equal(out, "SELECT vendor, COUNT(*) AS lots FROM report_summary GROUP BY vendor");
  assert.equal(guardSql(out).ok, true);
  assert.equal(cleanSql("TITLE: Lots\nsql\nSELECT 1"), "SELECT 1");
  assert.equal(cleanSql("Query: WITH a AS (SELECT 1) SELECT * FROM a"), "WITH a AS (SELECT 1) SELECT * FROM a");
});

test("cleanSql never loosens the guard", () => {
  assert.equal(guardSql(cleanSql("DELETE FROM inspection_reports")).ok, false);
  assert.equal(guardSql(cleanSql("SELECT 1 -- trailing comment")).ok, false);
  assert.equal(guardSql(cleanSql("SELECT 1; DROP TABLE x")).ok, false);
});

test("a missing column names where it lives and what the table used has", () => {
  const sql = "SELECT report_id, po_number FROM inspection_items WHERE item = 'IR Test'";
  const hint = repairHint('column "po_number" does not exist', sql)!;
  assert.match(hint, /po_number is a column of report_summary, lot_quantities only/);
  assert.match(hint, /inspection_items has: .*\bitem\b/);
  assert.match(repairHint('column r.colour does not exist', "SELECT r.colour FROM report_summary r")!, /No table has a column named colour/);
});

test("known Postgres error classes get one hint; unknown ones get none", () => {
  assert.match(repairHint("function sum(boolean) does not exist", "")!, /COUNT\(\*\) FILTER/);
  assert.match(repairHint('column "vendor" must appear in the GROUP BY clause or be used in an aggregate function', "")!, /GROUP BY/);
  assert.match(repairHint("function pg_catalog.extract(unknown, integer) does not exist", "")!, /whole number of days/);
  assert.equal(repairHint("syntax error at or near \"FORM\"", ""), null);
});

test("tablesIn ignores CTE names", () => {
  assert.deepEqual(tablesIn("WITH x AS (SELECT * FROM lot_quantities) SELECT * FROM x JOIN report_summary r ON true"), [
    "lot_quantities",
    "report_summary",
  ]);
});

test("every column in TABLE_COLUMNS is one the model is shown in SCHEMA", () => {
  for (const [table, cols] of Object.entries(TABLE_COLUMNS)) {
    assert.ok(SCHEMA.includes(table), table);
    for (const c of cols) assert.ok(new RegExp(`\\b${c}\\b`).test(SCHEMA), `${table}.${c}`);
  }
});

test("a missing GROUP BY column is added mechanically", () => {
  const err = 'column "lot_quantities.unit" must appear in the GROUP BY clause or be used in an aggregate function';
  assert.equal(
    addGroupBy(err, "SELECT unit, SUM(amount) AS total FROM lot_quantities WHERE item ILIKE '%offered%' AND unit = 'mtr'"),
    "SELECT unit, SUM(amount) AS total FROM lot_quantities WHERE item ILIKE '%offered%' AND unit = 'mtr' GROUP BY lot_quantities.unit"
  );
  // before ORDER BY, and a subquery's own clauses are left alone
  assert.equal(
    addGroupBy(err, "SELECT unit, SUM(amount) AS t FROM lot_quantities WHERE report_id IN (SELECT report_id FROM report_summary ORDER BY 1 LIMIT 5) ORDER BY t DESC"),
    "SELECT unit, SUM(amount) AS t FROM lot_quantities WHERE report_id IN (SELECT report_id FROM report_summary ORDER BY 1 LIMIT 5) GROUP BY lot_quantities.unit ORDER BY t DESC"
  );
  // an existing GROUP BY is extended
  assert.equal(
    addGroupBy('column "vendor" must appear in the GROUP BY clause', "SELECT vendor, unit, SUM(amount) FROM lot_quantities GROUP BY unit LIMIT 50"),
    "SELECT vendor, unit, SUM(amount) FROM lot_quantities GROUP BY unit, vendor LIMIT 50"
  );
  assert.equal(addGroupBy("syntax error at or near FROM", "SELECT 1"), null);
  assert.equal(addGroupBy(err, "WITH x AS (SELECT 1) SELECT unit, SUM(amount) FROM x"), null);
  // the result still passes the guard
  assert.ok(guardSql(addGroupBy(err, "SELECT unit, SUM(amount) AS total FROM lot_quantities")!).ok);
});

test("a severity named in the question must be filtered on", () => {
  const q = "How many Major observations are there across the cable reports?";
  assert.match(missingFilterHint(q, "SELECT COUNT(*) FROM observations WHERE report_type ILIKE '%power%'")!, /severity = 'Major'/);
  assert.equal(missingFilterHint(q, "SELECT COUNT(*) FROM observations WHERE severity = 'Major'"), null);
  assert.equal(missingFilterHint(q, "SELECT SUM(major_observations) FROM report_summary"), null);
  // no severity in the question, or not an observation question: nothing to say
  assert.equal(missingFilterHint("How many observations are there?", "SELECT COUNT(*) FROM observations"), null);
  assert.equal(missingFilterHint("Which minor defects were rectified?", "SELECT * FROM checks"), null);
});

test("the new columns are documented where the model reads them", () => {
  for (const c of ["product_spec", "po_number"]) assert.ok(TABLE_COLUMNS.lot_quantities.includes(c));
  assert.ok(TABLE_COLUMNS.report_summary.includes("product_spec"));
  assert.match(SCHEMA, /product_spec/);
});

test("a row list with a count becomes a window count, not a GROUP BY of every column", () => {
  const sql = "SELECT report_id, job_id, vendor, critical_observations, COUNT(*) AS reports FROM report_summary WHERE critical_observations > 0";
  const want = "SELECT report_id, job_id, vendor, critical_observations, COUNT(*) OVER () AS reports FROM report_summary WHERE critical_observations > 0";
  assert.equal(countOverRows(sql), want);
  assert.equal(addGroupBy('column "report_summary.report_id" must appear in the GROUP BY clause', sql), want);
  assert.ok(guardSql(want).ok);
  // not a row list: left to GROUP BY
  assert.equal(countOverRows("SELECT vendor, COUNT(*) FROM report_summary"), null);
  // already windowed or already grouped: nothing to do
  assert.equal(countOverRows("SELECT report_id, COUNT(*) OVER () FROM report_summary"), null);
  assert.equal(countOverRows("SELECT report_id, COUNT(*) FROM report_summary GROUP BY report_id"), null);
});
