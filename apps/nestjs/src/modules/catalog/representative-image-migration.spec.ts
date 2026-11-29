import * as fs from 'fs';
import * as path from 'path';

describe('Representative sign image SQL migrations (042 & 055)', () => {
  const migrationsDir = path.resolve(
    __dirname,
    '../../../../../infra/postgres/migrations',
  );
  const file042 = path.join(migrationsDir, '042_update_representative_image_urls.sql');
  const file055 = path.join(migrationsDir, '055_fix_representative_image_urls.sql');

  const parseMappings = (sql: string): Map<string, string> => {
    const map = new Map<string, string>();
    const rowRegex = /\('([^']+)',\s*'([^']+)'\)/g;
    let match: RegExpExecArray | null;
    while ((match = rowRegex.exec(sql)) !== null) {
      const [, signCode, url] = match;
      expect(map.has(signCode)).toBe(false);
      map.set(signCode, url);
    }
    return map;
  };

  it.each([
    ['042_update_representative_image_urls.sql', file042],
    ['055_fix_representative_image_urls.sql', file055],
  ])('%s uses safe FK join, TRANSACTION wrapper, and exact sign_code -> URL alignment', (_name, filePath) => {
    const sql = fs.readFileSync(filePath, 'utf-8');

    expect(sql).toContain('BEGIN;');
    expect(sql).toContain('COMMIT;');
    expect(sql).toContain('WHERE sti."sign_type_id" = tst."id"');
    expect(sql).toContain(`AND sti."image_type" = 'REPRESENTATIVE'`);
    expect(sql).toContain('AND sti."image_url" IS DISTINCT FROM v."expected_url"');

    const mappings = parseMappings(sql);
    expect(mappings.size).toBeGreaterThanOrEqual(400);

    for (const [signCode, url] of mappings.entries()) {
      if (url.includes('/stm-catalog-images/representative/')) {
        // Every SVG representative URL MUST match its exact sign_code (guards against index-shift bug)
        expect(url).toBe(
          `https://s3.signmap.site/stm-catalog-images/representative/${signCode}.svg`,
        );
      } else {
        // Verified PNG fallbacks live in stm-sign-crops/representative/
        expect(url).toMatch(
          /^https:\/\/s3\.signmap\.site\/stm-sign-crops\/representative\/[A-Z0-9_.]+\.png$/,
        );
      }
    }

    // Spot-check previously shifted signs reported from ops.signmap.site/catalog
    expect(mappings.get('I.401')).toBe(
      'https://s3.signmap.site/stm-catalog-images/representative/I.401.svg',
    );
    expect(mappings.get('I.402')).toBe(
      'https://s3.signmap.site/stm-catalog-images/representative/I.402.svg',
    );
    expect(mappings.get('P.121')).toBe(
      'https://s3.signmap.site/stm-catalog-images/representative/P.121.svg',
    );
    expect(mappings.get('P.125')).toBe(
      'https://s3.signmap.site/stm-catalog-images/representative/P.125.svg',
    );
    expect(mappings.get('P.102')).toBe(
      'https://s3.signmap.site/stm-catalog-images/representative/P.102.svg',
    );
    expect(mappings.get('W.203b')).toBe(
      'https://s3.signmap.site/stm-catalog-images/representative/W.203b.svg',
    );
    expect(mappings.get('R.306-60')).toBe(
      'https://s3.signmap.site/stm-sign-crops/representative/MIN_SPEED_LIMIT_60.png',
    );
  });
});
