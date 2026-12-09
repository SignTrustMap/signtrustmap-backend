-- =============================================================================
-- Migration 058: Parameterize Flow 4 GPS Verification Required Count
-- =============================================================================
BEGIN;

ALTER TABLE "consensus_configs"
  ADD COLUMN IF NOT EXISTS "gps_verification_required_count" INT NOT NULL DEFAULT 3;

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
VALUES (
  'reviewer.gps_verification_required_count',
  '3',
  'Minimum distinct physical on-site GPS verifications required to finalize a WAITING_FOR_GPS candidate',
  'REVIEWER',
  'REVIEWER',
  'Reviewer & Quests',
  'INTEGER',
  '1 - 20',
  '{"min": 1, "max": 20, "step": 1}'::jsonb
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
