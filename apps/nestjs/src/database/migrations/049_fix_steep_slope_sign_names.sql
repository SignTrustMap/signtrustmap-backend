-- =============================================================================
-- Migration 049: Align W.219 and W.220 steep slope sign names with 10% SVG icon
-- Preserves `slug` ('STEEP_DESCENT_5_PERCENT', 'STEEP_ASCENT_5_PERCENT') so
-- existing AI detector class labels continue resolving without interruption.
-- =============================================================================

UPDATE "traffic_sign_types"
SET "name_vi" = 'Dốc xuống nguy hiểm 10%',
    "name_en" = 'Steep descent 10 percent',
    "description" = CASE
      WHEN "description" IS NULL OR "description" LIKE '%5\%%' ESCAPE '\'
        THEN 'Biển báo Dốc xuống nguy hiểm 10% theo quy chuẩn QCVN 41:2019/BGTVT'
      ELSE "description"
    END,
    "shape" = 'TRIANGLE',
    "color_scheme" = 'RED_YELLOW',
    "updated_at" = now()
WHERE UPPER("sign_code") = 'W.219'
  AND (
    "name_vi" IS DISTINCT FROM 'Dốc xuống nguy hiểm 10%'
    OR "name_en" IS DISTINCT FROM 'Steep descent 10 percent'
    OR "description" IS NULL
    OR "description" LIKE '%5\%%' ESCAPE '\'
    OR "shape" IS DISTINCT FROM 'TRIANGLE'
    OR "color_scheme" IS DISTINCT FROM 'RED_YELLOW'
  );

UPDATE "traffic_sign_types"
SET "name_vi" = 'Dốc lên nguy hiểm 10%',
    "name_en" = 'Steep ascent 10 percent',
    "description" = CASE
      WHEN "description" IS NULL OR "description" LIKE '%5\%%' ESCAPE '\'
        THEN 'Biển báo Dốc lên nguy hiểm 10% theo quy chuẩn QCVN 41:2019/BGTVT'
      ELSE "description"
    END,
    "shape" = 'TRIANGLE',
    "color_scheme" = 'RED_YELLOW',
    "updated_at" = now()
WHERE UPPER("sign_code") = 'W.220'
  AND (
    "name_vi" IS DISTINCT FROM 'Dốc lên nguy hiểm 10%'
    OR "name_en" IS DISTINCT FROM 'Steep ascent 10 percent'
    OR "description" IS NULL
    OR "description" LIKE '%5\%%' ESCAPE '\'
    OR "shape" IS DISTINCT FROM 'TRIANGLE'
    OR "color_scheme" IS DISTINCT FROM 'RED_YELLOW'
  );

UPDATE "sign_type_ai_prompts" AS p
SET "prompt_text" = 'A Vietnamese traffic sign ''W.219'' meaning Steep descent 10 percent.'
FROM "traffic_sign_types" AS tst
WHERE p."sign_type_id" = tst."id"
  AND UPPER(tst."sign_code") = 'W.219'
  AND p."target_model" = 'CLIP'
  AND (
    p."prompt_text" LIKE '%5 percent%'
    OR p."prompt_text" LIKE '%5\%%' ESCAPE '\'
  );

UPDATE "sign_type_ai_prompts" AS p
SET "prompt_text" = 'A Vietnamese traffic sign ''W.220'' meaning Steep ascent 10 percent.'
FROM "traffic_sign_types" AS tst
WHERE p."sign_type_id" = tst."id"
  AND UPPER(tst."sign_code") = 'W.220'
  AND p."target_model" = 'CLIP'
  AND (
    p."prompt_text" LIKE '%5 percent%'
    OR p."prompt_text" LIKE '%5\%%' ESCAPE '\'
  );
