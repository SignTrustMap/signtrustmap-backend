-- =============================================================================
-- Migration 066: Driver Discrepancy Report Fields & Consensus Threshold Parameter
-- =============================================================================
BEGIN;

ALTER TABLE "sign_confirmations"
  ADD COLUMN IF NOT EXISTS "navigation_session_id" UUID NULL,
  ADD COLUMN IF NOT EXISTS "latitude" DOUBLE PRECISION NULL,
  ADD COLUMN IF NOT EXISTS "longitude" DOUBLE PRECISION NULL,
  ADD COLUMN IF NOT EXISTS "report_type" VARCHAR(30) NULL,
  ADD COLUMN IF NOT EXISTS "note" TEXT NULL;

CREATE INDEX IF NOT EXISTS "idx_sign_confirmations_discrepancy_lookup"
  ON "sign_confirmations" ("sign_id", "is_present", "created_at" DESC);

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
  'consensus.driver_discrepancy_threshold',
  '3',
  'Minimum distinct driver incorrect/discrepancy votes required to immediately drop a sign lifetime and create a normal-urgency revalidation quest',
  'CONSENSUS',
  'CONSENSUS',
  'Consensus & Voting',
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
