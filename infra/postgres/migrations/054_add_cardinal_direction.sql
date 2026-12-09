-- Add 8-cardinal direction support (N, NE, E, SE, S, SW, W, NW) across survey,
-- candidate geo estimation, verified sign, and sign history tables.

ALTER TABLE "survey_submissions"
  ADD COLUMN IF NOT EXISTS "cardinal_direction" varchar(4);

ALTER TABLE "candidate_geo_estimations"
  ADD COLUMN IF NOT EXISTS "cardinal_direction" varchar(4);

ALTER TABLE "verified_traffic_signs"
  ADD COLUMN IF NOT EXISTS "cardinal_direction" varchar(4);

ALTER TABLE "verified_sign_history"
  ADD COLUMN IF NOT EXISTS "previous_cardinal_direction" varchar(4);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_survey_submissions_cardinal_direction'
  ) THEN
    ALTER TABLE "survey_submissions"
      ADD CONSTRAINT "chk_survey_submissions_cardinal_direction"
      CHECK ("cardinal_direction" IS NULL OR "cardinal_direction" IN ('N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_candidate_geo_estimations_cardinal_direction'
  ) THEN
    ALTER TABLE "candidate_geo_estimations"
      ADD CONSTRAINT "chk_candidate_geo_estimations_cardinal_direction"
      CHECK ("cardinal_direction" IS NULL OR "cardinal_direction" IN ('N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_verified_traffic_signs_cardinal_direction'
  ) THEN
    ALTER TABLE "verified_traffic_signs"
      ADD CONSTRAINT "chk_verified_traffic_signs_cardinal_direction"
      CHECK ("cardinal_direction" IS NULL OR "cardinal_direction" IN ('N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_verified_sign_history_previous_cardinal_direction'
  ) THEN
    ALTER TABLE "verified_sign_history"
      ADD CONSTRAINT "chk_verified_sign_history_previous_cardinal_direction"
      CHECK ("previous_cardinal_direction" IS NULL OR "previous_cardinal_direction" IN ('N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'));
  END IF;
END $$;

-- Backfill existing rows from numeric traffic_direction (or bearing_angle) degrees
UPDATE "candidate_geo_estimations"
SET "cardinal_direction" = (
  ARRAY['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
)[1 + (FLOOR((MOD(MOD(COALESCE("traffic_direction", "bearing_angle")::numeric, 360) + 360, 360) + 22.5) / 45.0)::int % 8)]
WHERE "cardinal_direction" IS NULL
  AND COALESCE("traffic_direction", "bearing_angle") IS NOT NULL
  AND COALESCE("traffic_direction", "bearing_angle") = COALESCE("traffic_direction", "bearing_angle")
  AND abs(COALESCE("traffic_direction", "bearing_angle")) < 1000000;

UPDATE "verified_traffic_signs"
SET "cardinal_direction" = (
  ARRAY['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
)[1 + (FLOOR((MOD(MOD("traffic_direction"::numeric, 360) + 360, 360) + 22.5) / 45.0)::int % 8)]
WHERE "cardinal_direction" IS NULL
  AND "traffic_direction" IS NOT NULL
  AND "traffic_direction" = "traffic_direction"
  AND abs("traffic_direction") < 1000000;

UPDATE "verified_sign_history"
SET "previous_cardinal_direction" = (
  ARRAY['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
)[1 + (FLOOR((MOD(MOD("previous_traffic_direction"::numeric, 360) + 360, 360) + 22.5) / 45.0)::int % 8)]
WHERE "previous_cardinal_direction" IS NULL
  AND "previous_traffic_direction" IS NOT NULL
  AND "previous_traffic_direction" = "previous_traffic_direction"
  AND abs("previous_traffic_direction") < 1000000;
