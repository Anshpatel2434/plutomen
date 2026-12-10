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
    "po_number", "po_date", "product_spec", "observations", "critical_observations", "major_observations", "minor_observations",
    "worst_observation",
  ],
  observations: [...ROW_KEYS, "item", "value", "note", "page", "severity"],
  section_summary: [...ROW_KEYS, "section", "checks", "passed", "failed", "conditional", "pass_rate_percent", "marked_not_ok", "no_verdict"],
  checks: [...ROW_KEYS, "section", "item", "value", "measurement", "note", "result", "marked", "page", "position"],
  lot_quantities: [
    ...ROW_KEYS, "item", "value", "page", "amount", "unit", "test_results_result", "clearance_result",
    "declaration_result", "test_results", "technical_clearance", "declaration", "outcome_summary", "outcome_conflict",
    "po_number", "po_date", "product_spec",
  ],
  attachments: [...ROW_KEYS, "section", "item", "value", "note", "page", "position", "attached"],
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

/** Index of the first match of `re` outside parentheses and string literals, or -1. */
function topLevel(sql: string, re: RegExp): number {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'") quoted = !quoted;
    if (quoted) continue;
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && /[a-z]/i.test(c) && (i === 0 || !/[a-z0-9_]/i.test(sql[i - 1]))) {
      const m = re.exec(sql.slice(i));
      if (m && m.index === 0) return i;
    }
  }
  return -1;
}

/**
 * Mechanical fix for Postgres' "column X must appear in the GROUP BY clause":
 * add X to the outer GROUP BY (creating it before ORDER BY / LIMIT if there is
 * none). Saves the model's single correction round for errors that need
 * thought. Returns null when the error is another one or the shape is unsure.
 */
export function addGroupBy(message: string, sql: string): string | null {
  const m = /column "([a-z_][a-z0-9_.]*)" must appear in the GROUP BY clause/i.exec(message);
  if (!m) return null;
  const col = m[1];
  const s = sql.trim().replace(/;\s*$/, "");
  const windowed = countOverRows(s);
  if (windowed) return windowed;
  if (/^\s*with\b/i.test(s) || topLevel(s, /union\b/i) !== -1) return null;
  const group = topLevel(s, /group\s+by\b/i);
  const tail = [topLevel(s, /having\b/i), topLevel(s, /order\s+by\b/i), topLevel(s, /limit\b/i)].filter((i) => i !== -1);
  if (group !== -1) {
    const end = tail.filter((i) => i > group);
    const at = end.length ? Math.min(...end) : s.length;
    return `${s.slice(0, at).trimEnd()}, ${col} ${s.slice(at)}`.trim();
  }
  const at = tail.length ? Math.min(...tail) : s.length;
  return `${s.slice(0, at).trimEnd()} GROUP BY ${col} ${s.slice(at)}`.trim();
}

const SEVERITY = /\b(critical|major|minor)\b/gi;

/**
 * The question names an observation severity ("how many Major observations")
 * but the query reads observations without it, so it counts every severity.
 * Returns the instruction for one correction, or null. Pure.
 */
export function missingFilterHint(question: string, sql: string): string | null {
  if (!/\bobservations?\b/i.test(question) || !/\b(from|join)\s+(observations|report_summary)\b/i.test(sql)) return null;
  const asked = [...new Set([...question.matchAll(SEVERITY)].map((m) => m[1].toLowerCase()))];
  const left = asked.filter((w) => !new RegExp(`\\b${w}`, "i").test(sql));
  if (left.length === 0) return null;
  const cap = (w: string) => w[0].toUpperCase() + w.slice(1);
  return (
    `The question asks only about ${left.map(cap).join(" / ")} observations, but the query does not filter on it: ` +
    `in observations use severity = '${cap(left[0])}'; in report_summary use ${left[0]}_observations.`
  );
}

const AGG = /\b(count|sum|avg|min|max)\s*\(([^()]*)\)(?!\s*over\b)/gi;

/**
 * "SELECT report_id, job_id, vendor, COUNT(*) AS n FROM ... WHERE ..." lists
 * rows AND counts them: grouping by every listed column would make each count
 * 1. What is meant is the count over the listed rows, a window: COUNT(*) OVER ().
 * Applies only when the outer SELECT lists rows (report_id or job_id) and has
 * no GROUP BY. Returns null otherwise.
 */
export function countOverRows(sql: string): string | null {
  if (/^\s*with\b/i.test(sql) || topLevel(sql, /group\s+by\b/i) !== -1) return null;
  const start = /^\s*select\s+(distinct\s+)?/i.exec(sql);
  const from = topLevel(sql, /from\b/i);
  if (!start || from === -1) return null;
  const list = sql.slice(start[0].length, from);
  if (!/(^|,)\s*([\w.]*\.)?(report_id|job_id)\s*(,|$|\s+as\b)/i.test(list)) return null;
  const changed = list.replace(AGG, (_m, fn: string, arg: string) => `${fn}(${arg}) OVER ()`);
  if (changed === list) return null;
  return `${sql.slice(0, start[0].length)}${changed}${sql.slice(from)}`;
}
