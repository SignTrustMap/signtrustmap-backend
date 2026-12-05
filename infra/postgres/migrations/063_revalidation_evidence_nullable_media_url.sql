-- Allow revalidation_evidences.media_url to be NULL when evidence_type is STILL_ACTIVE (no change)
ALTER TABLE "revalidation_evidences"
  ALTER COLUMN "media_url" DROP NOT NULL;
