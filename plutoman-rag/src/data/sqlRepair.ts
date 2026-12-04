/**
 * Help the model fix its own query. Pure: no database.
 *
 * Two parts:
 *   cleanSql    removes harmless wrapping the model sometimes adds (a leading
 *               "sql" word, a sentence before the statement, whole-line
 *               comments). It never loosens sqlGuard: the cleaned text is
 *               still checked in full.
 *   repairHint  turns a Postgres error into one precise instruction for the
 *               single correction round in dataEngine.ts (for a missing
 *               column: which tables do hold it, and what the table used has).
 */

/** Columns of each table / view, as described to the model in SCHEMA (dataEngine.ts). */
const REPORT_COLS = [
  "report_id", "job_id", "report_type", "category", "subcategory", "site", "vendor", "inspection_date",
  "prepared_by", "status", "test_results", "test_results_result", "technical_clearance", "clearance_result",
  "declaration", "declaration_result", "outcome_summary", "outcome_conflict",
];
const ROW_KEYS = ["report_id", "job_id", "report_type", "site", "vendor", "inspection_date"];

export const TABLE_COLUMNS: Record<string, string[]> = {
  inspection_reports: [...REPORT_COLS, "items_checked", "items_passed", "items_failed", "items_conditional"],
  inspection_items: [...ROW_KEYS, "area", "section", "item", "value", "measurement", "note", "result", "marked", "page", "position"],
  report_summary: [
    ...REPORT_COLS, "checks", "passed", "failed", "conditional", "no_verdict", "pass_rate_percent", "marked_not_ok",
    "po_number", "po_date", "observations", "critical_observations", "major_observations", "minor_observations",
    "worst_observation",
  ],
  observations: [...ROW_KEYS, "item", "value", "note", "page", "severity"],
  section_summary: [...ROW_KEYS, "section", "checks", "passed", "failed", "conditional", "pass_rate_percent", "marked_not_ok", "no_verdict"],
  checks: [...ROW_KEYS, "section", "item", "value", "measurement", "note", "result", "marked", "page", "position"],
  lot_quantities: [
    ...ROW_KEYS, "item", "value", "page", "amount", "unit", "test_results_result", "clearance_result",
    "declaration_result", "test_results", "technical_clearance", "declaration", "outcome_summary", "outcome_conflict",
  ],
  dated_items: [...ROW_KEYS, "area", "section", "item", "value", "page", "value_date"],
  inspection_amounts: [...ROW_KEYS, "area", "section", "item", "value", "page", "position", "amount", "unit"],
};

const START = /^\s*(select|with)\b/i;

/** Strip wrapping around one statement. Returns the input unchanged when no statement start is found. */
export function cleanSql(raw: string): string {
  const lines = raw
    .replace(/^\s*```(?:sql)?\s*/i, "")
    .replace(/```\s*$/, "")
    .split("\n")
    .filter((l) => !/^\s*--/.test(l));
  // A sentence before the statement on its own line: "Here is the query: SELECT ...".
  const afterColon = /^[^']*?:\s*((?:select|with)\b.*)$/i;
  const first = lines.findIndex((l) => START.test(l) || afterColon.test(l));
  if (first === -1) return raw.trim();
  const out = lines.slice(first);
  if (!START.test(out[0])) out[0] = afterColon.exec(out[0])![1];
  return out.join("\n").trim();
}

/** Tables and views the statement reads (CTE names are dropped). */
export function tablesIn(sql: string): string[] {
  const found = new Set<string>();
  for (const m of sql.matchAll(/\b(?:from|join)\s+([a-z_][a-z0-9_]*)/gi)) {
    const t = m[1].toLowerCase();
    if (TABLE_COLUMNS[t]) found.add(t);
  }
  return [...found];
}

/** One instruction for the correction round, or null when the error message is already enough. */
export function repairHint(message: string, sql: string): string | null {
  const missing = /column "?(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)"? does not exist/i.exec(message);
  if (missing) {
    const col = missing[1].toLowerCase();
    const homes = Object.keys(TABLE_COLUMNS).filter((t) => TABLE_COLUMNS[t].includes(col));
    const used = tablesIn(sql).filter((t) => !TABLE_COLUMNS[t].includes(col));
    const parts = [
      homes.length > 0
        ? `${col} is a column of ${homes.join(", ")} only: read it from there (join on report_id) or leave it out.`
        : `No table has a column named ${col}: leave it out or use a column that exists.`,
      ...used.map((t) => `${t} has: ${TABLE_COLUMNS[t].join(", ")}.`),
    ];
    return parts.join(" ");
  }
  if (/must appear in the GROUP BY clause/i.test(message)) {
    return "Every selected column that is not inside an aggregate must be listed in GROUP BY; otherwise wrap it in MAX() or STRING_AGG(DISTINCT ..., ', ').";
  }
  if (/function (sum|avg)\(boolean\)/i.test(message)) {
    return "To count true values write COUNT(*) FILTER (WHERE column) instead of SUM(column).";
  }
  if (/extract\(unknown, integer\)|date_part\(unknown, integer\)/i.test(message)) {
    return "Subtracting one date from another already gives a whole number of days: use it as it is, without EXTRACT or DATE_PART.";
  }
  if (/must start with SELECT or WITH/i.test(message)) {
    return "Reply with the statement alone: it must begin with SELECT or WITH, with no words, title or comment before it.";
  }
  return null;
}
