/**
 * Generalized normalization pipeline for Vietnamese road names.
 * Standardizes raw geocoding and OSM strings into canonical 2-tier road naming.
 */

const VIETNAMESE_ACCENT_REGEX =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

/**
 * Recognized Vietnamese transportation infrastructure classification prefixes.
 * Any name starting with these is recognized as already classified.
 */
const CLASSIFIER_PREFIX_REGEX =
  /^(Đường(\s+số)?|Phố|Đại lộ|Xa lộ|Cầu|Hầm|Quốc lộ|Tỉnh lộ|Vành đai|Hẻm|Ngõ|Ngách|Đoạn|Bến|Giao lộ|Nút giao)(\s+|$)/i;

/**
 * Directional/navigation noisy prefixes frequently added in OSM tags.
 */
const NOISE_PREFIX_REGEX =
  /^(Hướng đi|Lối vào|Lối ra|Đoạn qua|Đường dẫn vào|Đường nhánh)(\s+đường)?\s+/i;

/**
 * English road classification suffixes mapped to Vietnamese infrastructure prefixes.
 */
const SUFFIX_TO_PREFIX_MAP: Record<string, string> = {
  boulevard: 'Đại lộ',
  avenue: 'Đại lộ',
  street: 'Đường',
  road: 'Đường',
  bridge: 'Cầu',
  tunnel: 'Hầm',
  alley: 'Hẻm',
  lane: 'Ngõ',
};

/**
 * Formats any raw road name into canonical Vietnamese representation:
 * 1. Strips navigation/routing direction prefixes
 * 2. Translates English suffix patterns (<Name> Street -> Đường <Name>)
 * 3. Expands common abbreviations (Đ., QL, TL)
 * 4. Ensures consistent infrastructure prefixing (naked names become Đường <Name>)
 */
export function formatCanonicalRoadName(rawName: string | null | undefined): string | null {
  if (!rawName) return null;
  let name = rawName.trim();
  if (!name) return null;

  // 1. Strip navigation direction noise
  name = name.replace(NOISE_PREFIX_REGEX, '').trim();
  if (!name) return null;

  // 2. Translate English suffix-to-prefix (e.g. "Nguyen Huu Canh Street" -> "Đường Nguyen Huu Canh")
  const suffixMatch = name.match(/^(.*?)\s+(Boulevard|Avenue|Street|Road|Bridge|Tunnel|Alley|Lane)$/i);
  if (suffixMatch) {
    const [, base, suffix] = suffixMatch;
    const prefix = SUFFIX_TO_PREFIX_MAP[suffix.toLowerCase()] || 'Đường';
    name = `${prefix} ${base.trim()}`;
  }

  // Numbered road suffix translation (e.g. "Street No. 60" -> "Đường số 60")
  name = name.replace(/^(Street|Road)\s+No\.?\s*(\d+)/i, 'Đường số $2');

  // 3. Abbreviation expansions
  name = name.replace(/^Đ\.\s*/i, 'Đường ');
  name = name.replace(/^QL\.?\s*(\d+[A-Z]?)/i, 'Quốc lộ $1');
  name = name.replace(/^TL\.?\s*(\d+[A-Z]?)/i, 'Tỉnh lộ $1');

  // 4. Prefix standardization:
  // If not already starting with a recognized infrastructure classifier, prefix with "Đường "
  if (!CLASSIFIER_PREFIX_REGEX.test(name)) {
    name = `Đường ${name}`;
  }

  return name.trim();
}

/**
 * Common unaccented Vietnamese road-name tokens that cannot appear unaccented
 * in proper Vietnamese spelling (indicates ASCII-stripped/dirty geocoding data).
 */
const STRIPPED_VIETNAMESE_TOKEN_REGEX =
  /\b(Nguyen|Huu|Dinh|Phung|Tien|Hoang|Truong|Tat|Chinh|Duong|Huynh|Dang|Buu|Nghia|Phuoc|Quoc|Viet|Kiet|Giap|Chieu|Khai|Duan|Canh|Loi|Hue|Tho|Cong|Thap|Binh|Thong|Nhat|Hanh|Vuong|Trong|Hop|Chanh|Khanh|Thinh|Hau|Tuan|Thi|Thu|Phuong|Cuong|Luong|Thien|Hiep)\b/i;

/**
 * General linguistic check for valid Vietnamese road names.
 * Rejects untranslated English road keywords and ASCII-stripped Vietnamese names,
 * while permitting valid diacritic-free Vietnamese names (e.g. "Quang Trung",
 * "Phan Chu Trinh"), foreign-origin HCMC street names (e.g. "Pasteur", "Calmette"),
 * and alphanumeric zone codes (e.g. "A", "D1", "D2A", "CN1", "GS 01", "Số 70 - CL").
 */
export function isCleanVietnameseRoadName(roadName: string | null | undefined): boolean {
  if (!roadName) return false;
  const trimmed = roadName.trim();
  if (!trimmed) return false;

  // Untranslated English road keywords indicate dirty untranslated data
  if (/\b(Street|Road|Boulevard|Avenue|Bridge|Tunnel|Lane|Alley)\b/i.test(trimmed)) {
    return false;
  }

  // Strip classifier prefix to inspect core road name
  const core = trimmed.replace(CLASSIFIER_PREFIX_REGEX, '').trim();

  // Alphanumeric zoned / numbered roads (e.g. "Số 60", "1A", "N2", "D1", "D2A", "CN13", "A", "GS 01", "Số 70 - CL")
  const isAlphanumericCode =
    /^((số\s+)?\d+[a-zA-Z]?(\s*[-/]\s*[a-zA-Z0-9]+)?|[a-zA-Z]{1,3}(\s*\d+[a-zA-Z]?)?(\s*[-/]\s*[a-zA-Z0-9]+)?)$/i.test(
      core,
    );

  if (/[a-zA-Z]/.test(core) && !isAlphanumericCode && !VIETNAMESE_ACCENT_REGEX.test(core)) {
    // Reject unaccented names containing clearly diacritic-stripped Vietnamese syllables
    return !STRIPPED_VIETNAMESE_TOKEN_REGEX.test(core);
  }

  return true;
}
