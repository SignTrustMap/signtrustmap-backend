-- =============================================================================
-- Migration 043: New Sign Report Rejection Reviewer Penalty Parameters
-- =============================================================================
BEGIN;

INSERT INTO "system_parameters" (
  "key",
  "value",
  "description",
  "category",
  "domain",
  "domain_label",
  "data_type",
  "range",
  "validation_rules"
)
VALUES
  (
    'reviewer.new_sign_rejection_penalty_credits',
    '20',
    'Credits deducted from the reporting reviewer wallet when staff/admin rejects a new-sign report',
    'REVIEWER',
    'REVIEWER',
    'Reviewer & Quests',
    'INTEGER',
    '0 - 100',
    '{"min": 0, "max": 100, "step": 5}'::jsonb
  ),
  (
    'reviewer.new_sign_rejection_penalty_score',
    '5.0',
    'Reliability score deduction applied to the reporting reviewer when staff/admin rejects a new-sign report',
    'REVIEWER',
    'REVIEWER',
    'Reviewer & Quests',
    'NUMBER',
    '0 - 25',
    '{"min": 0.0, "max": 25.0, "step": 0.5}'::jsonb
  )
ON CONFLICT ("key") DO UPDATE
  SET "category" = EXCLUDED."category",
      "domain" = EXCLUDED."domain",
      "domain_label" = EXCLUDED."domain_label",
      "data_type" = EXCLUDED."data_type",
      "range" = EXCLUDED."range",
      "validation_rules" = EXCLUDED."validation_rules",
      "description" = EXCLUDED."description";

COMMIT;
