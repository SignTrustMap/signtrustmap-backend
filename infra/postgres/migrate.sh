#!/bin/sh
set -eu
export LC_ALL=C

plan=$(mktemp)
trap 'rm -f "$plan"' EXIT

cat > "$plan" <<'SQL'
SET lock_timeout = '30s';
SELECT pg_advisory_lock(hashtext('signtrustmap:postgres-migrate'));

BEGIN;
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  id serial PRIMARY KEY,
  version varchar(255) NOT NULL UNIQUE,
  name varchar(255) NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  execution_time_ms integer NOT NULL DEFAULT 0
);
ALTER TABLE public.schema_migrations ADD COLUMN IF NOT EXISTS checksum text;

-- Check that the legacy schema is present before taking over migration 061 and later.
DO $baseline$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.schema_migrations WHERE checksum IS NOT NULL)
     AND (
       NOT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'verified_traffic_signs'
           AND column_name = 'cardinal_direction'
       )
       OR NOT EXISTS (
         SELECT 1 FROM pg_enum WHERE enumtypid = to_regtype('public.coordinate_source')
           AND enumlabel = 'FILE_GPX'
       )
     ) THEN
    RAISE EXCEPTION 'Initialize the legacy SignTrustMap schema through migration 060 before running this service';
  END IF;
END
$baseline$;
COMMIT;
SQL

for file in [0-9][0-9][0-9]_*.sql; do
  [ -f "$file" ] || continue
  case "$file" in
    0[0-5][0-9]_*|060_*) continue ;;
    *[!a-zA-Z0-9_.-]*) printf 'Invalid migration filename: %s\n' "$file" >&2; exit 1 ;;
  esac

  checksum=$(sha256sum "$file")
  printf '\\set migration %s\n\\set checksum %s\n' "$file" "${checksum%% *}" >> "$plan"
  cat >> "$plan" <<'SQL'
SELECT count(*) > 0 AS applied,
       coalesce(bool_and(checksum IS NOT DISTINCT FROM :'checksum'), false) AS matches
FROM public.schema_migrations WHERE version = :'migration'
\gset
\if :applied
  \if :matches
    \echo Already applied :migration
  \else
    \echo Checksum mismatch for :migration
    DO $$ BEGIN RAISE EXCEPTION 'Applied migration has a different or missing checksum'; END $$;
  \endif
\else
  \echo Applying :migration
  BEGIN;
  \i :migration
  INSERT INTO public.schema_migrations (version, name, checksum)
  VALUES (:'migration', :'migration', :'checksum');
  COMMIT;
\endif
SQL
done

psql -X --no-password --set ON_ERROR_STOP=1 --file "$plan"
printf '%s\n' 'PostgreSQL migrations are up to date.'
