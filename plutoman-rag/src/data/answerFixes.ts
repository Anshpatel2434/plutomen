/**
 * Last-step answer fixes, done in code from the rows (no model call).
 *
 * Accuracy round 1 showed that asking the model to rewrite its own query or
 * answer breaks other questions about as often as it fixes the target. These
 * fixes never change what the model wrote: they only ADD what the rows hold
 * and the answer leaves out, or say plainly that a figure is not recorded.
 *
 *   vendors     a short list whose rows name a vendor the answer never names
 *   fields      a 1-3 row result whose PO, dates, product or amount the answer drops
 *   unrecorded  the question asks for a figure inspection reports do not carry
 *               (delivery schedule, vendor rating, ordered / pending quantity)
 *
 * Switched by ANSWER_FIXES (comma list, "all", or empty = off). Pure.
 */
import { SqlTable } from "./runSql";

export const FIXES = ["vendors", "fields", "unrecorded"] as const;
export type Fix = (typeof FIXES)[number];

export function enabledFixes(value: string | undefined): Set<Fix> {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "" || v === "off" || v === "none" || v === "shadow") return new Set();
  if (v === "all") return new Set(FIXES);
  return new Set(v.split(",").map((s) => s.trim()).filter((s): s is Fix => (FIXES as readonly string[]).includes(s)));
}

const text = (v: unknown): string => (v === null || v === undefined ? "" : String(v).replace(/\s+/g, " ").trim());
const squash = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

/* ---------------- vendors ---------------- */

const VENDOR_STOP = new Set(["the", "m", "ms", "messrs"]);

/** Ways an answer may name a vendor: its first word, or the initials of a multi-word name ("L&T"). */
function vendorKeys(vendor: string): string[] {
  const words = vendor.replace(/\(.*?\)/g, " ").split(/[\s.,&–-]+/).filter((w) => w && !VENDOR_STOP.has(w.toLowerCase()));
  const keys = new Set<string>();
  if (words[0]) keys.add(squash(words[0]));
  const named = vendor.split(/\s+/).filter((w) => /^[A-Z]/.test(w) && !/^(Ltd|Limited|India|Pvt|Company|Co|Inc)\.?$/i.test(w));
  if (named.length >= 2) keys.add(squash(named.slice(0, 2).map((w) => w[0]).join("")));
  return [...keys].filter((k) => k.length >= 2);
}

export function namesVendor(answer: string, vendor: string): boolean {
  const sq = squash(answer);
  const words = new Set(answer.toLowerCase().split(/[^a-z0-9&]+/).map(squash));
  return vendorKeys(vendor).some((k) => (k.length <= 3 ? words.has(k) : sq.includes(k)));
}

const MAX_VENDOR_ROWS = 12;

/** "Vendors in the records: VendorA Cables Ltd. (Job PH1, Job PH2)" for the vendors the answer leaves out. */
export function vendorsFix(answer: string, tables: SqlTable[]): string | null {
  const left = new Map<string, Set<string>>();
  for (const t of tables) {
    if (!t.columns.includes("vendor") || t.rows.length === 0 || t.rows.length > MAX_VENDOR_ROWS) continue;
    for (const r of t.rows) {
      const v = text(r.vendor);
      if (!v || namesVendor(answer, v)) continue;
      const jobs = left.get(v) ?? new Set<string>();
      const job = text(r.job_id) || text(r.report_id);
      if (job) jobs.add(job);
      left.set(v, jobs);
    }
  }
  if (left.size === 0 || left.size > 4) return null;
  const parts = [...left].map(([v, jobs]) => (jobs.size > 0 ? `${v} (${[...jobs].map((j) => `Job ${j}`).join(", ")})` : v));
  return `Vendor${left.size === 1 ? "" : "s"} in the records: ${parts.join("; ")}.`;
}

/* ---------------- fields ---------------- */

