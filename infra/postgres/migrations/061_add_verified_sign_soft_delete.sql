ALTER TABLE verified_traffic_signs
  ADD COLUMN IF NOT EXISTS is_deleted boolean NOT NULL DEFAULT false;
