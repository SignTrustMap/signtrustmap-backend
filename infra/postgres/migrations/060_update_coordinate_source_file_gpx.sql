-- =============================================================================
-- Migration 060: Align coordinate_source enum with mobile contract (FILE_GPX)
-- =============================================================================
-- ALTER TYPE ADD VALUE must commit outside a transaction block before UPDATE.

ALTER TYPE "coordinate_source" ADD VALUE IF NOT EXISTS 'FILE_GPX';

UPDATE "survey_submissions"
SET "coordinate_source" = 'FILE_GPX'::"coordinate_source"
WHERE "coordinate_source"::text = 'GPX_FILE';