const FIELD_LABEL: Record<string, string> = {
  po_number: "PO number",
  po_date: "PO date",
  inspection_date: "inspection date",
  started_at: "started",
  created_at: "created",
  completed_at: "completed",
  product_spec: "product",
  prepared_by: "inspector",
};
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Is the date (yyyy-mm-dd, optional time) stated in any common form? */
export function statesDate(answer: string, iso: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(iso);
  if (!m) return answer.includes(iso);
  const [, y, mo, d, hh, mm] = m;
  const day = String(Number(d));
  const mon = MONTHS[Number(mo) - 1];
  const a = answer.toLowerCase();
  const dateSaid =
    a.includes(`${y}-${mo}-${d}`) ||
    new RegExp(`\\b0?${day}(st|nd|rd|th)?[\\s/-]*(of\\s+)?${mon}[a-z]*\\.?[\\s,/-]*${y}`).test(a) ||
    new RegExp(`\\b${mon}[a-z]*\\.?\\s+0?${day}(st|nd|rd|th)?,?\\s+${y}`).test(a) ||
    a.includes(`${d}/${mo}/${y}`) || a.includes(`${d}-${mo}-${y}`) || a.includes(`${d}.${mo}.${y}`);
  if (!dateSaid) return false;
  if (!hh) return true;
  const h = Number(hh);
  const h12 = String(((h + 11) % 12) + 1);
  return a.includes(`${hh}:${mm}`) || a.includes(`${h12}:${mm}`);
}

function stated(answer: string, col: string, value: string): boolean {
  if (/_(date|at)$/.test(col)) return statesDate(answer, value);
  if (col === "product_spec") return squash(answer).includes(squash(value).slice(0, 12));
  return squash(answer).includes(squash(value));
}

/** For a 1-3 row result: the PO, dates, product and inspector the query selected and the answer drops. */
export function fieldsFix(answer: string, tables: SqlTable[]): string | null {
  const lines: string[] = [];
  for (const t of tables) {
    if (t.rows.length === 0 || t.rows.length > 3) continue;
    const cols = t.columns.filter((c) => c in FIELD_LABEL);
    if (cols.length === 0) continue;
    for (const r of t.rows) {
      const missing = cols.filter((c) => text(r[c]) !== "" && !stated(answer, c, text(r[c])));
      if (missing.length === 0) continue;
      const who = [text(r.job_id) ? `Job ${text(r.job_id)}` : text(r.report_id), text(r.vendor) ? `(${text(r.vendor)})` : ""]
        .filter(Boolean)
        .join(" ");
      lines.push(`${who ? `${who}: ` : ""}${missing.map((c) => `${FIELD_LABEL[c]} ${text(r[c])}`).join("; ")}`);
    }
  }
  if (lines.length === 0 || lines.length > 3) return null;
  return `Also recorded: ${lines.join(". ")}.`;
}

/* ---------------- unrecorded ---------------- */

/**
 * Figures an inspection report never carries. A question asking for one gets
 * the plain statement first; whatever the answer then works out (days from PO
 * to inspection, quantity offered) stays, but is no longer passed off as it.
 */
const NOT_IN_REPORTS: [RegExp, string][] = [
  [/\b(delivery|dispatch)\s+schedule|\bbehind\s+(the\s+)?schedule|\bon[- ]time\s+deliver|\bdelivery\s+(record|performance|delay)|\b(late|delayed)\s+deliver/i, "a delivery schedule or delivery dates"],
  [/\bvendor\s+rating|\bapproved\s+vendor\s+list|\bavl\b|\brating\s+score|\bvendor\s+score/i, "a vendor rating or approved-vendor-list score"],
  [/\b(pending|balance|remaining|still\s+to\s+be)\b[^.?]{0,40}\b(quantity|qty|offered|supplied|delivered)|\bquantity\s+(still\s+)?(pending|remaining)|\b(ordered|po)\s+quantit|\bquantity\s+ordered/i, "the quantity ordered on the PO, so nothing about a pending or balance quantity"],
];

export function unrecordedFix(question: string, answer: string): string | null {
  const hit = NOT_IN_REPORTS.find(([re]) => re.test(question));
  if (!hit) return null;
  if (/\b(not|never)\s+(record|contain|state|give|list|mention|include)|\bno\s+(information|record|data)\b|\bnot\s+available\b/i.test(answer.slice(0, 300))) return null;
  return `The inspection reports do not record ${hit[1]}.`;
}

/** The answer with the enabled fixes applied. Returns it unchanged when none applies. */
export function applyFixes(question: string, answer: string, tables: SqlTable[], on: Set<Fix>): string {
  let out = answer;
  if (on.has("unrecorded")) {
    const u = unrecordedFix(question, out);
    if (u) out = `${u} ${out.trim()}`;
  }
  const add: string[] = [];
  if (on.has("vendors")) {
    const v = vendorsFix(out, tables);
    if (v) add.push(v);
  }
  if (on.has("fields")) {
    const f = fieldsFix(out, tables);
    if (f) add.push(f);
  }
  return add.length > 0 ? `${out.trim()}\n\n${add.join("\n")}` : out;
}
