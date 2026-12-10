-- 013_measures_4.sql
--
-- Fourth round (fresh-set review, 2026-12-04). Two questions went wrong because a
-- fact lived only in another table:
--
-- 1. "Which cable size had the most metres offered?": the size is a Basic Details
--    row, not a column, so a total by size needed a self-join the model did not
--    write. report_summary and lot_quantities now carry it as product_spec
--    (the lot's Cable Size; NULL where the checklist has no such row).
-- 2. "How many metres were offered under PO X?": lot_quantities had no PO. It now
--    carries po_number and po_date, read the same way as report_summary's.

DROP VIEW IF EXISTS report_summary, lot_quantities;

CREATE VIEW report_summary WITH (security_invoker = true) AS
SELECT r.report_id, r.job_id, r.report_type, r.category, r.subcategory, r.site, r.vendor,
       r.inspection_date, r.prepared_by, r.status,
       r.test_results, r.test_results_result,
       r.technical_clearance, r.clearance_result,
       r.declaration, r.declaration_result,
       r.outcome_summary, r.outcome_conflict,
       COALESCE(t.checks, 0)      AS checks,
       COALESCE(t.passed, 0)      AS passed,
       COALESCE(t.failed, 0)      AS failed,
       COALESCE(t.conditional, 0) AS conditional,
       ROUND(100.0 * t.passed / NULLIF(t.checks - t.no_verdict, 0), 1) AS pass_rate_percent,
       COALESCE(t.marked_not_ok, 0) AS marked_not_ok,
       COALESCE(t.no_verdict, 0)  AS no_verdict,
       p.po_number, p.po_date, p.po_details,
       ps.product_spec,
       COALESCE(o.observations, 0)          AS observations,
       COALESCE(o.critical_observations, 0) AS critical_observations,
       COALESCE(o.major_observations, 0)    AS major_observations,
       COALESCE(o.minor_observations, 0)    AS minor_observations,
       CASE WHEN o.critical_observations > 0 THEN 'Critical'
            WHEN o.major_observations > 0 THEN 'Major'
            WHEN o.minor_observations > 0 THEN 'Minor' END AS worst_observation
  FROM inspection_reports r
  LEFT JOIN LATERAL (
    SELECT count(*)::int                                       AS checks,
           count(*) FILTER (WHERE i.result = 'PASS')::int        AS passed,
           count(*) FILTER (WHERE i.result = 'FAIL')::int        AS failed,
           count(*) FILTER (WHERE i.result = 'CONDITIONAL')::int AS conditional,
           count(*) FILTER (WHERE i.marked = 'Not Ok')::int      AS marked_not_ok,
           count(*) FILTER (WHERE i.result IS NULL)::int         AS no_verdict
      FROM inspection_items i
     WHERE i.document_id = r.document_id AND i.area = 'Characteristics'
       AND (i.marked IS NULL OR i.marked NOT IN ('Attached', 'Not Attached'))
  ) t ON true
  LEFT JOIN LATERAL (
    SELECT substring(i.value from '(\d{6,})') AS po_number,
           nexus_value_date(i.value)          AS po_date,
           i.value                            AS po_details
      FROM inspection_items i
     WHERE i.document_id = r.document_id AND i.area = 'Basic Details'
       AND i.item ~* '^(po|p\.o\.|purchase order)'
     ORDER BY i.position
     LIMIT 1
  ) p ON true
  LEFT JOIN LATERAL (
    SELECT count(*)::int                                            AS observations,
           count(*) FILTER (WHERE i.value ~* '\mcritical\M')::int   AS critical_observations,
           count(*) FILTER (WHERE i.value ~* '\mmajor\M' AND i.value !~* '\mcritical\M')::int AS major_observations,
           count(*) FILTER (WHERE i.value ~* '\mminor\M' AND i.value !~* '\m(critical|major)\M')::int AS minor_observations
      FROM inspection_items i
     WHERE i.document_id = r.document_id AND i.area = 'Observations'
  ) o ON true
  LEFT JOIN LATERAL (
    SELECT i.value AS product_spec
      FROM inspection_items i
     WHERE i.document_id = r.document_id AND i.area = 'Basic Details'
       AND i.item ~* '^(cable size|size|rating|product|model|type of item)'
     ORDER BY i.position
     LIMIT 1
  ) ps ON true;

CREATE VIEW lot_quantities WITH (security_invoker = true) AS
SELECT a.report_id, a.job_id, a.report_type, a.site, a.vendor, a.inspection_date,
       a.item, a.value, a.amount, a.unit, a.page,
       r.test_results_result, r.clearance_result, r.declaration_result,
       r.outcome_summary, r.outcome_conflict,
       r.test_results, r.technical_clearance, r.declaration,
       s.po_number, s.po_date, s.product_spec
  FROM inspection_amounts a
  JOIN inspection_reports r ON r.document_id = a.document_id
  JOIN report_summary s ON s.report_id = r.report_id
 WHERE a.area = 'Basic Details';

GRANT SELECT ON report_summary, lot_quantities TO plutoman_analyst;
GRANT SELECT ON report_summary, lot_quantities TO plutoman_app;
