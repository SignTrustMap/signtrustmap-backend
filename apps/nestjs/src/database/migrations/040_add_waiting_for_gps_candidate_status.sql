-- Migration 040: Add WAITING_FOR_GPS to candidate_status enum for Flow 4
-- (class finalized by Staff+Admin, awaiting 3 on-site GPS verifications via Bounty Board)

ALTER TYPE "candidate_status" ADD VALUE IF NOT EXISTS 'WAITING_FOR_GPS';
