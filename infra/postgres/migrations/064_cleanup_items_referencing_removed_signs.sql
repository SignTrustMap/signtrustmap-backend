-- =============================================================================
-- Cleanup items referencing the ~318 non-training traffic_sign_types removed
-- by the 300-signs AI dataset alignment migration (outside the 100 AI training
-- dataset classes in VTSDB100.yaml / SynSTMv2.yaml).
--
-- Deletes dependent records in leaf-to-root order across all foreign-key,
-- polymorphic, and non-FK reference tables, and sweeps orphaned polymorphic /
-- non-FK entries whose parent sign/candidate/task was already deleted.
-- =============================================================================

DO $$
DECLARE
  v_has_selected_sign_type_id BOOLEAN;
  v_has_reval_suggested_sign_type_id BOOLEAN;
  v_has_recapture_new_report_id BOOLEAN;
  v_has_recapture_missing_report_id BOOLEAN;
BEGIN
  -- ---------------------------------------------------------------------------
  -- 1. Identify the ~318 non-training traffic_sign_types outside the 100 AI
  --    training dataset classes.
  -- ---------------------------------------------------------------------------
  DROP TABLE IF EXISTS _removed_sign_type_ids;
  CREATE TEMP TABLE _removed_sign_type_ids (
    id INTEGER PRIMARY KEY
  ) ON COMMIT DROP;

  INSERT INTO _removed_sign_type_ids (id)
  SELECT "id"
  FROM "traffic_sign_types"
  WHERE COALESCE(UPPER("slug"), '') NOT IN (
    'NO_ENTRY',
    'NO_CARS',
    'NO_CARS_TURN_RIGHT',
    'NO_CARS_TURN_LEFT',
    'NO_MOTORCYCLES',
    'NO_TRUCKS',
    'NO_TRUCKS_OVER_2.5T',
    'NO_PEDESTRIANS',
    'HEIGHT_LIMIT',
    'NO_TURN_LEFT',
    'NO_TURN_RIGHT',
    'NO_U_TURN',
    'NO_TURN_LEFT_AND_U_TURN',
    'SPEED_LIMIT_40',
    'SPEED_LIMIT_50',
    'SPEED_LIMIT_60',
    'SPEED_LIMIT_70',
    'SPEED_LIMIT_80',
    'NO_HONKING',
    'NO_STOPPING_AND_PARKING',
    'NO_PARKING',
    'NO_PARKING_ODD_DAYS',
    'NO_PARKING_EVEN_DAYS',
    'NO_STRAIGHT_AHEAD',
    'NO_TURN_LEFT_AND_RIGHT',
    'DANGEROUS_CURVE_LEFT',
    'ROAD_NARROWS',
    'CROSSROAD',
    'INTERSECTION_WITH_NON_PRIORITY_ROAD',
    'GIVE_WAY',
    'ROAD_BUMP',
    'PEDESTRIAN_CROSSING',
    'CHILDREN_CROSSING',
    'ROAD_WORKS',
    'OVERHEAD_POWER_LINES',
    'CLEARANCE_HEIGHT',
    'SLOW_DOWN',
    'GO_STRAIGHT',
    'KEEP_RIGHT',
    'ROUNDABOUT',
    'MAIN_ROAD',
    'END_MAIN_ROAD',
    'PEDESTRIAN_CROSSING_ZONE',
    'HOSPITAL',
    'BUS_STOP',
    'MARKET',
    'OTHER_PROHIBITION_SIGNS',
    'NO_SLOW_MOVING_VEHICLES',
    'U_TURN_AREA',
    'PEDESTRIAN_OVERPASS',
    'WIDTH_LIMIT',
    'WEIGHT_LIMIT',
    'NO_TRAILERS',
    'NO_VEHICLES_CARRYING_DANGEROUS_GOODS',
    'TUNNEL',
    'NO_BICYCLES',
    'CLIFF_AHEAD',
    'MIN_SPEED_LIMIT_30',
    'MIN_DISTANCE_BETWEEN_VEHICLES',
    'NO_OVERTAKING',
    'END_MIN_SPEED_LIMIT_30',
    'NO_MOTORCYCLES_AND_SLOW_VEHICLES',
    'END_DUAL_CARRIAGEWAY',
    'NO_BUSES_AND_TRUCKS',
    'TWO_WAY_TRAFFIC',
    'ACCIDENT_AREA',
    'TURN_LEFT_ONLY',
    'TURN_RIGHT_ONLY',
    'ONE_WAY_ROAD',
    'RAILWAY_CROSSING_WITH_GATES',
    'UNDERPASS',
    'RESIDENTIAL_AREA',
    'END_RESIDENTIAL_AREA',
    'NO_CARS_U_TURN',
    'DANGEROUS_CURVE_RIGHT',
    'MULTIPLE_CURVES',
    'ROAD_NARROWS_LEFT',
    'ROAD_NARROWS_RIGHT',
    'INTERSECTION_WITH_NON_PRIORITY_ROAD_RIGHT',
    'T_JUNCTION',
    'T_JUNCTION_RIGHT',
    'T_JUNCTION_LEFT',
    'INTERSECTION_WITH_NON_PRIORITY_ROAD_LEFT',
    'END_NO_OVERTAKING',
    'END_ALL_PROHIBITIONS',
    'END_TUNNEL',
    'SPEED_LIMIT_90',
    'SPEED_LIMIT_100',
    'ROAD_RESERVED_FOR_CARS',
    'EXPRESSWAY',
    'AXLE_WEIGHT_LIMIT',
    'ROAD_CLOSED',
    'DEAD_END',
    'RESERVED_FOR_DISABLED',
    'CHECKPOINT',
    'SPEED_LIMIT_120',
    'PARKING_AREA',
    'MIN_SPEED_LIMIT_60',
    'STEEP_DESCENT_5_PERCENT',
    'STEEP_ASCENT_5_PERCENT'
  )
  AND UPPER("sign_code") NOT IN (
    'P.102',
    'P.103A',
    'P.103B',
    'P.103C',
    'P.104',
    'P.106A',
    'P.106B',
    'P.112',
    'P.117',
    'P.123A',
    'P.123B',
    'P.124A',
    'P.124C',
    'P.127-40',
    'P.127-50',
    'P.127-60',
    'P.127-70',
    'P.127-80',
    'P.128',
    'P.130',
    'P.131A',
    'P.131B',
    'P.131C',
    'P.137',
    'P.138',
    'W.201A',
    'W.203A',
    'W.205A',
    'W.207A',
    'W.208',
    'W.221B',
    'W.224',
    'W.225',
    'W.227',
    'W.239A',
    'W.239B',
    'W.245A',
    'R.301A',
    'R.301B',
    'R.303',
    'I.401',
    'I.402',
    'I.423A',
    'I.425',
    'I.434A',
    'I.442',
    'P.140',
    'P.114',
    'I.409',
    'I.424A',
    'P.118',
    'P.115',
    'P.108',
    'P.106C',
    'I.441A',
    'P.110A',
    'W.215A',
    'R.306-30',
    'P.121',
    'P.125',
    'R.307',
    'P.105',
    'W.235',
    'P.107',
    'W.204',
    'W.244',
    'R.301E',
    'R.301D',
    'I.407A',
    'W.210',
    'W.240',
    'R.420',
    'R.421',
    'P.124B',
    'W.201B',
    'W.202',
    'W.203B',
    'W.203C',
    'W.207B',
    'W.205B',
    'W.205C',
    'W.205D',
    'W.207C',
    'DP.133',
    'DP.135',
    'I.441B',
    'P.127-90',
    'P.127-100',
    'R.403A',
    'I.437',
    'P.116',
    'P.101',
    'I.405A',
    'I.444',
    'P.129',
    'P.127-120',
    'I.408',
    'R.306-60',
    'W.219',
    'W.220'
  );

  -- ---------------------------------------------------------------------------
  -- 2. Collect transitive target entity IDs referencing _removed_sign_type_ids
  -- ---------------------------------------------------------------------------
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'unverified_sign_candidates'
      AND column_name = 'selected_sign_type_id'
  ) INTO v_has_selected_sign_type_id;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'revalidation_decisions'
      AND column_name = 'suggested_sign_type_id'
  ) INTO v_has_reval_suggested_sign_type_id;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'candidate_recapture_requests'
      AND column_name = 'new_sign_type_report_id'
  ) INTO v_has_recapture_new_report_id;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'candidate_recapture_requests'
      AND column_name = 'missing_type_report_id'
  ) INTO v_has_recapture_missing_report_id;

  DROP TABLE IF EXISTS _target_candidate_ids;
  CREATE TEMP TABLE _target_candidate_ids (
    id UUID PRIMARY KEY
  ) ON COMMIT DROP;

  IF v_has_selected_sign_type_id THEN
    EXECUTE '
      INSERT INTO _target_candidate_ids (id)
      SELECT c."id"
      FROM "unverified_sign_candidates" c
      WHERE c."predicted_sign_type_id" IN (SELECT id FROM _removed_sign_type_ids)
         OR c."selected_sign_type_id" IN (SELECT id FROM _removed_sign_type_ids)
      ON CONFLICT DO NOTHING
    ';
  ELSE
    INSERT INTO _target_candidate_ids (id)
    SELECT c."id"
    FROM "unverified_sign_candidates" c
    WHERE c."predicted_sign_type_id" IN (SELECT id FROM _removed_sign_type_ids)
    ON CONFLICT DO NOTHING;
  END IF;

  DROP TABLE IF EXISTS _target_verified_sign_ids;
  CREATE TEMP TABLE _target_verified_sign_ids (
    id UUID PRIMARY KEY
  ) ON COMMIT DROP;

  INSERT INTO _target_verified_sign_ids (id)
  SELECT v."id"
  FROM "verified_traffic_signs" v
  WHERE v."sign_type_id" IN (SELECT id FROM _removed_sign_type_ids)
     OR v."origin_candidate_id" IN (SELECT id FROM _target_candidate_ids)
  ON CONFLICT DO NOTHING;

  DROP TABLE IF EXISTS _target_revalidation_task_ids;
  CREATE TEMP TABLE _target_revalidation_task_ids (
    id UUID PRIMARY KEY
  ) ON COMMIT DROP;

  INSERT INTO _target_revalidation_task_ids (id)
  SELECT t."id"
  FROM "revalidation_tasks" t
  WHERE t."verified_sign_id" IN (SELECT id FROM _target_verified_sign_ids)
  ON CONFLICT DO NOTHING;

  DROP TABLE IF EXISTS _target_revalidation_evidence_ids;
  CREATE TEMP TABLE _target_revalidation_evidence_ids (
    id UUID PRIMARY KEY
  ) ON COMMIT DROP;

  INSERT INTO _target_revalidation_evidence_ids (id)
  SELECT e."id"
  FROM "revalidation_evidences" e
  WHERE e."task_id" IN (SELECT id FROM _target_revalidation_task_ids)
  ON CONFLICT DO NOTHING;

  DROP TABLE IF EXISTS _target_new_sign_report_ids;
  CREATE TEMP TABLE _target_new_sign_report_ids (
    id UUID PRIMARY KEY
  ) ON COMMIT DROP;

  IF to_regclass('public.new_sign_type_reports') IS NOT NULL THEN
    INSERT INTO _target_new_sign_report_ids (id)
    SELECT r."id"
    FROM "new_sign_type_reports" r
    WHERE r."merged_into_sign_type_id" IN (SELECT id FROM _removed_sign_type_ids)
       OR r."candidate_id" IN (SELECT id FROM _target_candidate_ids)
    ON CONFLICT DO NOTHING;
  END IF;

  DROP TABLE IF EXISTS _target_candidate_review_ids;
  CREATE TEMP TABLE _target_candidate_review_ids (
    id UUID PRIMARY KEY
  ) ON COMMIT DROP;

  INSERT INTO _target_candidate_review_ids (id)
  SELECT r."id"
  FROM "candidate_reviews" r
  WHERE r."candidate_id" IN (SELECT id FROM _target_candidate_ids)
     OR r."suggested_sign_type_id" IN (SELECT id FROM _removed_sign_type_ids)
  ON CONFLICT DO NOTHING;

  DROP TABLE IF EXISTS _target_consensus_log_ids;
  CREATE TEMP TABLE _target_consensus_log_ids (
    id UUID PRIMARY KEY
  ) ON COMMIT DROP;

  INSERT INTO _target_consensus_log_ids (id)
  SELECT l."id"
  FROM "consensus_logs" l
  WHERE l."candidate_id" IN (SELECT id FROM _target_candidate_ids)
     OR l."verified_sign_type_id" IN (SELECT id FROM _removed_sign_type_ids)
  ON CONFLICT DO NOTHING;

  DROP TABLE IF EXISTS _target_moderation_case_ids;
  CREATE TEMP TABLE _target_moderation_case_ids (
    id UUID PRIMARY KEY
  ) ON COMMIT DROP;

  IF to_regclass('public.moderation_cases') IS NOT NULL THEN
    INSERT INTO _target_moderation_case_ids (id)
    SELECT m."id"
    FROM "moderation_cases" m
    WHERE m."target_entity_id" IN (
      SELECT id FROM _target_new_sign_report_ids
      UNION
      SELECT id FROM _target_candidate_ids
      UNION
      SELECT id FROM _target_revalidation_task_ids
      UNION
      SELECT id FROM _target_verified_sign_ids
    )
    ON CONFLICT DO NOTHING;
  END IF;

  -- ---------------------------------------------------------------------------
  -- 3. Delete polymorphic and non-FK dependent records
  -- ---------------------------------------------------------------------------
  IF to_regclass('public.notifications') IS NOT NULL THEN
    DELETE FROM "notifications"
    WHERE "related_entity_id" IN (
      SELECT id::text FROM _target_new_sign_report_ids
      UNION
      SELECT id::text FROM _target_candidate_ids
      UNION
      SELECT id::text FROM _target_verified_sign_ids
      UNION
      SELECT id::text FROM _target_revalidation_task_ids
      UNION
      SELECT id::text FROM _target_moderation_case_ids
    );
  END IF;

  IF to_regclass('public.moderation_actions') IS NOT NULL THEN
    DELETE FROM "moderation_actions"
    WHERE "case_id" IN (SELECT id FROM _target_moderation_case_ids);
  END IF;

  IF to_regclass('public.moderation_cases') IS NOT NULL THEN
    DELETE FROM "moderation_cases"
    WHERE "id" IN (SELECT id FROM _target_moderation_case_ids);
  END IF;

  IF to_regclass('public.surveyor_reputation_history') IS NOT NULL THEN
    DELETE FROM "surveyor_reputation_history"
    WHERE "reference_entity_id" IN (
      SELECT id FROM _target_candidate_ids
      UNION
      SELECT id FROM _target_verified_sign_ids
      UNION
      SELECT id FROM _target_revalidation_task_ids
      UNION
      SELECT id FROM _target_new_sign_report_ids
    );
  END IF;

  IF to_regclass('public.reviewer_skipped_candidates') IS NOT NULL THEN
    DELETE FROM "reviewer_skipped_candidates"
    WHERE "candidate_id" IN (SELECT id FROM _target_candidate_ids);
  END IF;

  IF to_regclass('public.sign_confirmations') IS NOT NULL THEN
    DELETE FROM "sign_confirmations"
    WHERE "sign_id" IN (SELECT id FROM _target_verified_sign_ids);
  END IF;

  -- ---------------------------------------------------------------------------
  -- 4. Delete revalidation subtree and verified_traffic_signs dependents
  -- ---------------------------------------------------------------------------
  IF v_has_reval_suggested_sign_type_id THEN
    EXECUTE '
      DELETE FROM "revalidation_decisions"
      WHERE "evidence_id" IN (SELECT id FROM _target_revalidation_evidence_ids)
         OR "suggested_sign_type_id" IN (SELECT id FROM _removed_sign_type_ids)
    ';
  ELSE
    DELETE FROM "revalidation_decisions"
    WHERE "evidence_id" IN (SELECT id FROM _target_revalidation_evidence_ids);
  END IF;

  DELETE FROM "revalidation_evidences"
  WHERE "id" IN (SELECT id FROM _target_revalidation_evidence_ids);

  DELETE FROM "revalidation_tasks"
  WHERE "id" IN (SELECT id FROM _target_revalidation_task_ids);

  DELETE FROM "navigation_sign_alerts"
  WHERE "verified_sign_id" IN (SELECT id FROM _target_verified_sign_ids);

  DELETE FROM "sign_lifecycle_events"
  WHERE "verified_sign_id" IN (SELECT id FROM _target_verified_sign_ids);

  DELETE FROM "verified_sign_history"
  WHERE "verified_sign_id" IN (SELECT id FROM _target_verified_sign_ids)
     OR "previous_sign_type_id" IN (SELECT id FROM _removed_sign_type_ids);

  DELETE FROM "verified_traffic_signs"
  WHERE "id" IN (SELECT id FROM _target_verified_sign_ids);

  -- ---------------------------------------------------------------------------
  -- 5. Delete new_sign_type_reports, recapture requests, reviews, consensus,
  --    candidate children, and unverified_sign_candidates
  -- ---------------------------------------------------------------------------
  IF to_regclass('public.new_sign_type_report_evidences') IS NOT NULL THEN
    DELETE FROM "new_sign_type_report_evidences"
    WHERE "report_id" IN (SELECT id FROM _target_new_sign_report_ids);
  END IF;

  IF to_regclass('public.candidate_recapture_requests') IS NOT NULL THEN
    IF v_has_recapture_new_report_id AND v_has_recapture_missing_report_id THEN
      EXECUTE '
        DELETE FROM "candidate_recapture_requests"
        WHERE "candidate_id" IN (SELECT id FROM _target_candidate_ids)
           OR "new_sign_type_report_id" IN (SELECT id FROM _target_new_sign_report_ids)
           OR "missing_type_report_id" IN (SELECT id FROM _target_new_sign_report_ids)
      ';
    ELSIF v_has_recapture_new_report_id THEN
      EXECUTE '
        DELETE FROM "candidate_recapture_requests"
        WHERE "candidate_id" IN (SELECT id FROM _target_candidate_ids)
           OR "new_sign_type_report_id" IN (SELECT id FROM _target_new_sign_report_ids)
      ';
    ELSIF v_has_recapture_missing_report_id THEN
      EXECUTE '
        DELETE FROM "candidate_recapture_requests"
        WHERE "candidate_id" IN (SELECT id FROM _target_candidate_ids)
           OR "missing_type_report_id" IN (SELECT id FROM _target_new_sign_report_ids)
      ';
    ELSE
      DELETE FROM "candidate_recapture_requests"
      WHERE "candidate_id" IN (SELECT id FROM _target_candidate_ids);
    END IF;
  END IF;

  IF to_regclass('public.new_sign_type_reports') IS NOT NULL THEN
    DELETE FROM "new_sign_type_reports"
    WHERE "id" IN (SELECT id FROM _target_new_sign_report_ids);
  END IF;

  DELETE FROM "review_flags"
  WHERE "review_id" IN (SELECT id FROM _target_candidate_review_ids);

  DELETE FROM "candidate_reviews"
  WHERE "id" IN (SELECT id FROM _target_candidate_review_ids);

  DELETE FROM "reviewer_reliability_history"
  WHERE "consensus_log_id" IN (SELECT id FROM _target_consensus_log_ids);

  DELETE FROM "consensus_logs"
  WHERE "id" IN (SELECT id FROM _target_consensus_log_ids);

  DELETE FROM "active_learning_selections"
  WHERE "candidate_id" IN (SELECT id FROM _target_candidate_ids);

  IF to_regclass('public.candidate_embeddings') IS NOT NULL THEN
    EXECUTE 'DELETE FROM "candidate_embeddings" WHERE "candidate_id" IN (SELECT id FROM _target_candidate_ids)';
  END IF;

  DELETE FROM "candidate_geo_estimations"
  WHERE "candidate_id" IN (SELECT id FROM _target_candidate_ids);

  DELETE FROM "candidate_detection_metadata"
  WHERE "candidate_id" IN (SELECT id FROM _target_candidate_ids);

  DELETE FROM "unverified_sign_candidates"
  WHERE "id" IN (SELECT id FROM _target_candidate_ids);

  IF to_regclass('public.reviewer_quest_claims') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'candidate_reviews' AND column_name = 'quest_claim_id'
    ) THEN
      UPDATE "candidate_reviews"
      SET "quest_claim_id" = NULL
      WHERE "quest_claim_id" IN (
        SELECT "id" FROM "reviewer_quest_claims"
        WHERE "target_id" IN (
          SELECT id FROM _target_candidate_ids
          UNION
          SELECT id FROM _target_revalidation_task_ids
        )
      );
    END IF;

    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'revalidation_decisions' AND column_name = 'quest_claim_id'
    ) THEN
      UPDATE "revalidation_decisions"
      SET "quest_claim_id" = NULL
      WHERE "quest_claim_id" IN (
        SELECT "id" FROM "reviewer_quest_claims"
        WHERE "target_id" IN (
          SELECT id FROM _target_candidate_ids
          UNION
          SELECT id FROM _target_revalidation_task_ids
        )
      );
    END IF;

    DELETE FROM "reviewer_quest_claims"
    WHERE "target_id" IN (
      SELECT id FROM _target_candidate_ids
      UNION
      SELECT id FROM _target_revalidation_task_ids
    );
  END IF;

  -- ---------------------------------------------------------------------------
  -- 6. Sweep any remaining orphaned rows in non-FK / strongly-typed polymorphic
  --    tables (e.g., if signs/candidates were already deleted earlier)
  -- ---------------------------------------------------------------------------
  IF to_regclass('public.reviewer_skipped_candidates') IS NOT NULL THEN
    DELETE FROM "reviewer_skipped_candidates" rsc
    WHERE NOT EXISTS (
      SELECT 1 FROM "unverified_sign_candidates" c WHERE c."id" = rsc."candidate_id"
    );
  END IF;

  IF to_regclass('public.sign_confirmations') IS NOT NULL THEN
    DELETE FROM "sign_confirmations" sc
    WHERE NOT EXISTS (
      SELECT 1 FROM "verified_traffic_signs" v WHERE v."id" = sc."sign_id"
    );
  END IF;

  IF to_regclass('public.reviewer_quest_claims') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'candidate_reviews' AND column_name = 'quest_claim_id'
    ) THEN
      UPDATE "candidate_reviews"
      SET "quest_claim_id" = NULL
      WHERE "quest_claim_id" IN (
        SELECT rqc."id" FROM "reviewer_quest_claims" rqc
        WHERE (
          rqc."target_type" = 'CANDIDATE_VALIDATION'
          AND NOT EXISTS (
            SELECT 1 FROM "unverified_sign_candidates" c WHERE c."id" = rqc."target_id"
          )
        ) OR (
          rqc."target_type" = 'REVALIDATION_TASK'
          AND NOT EXISTS (
            SELECT 1 FROM "revalidation_tasks" t WHERE t."id" = rqc."target_id"
          )
        )
      );
    END IF;

    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'revalidation_decisions' AND column_name = 'quest_claim_id'
    ) THEN
      UPDATE "revalidation_decisions"
      SET "quest_claim_id" = NULL
      WHERE "quest_claim_id" IN (
        SELECT rqc."id" FROM "reviewer_quest_claims" rqc
        WHERE (
          rqc."target_type" = 'CANDIDATE_VALIDATION'
          AND NOT EXISTS (
            SELECT 1 FROM "unverified_sign_candidates" c WHERE c."id" = rqc."target_id"
          )
        ) OR (
          rqc."target_type" = 'REVALIDATION_TASK'
          AND NOT EXISTS (
            SELECT 1 FROM "revalidation_tasks" t WHERE t."id" = rqc."target_id"
          )
        )
      );
    END IF;

    DELETE FROM "reviewer_quest_claims" rqc
    WHERE (
      rqc."target_type" = 'CANDIDATE_VALIDATION'
      AND NOT EXISTS (
        SELECT 1 FROM "unverified_sign_candidates" c WHERE c."id" = rqc."target_id"
      )
    ) OR (
      rqc."target_type" = 'REVALIDATION_TASK'
      AND NOT EXISTS (
        SELECT 1 FROM "revalidation_tasks" t WHERE t."id" = rqc."target_id"
      )
    );
  END IF;
END $$;
