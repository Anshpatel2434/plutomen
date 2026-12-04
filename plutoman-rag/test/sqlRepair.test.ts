import { test, after } from "node:test";
import assert from "node:assert/strict";
import { cleanSql, repairHint, tablesIn, TABLE_COLUMNS } from "../src/data/sqlRepair";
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
  assert.match(hint, /po_number is a column of report_summary only/);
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
