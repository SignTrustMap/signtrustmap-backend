import * as fs from 'fs';
import * as path from 'path';

describe('Steep slope sign name SQL migrations (049 & 067)', () => {
  const infraMigration = path.resolve(
    __dirname,
    '../../../../../infra/postgres/migrations/067_fix_steep_slope_sign_names.sql',
  );
  const nestMigration = path.resolve(
    __dirname,
    '../../database/migrations/049_fix_steep_slope_sign_names.sql',
  );

  it.each([
    ['infra/postgres/migrations/067_fix_steep_slope_sign_names.sql', infraMigration],
    ['apps/nestjs/src/database/migrations/049_fix_steep_slope_sign_names.sql', nestMigration],
  ])('%s updates W.219 and W.220 names and CLIP prompts to 10%% while preserving slugs', (_label, filePath) => {
    const sql = fs.readFileSync(filePath, 'utf-8');

    // migrate.sh wraps 061+ migrations in an outer transaction
    expect(sql).not.toMatch(/^\s*BEGIN\s*;/m);
    expect(sql).not.toMatch(/^\s*COMMIT\s*;/m);

    // Updates W.219 (steep descent) and W.220 (steep ascent) to 10%
    expect(sql).toContain(`"name_vi" = 'Dốc xuống nguy hiểm 10%'`);
    expect(sql).toContain(`"name_en" = 'Steep descent 10 percent'`);
    expect(sql).toContain(`UPPER("sign_code") = 'W.219'`);

    expect(sql).toContain(`"name_vi" = 'Dốc lên nguy hiểm 10%'`);
    expect(sql).toContain(`"name_en" = 'Steep ascent 10 percent'`);
    expect(sql).toContain(`UPPER("sign_code") = 'W.220'`);

    // Updates CLIP prompts
    expect(sql).toContain(`'A Vietnamese traffic sign ''W.219'' meaning Steep descent 10 percent.'`);
    expect(sql).toContain(`'A Vietnamese traffic sign ''W.220'' meaning Steep ascent 10 percent.'`);

    // Must NOT mutate slug column so trained YOLO class labels continue resolving
    expect(sql).not.toMatch(/SET[\s\S]*?"slug"\s*=/i);
  });
});
