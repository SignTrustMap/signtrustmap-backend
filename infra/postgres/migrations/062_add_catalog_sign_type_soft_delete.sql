ALTER TABLE traffic_sign_types
  ADD COLUMN IF NOT EXISTS is_deleted boolean NOT NULL DEFAULT false;
