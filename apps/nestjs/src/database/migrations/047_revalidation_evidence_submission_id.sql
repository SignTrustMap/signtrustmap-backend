-- Link CHANGED revalidation evidences to their queued survey_submissions AI pipeline job
ALTER TABLE "revalidation_evidences"
  ADD COLUMN IF NOT EXISTS "submission_id" UUID NULL REFERENCES "survey_submissions"("id") ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS "idx_revalidation_evidences_submission_id"
  ON "revalidation_evidences" ("submission_id")
  WHERE "submission_id" IS NOT NULL;
