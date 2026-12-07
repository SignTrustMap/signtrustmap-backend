#!/usr/bin/env node
/**
 * Import latest OpenStreetMap road network for Ho Chi Minh City into PostGIS `osm_roads`
 * and optionally backfill `verified_traffic_signs.road_name` & `display_address`.
 *
 * Zero external OSM tools required (pure Node.js PBF parser + `pg` from workspace).
 *
 * Default source: BBBike Saigon extract (updated weekly, ~15 MB):
 *   https://download.bbbike.org/osm/bbbike/Saigon/Saigon.osm.pbf
 *
 * Usage:
 *   node scripts/import_hcmc_osm_roads.mjs                          # download latest Saigon.osm.pbf, import to DB, backfill NULL road_names
 *   node scripts/import_hcmc_osm_roads.mjs --pbf ../pmtiles/Saigon.osm.pbf
 *   node scripts/import_hcmc_osm_roads.mjs --pbf vietnam-latest.osm.pbf --bbox 106.35,10.35,107.05,11.17
 *   node scripts/import_hcmc_osm_roads.mjs --sql-out ../pmtiles/hcmc_osm_roads.sql --dry-run
 *   node scripts/import_hcmc_osm_roads.mjs --backfill-all           # also refresh existing non-null road_names
 *   node scripts/import_hcmc_osm_roads.mjs --no-backfill            # only replace osm_roads
 *
 * Environment:
 *   DATABASE_URL or POSTGRES_HOST / POSTGRES_PORT / POSTGRES_USER / POSTGRES_PASSWORD / POSTGRES_DB
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_PBF_URL = 'https://download.bbbike.org/osm/bbbike/Saigon/Saigon.osm.pbf';

const ALLOWED_HIGHWAYS = new Set([
  'motorway',
  'motorway_link',
  'trunk',
  'trunk_link',
  'primary',
  'primary_link',
  'secondary',
  'secondary_link',
  'tertiary',
  'tertiary_link',
  'unclassified',
  'residential',
  'living_street',
  'service',
  'road',
  'pedestrian',
  'track',
  'footway',
  'cycleway',
  'path',
  'bridleway',
  'steps',
]);

// --- Canonical road name formatting (mirrors apps/nestjs/src/modules/spatial-admin/domain/road-name-formatter.ts) ---
const VIETNAMESE_ACCENT_REGEX =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const CLASSIFIER_PREFIX_REGEX =
  /^(Đường(\s+số)?|Phố|Đại lộ|Xa lộ|Cầu|Hầm|Quốc lộ|Tỉnh lộ|Vành đai|Hẻm|Ngõ|Ngách|Đoạn|Bến|Giao lộ|Nút giao)(\s+|$)/i;
const NOISE_PREFIX_REGEX =
  /^(Hướng đi|Lối vào|Lối ra|Đoạn qua|Đường dẫn vào|Đường nhánh)(\s+đường)?\s+/i;
const SUFFIX_TO_PREFIX_MAP = {
  boulevard: 'Đại lộ',
  avenue: 'Đại lộ',
  street: 'Đường',
  road: 'Đường',
  bridge: 'Cầu',
  tunnel: 'Hầm',
  alley: 'Hẻm',
  lane: 'Ngõ',
};

function formatCanonicalRoadName(rawName) {
  if (!rawName) return null;
  let name = rawName.trim();
  if (!name) return null;
  name = name.replace(NOISE_PREFIX_REGEX, '').trim();
  if (!name) return null;
  const suffixMatch = name.match(
    /^(.*?)\s+(Boulevard|Avenue|Street|Road|Bridge|Tunnel|Alley|Lane)$/i,
  );
  if (suffixMatch) {
    const [, base, suffix] = suffixMatch;
    const prefix = SUFFIX_TO_PREFIX_MAP[suffix.toLowerCase()] || 'Đường';
    name = `${prefix} ${base.trim()}`;
  }
  name = name.replace(/^(Street|Road)\s+No\.?\s*(\d+)/i, 'Đường số $2');
  name = name.replace(/^Đ\.\s*/i, 'Đường ');
  name = name.replace(/^QL\.?\s*(\d+[A-Z]?)/i, 'Quốc lộ $1');
  name = name.replace(/^TL\.?\s*(\d+[A-Z]?)/i, 'Tỉnh lộ $1');
  if (!CLASSIFIER_PREFIX_REGEX.test(name)) {
    name = `Đường ${name}`;
  }
  return name.trim();
}

const STRIPPED_VIETNAMESE_TOKEN_REGEX =
  /\b(Nguyen|Huu|Dinh|Phung|Tien|Hoang|Truong|Tat|Chinh|Duong|Huynh|Dang|Buu|Nghia|Phuoc|Quoc|Viet|Kiet|Giap|Chieu|Khai|Duan|Canh|Loi|Hue|Tho|Cong|Thap|Binh|Thong|Nhat|Hanh|Vuong|Trong|Hop|Chanh|Khanh|Thinh|Hau|Tuan|Thi|Thu|Phuong|Cuong|Luong|Thien|Hiep)\b/i;

function isCleanVietnameseRoadName(roadName) {
  if (!roadName) return false;
  const trimmed = roadName.trim();
  if (!trimmed) return false;
  if (/\b(Street|Road|Boulevard|Avenue|Bridge|Tunnel|Lane|Alley)\b/i.test(trimmed)) {
    return false;
  }
  const core = trimmed.replace(CLASSIFIER_PREFIX_REGEX, '').trim();
  const isAlphanumericCode =
    /^((số\s+)?\d+[a-zA-Z]?(\s*[-/]\s*[a-zA-Z0-9]+)?|[a-zA-Z]{1,3}(\s*\d+[a-zA-Z]?)?(\s*[-/]\s*[a-zA-Z0-9]+)?)$/i.test(
      core,
    );
  if (/[a-zA-Z]/.test(core) && !isAlphanumericCode && !VIETNAMESE_ACCENT_REGEX.test(core)) {
    return !STRIPPED_VIETNAMESE_TOKEN_REGEX.test(core);
  }
  return true;
}

function resolveCleanRoadName(name) {
  if (!name) return null;
  const canonical = formatCanonicalRoadName(name);
  if (canonical && isCleanVietnameseRoadName(canonical)) {
    return canonical;
  }
  return null;
}

// --- CLI args ---
function parseArgs(argv) {
  const opts = {
    pbf: null,
    url: DEFAULT_PBF_URL,
    bbox: null,
    sqlOut: null,
    dryRun: false,
    backfill: true,
    backfillAll: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pbf') opts.pbf = argv[++i];
    else if (a === '--url') opts.url = argv[++i];
    else if (a === '--bbox') {
      const parts = argv[++i].split(',').map(Number);
      if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
        throw new Error('--bbox must be west,south,east,north');
      }
      opts.bbox = { west: parts[0], south: parts[1], east: parts[2], north: parts[3] };
    } else if (a === '--sql-out') opts.sqlOut = argv[++i];
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--no-backfill') opts.backfill = false;
    else if (a === '--backfill-all') {
      opts.backfill = true;
      opts.backfillAll = true;
    } else if (a === '--help' || a === '-h') {
      console.log(`Usage: node scripts/import_hcmc_osm_roads.mjs [options]
  --pbf <path>       Use local .osm.pbf file instead of downloading
  --url <url>        Custom PBF URL (default: ${DEFAULT_PBF_URL})
  --bbox w,s,e,n     Filter roads to bounding box
  --sql-out <path>   Write standalone PostgreSQL SQL file (COPY + backfill)
  --dry-run          Parse and report stats without connecting to PostgreSQL
  --no-backfill      Only replace osm_roads; skip verified_traffic_signs backfill
  --backfill-all     Re-resolve road_name for ALL verified_traffic_signs (not just NULL)`);
      process.exit(0);
    }
  }
  return opts;
}

// --- Zero-dependency OSM PBF Parser ---
function readVarint(buf, s) {
  let result = 0n;
  let shift = 0n;
  while (s.pos < s.end) {
    const b = BigInt(buf[s.pos++]);
    result |= (b & 0x7fn) << shift;
    if ((b & 0x80n) === 0n) return result;
    shift += 7n;
  }
  return result;
}

function readVarintNum(buf, s) {
  let result = 0;
  let shift = 0;
  while (s.pos < s.end) {
    const b = buf[s.pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return result >>> 0;
    shift += 7;
  }
  return result >>> 0;
}

function zigzag(n) {
  return (n >> 1n) ^ -(n & 1n);
}

function skipField(buf, s, wt) {
  if (wt === 0) {
    readVarint(buf, s);
  } else if (wt === 1) {
    s.pos += 8;
  } else if (wt === 2) {
    const len = readVarintNum(buf, s);
    s.pos += len;
  } else if (wt === 5) {
    s.pos += 4;
  } else {
    throw new Error(`Unknown protobuf wireType: ${wt}`);
  }
}

function parseBlobHeader(buf) {
  const s = { pos: 0, end: buf.length };
  let type = '';
  let datasize = 0;
  while (s.pos < s.end) {
    const tag = readVarintNum(buf, s);
    const fn = tag >> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      const len = readVarintNum(buf, s);
      type = buf.subarray(s.pos, s.pos + len).toString('utf8');
      s.pos += len;
    } else if (fn === 3 && wt === 0) {
      datasize = readVarintNum(buf, s);
    } else {
      skipField(buf, s, wt);
    }
  }
  return { type, datasize };
}

function parseBlob(buf) {
  const s = { pos: 0, end: buf.length };
  while (s.pos < s.end) {
    const tag = readVarintNum(buf, s);
    const fn = tag >> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      const len = readVarintNum(buf, s);
      return buf.subarray(s.pos, s.pos + len);
    } else if (fn === 3 && wt === 2) {
      const len = readVarintNum(buf, s);
      return zlib.inflateSync(buf.subarray(s.pos, s.pos + len));
    } else {
      skipField(buf, s, wt);
    }
  }
  throw new Error('Unsupported PBF Blob compression');
}

function parseHeaderBBox(buf) {
  const s = { pos: 0, end: buf.length };
  let west = 0, east = 0, north = 0, south = 0;
  while (s.pos < s.end) {
    const tag = readVarintNum(buf, s);
    const fn = tag >> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      const len = readVarintNum(buf, s);
      const bs = { pos: s.pos, end: s.pos + len };
      while (bs.pos < bs.end) {
        const bt = readVarintNum(buf, bs);
        const bfn = bt >> 3;
        const bwt = bt & 7;
        if (bwt === 0 && bfn >= 1 && bfn <= 4) {
          const v = Number(zigzag(readVarint(buf, bs))) / 1e9;
          if (bfn === 1) west = v;
          else if (bfn === 2) east = v;
          else if (bfn === 3) north = v;
          else if (bfn === 4) south = v;
        } else {
          skipField(buf, bs, bwt);
        }
      }
      s.pos += len;
    } else {
      skipField(buf, s, wt);
    }
  }
  return { west, south, east, north };
}

function parseOsmRoadsFromPbf(filePath, filterBbox) {
  const fd = fs.openSync(filePath, 'r');
  const fileSize = fs.fstatSync(fd).size;
  let offset = 0;

  const nodeLon = new Map();
  const nodeLat = new Map();
  const rawWays = [];
  let headerBbox = null;

  const lenBuf = Buffer.alloc(4);
  while (offset < fileSize) {
    fs.readSync(fd, lenBuf, 0, 4, offset);
    offset += 4;
    const hdrLen = lenBuf.readUInt32BE(0);
    const hdrBuf = Buffer.alloc(hdrLen);
    fs.readSync(fd, hdrBuf, 0, hdrLen, offset);
    offset += hdrLen;
    const { type, datasize } = parseBlobHeader(hdrBuf);
    const blobBuf = Buffer.alloc(datasize);
    fs.readSync(fd, blobBuf, 0, datasize, offset);
    offset += datasize;

    const payload = parseBlob(blobBuf);
    if (type === 'OSMHeader') {
      headerBbox = parseHeaderBBox(payload);
    } else if (type === 'OSMData') {
      parsePrimitiveBlock(payload, nodeLon, nodeLat, rawWays, filterBbox);
    }
  }
  fs.closeSync(fd);

  const roads = [];
  for (const w of rawWays) {
    const coords = [];
    for (const ref of w.refs) {
      const lon = nodeLon.get(ref);
      const lat = nodeLat.get(ref);
      if (lon !== undefined && lat !== undefined) {
        coords.push([lon, lat]);
      }
    }
    if (coords.length < 2) continue;
    if (filterBbox) {
      const inBox = coords.some(
        ([x, y]) =>
          x >= filterBbox.west &&
          x <= filterBbox.east &&
          y >= filterBbox.south &&
          y <= filterBbox.north,
      );
      if (!inBox) continue;
    }
    roads.push({
      osmId: w.id,
      name: w.name.slice(0, 255),
      ref: w.ref ? w.ref.slice(0, 50) : null,
      highway: w.highway.slice(0, 50),
      coords,
    });
  }

  return { headerBbox, totalNodes: nodeLon.size, roads };
}

function parsePrimitiveBlock(buf, nodeLon, nodeLat, rawWays, filterBbox) {
  const s = { pos: 0, end: buf.length };
  const strings = [];
  const groups = [];
  let granularity = 100n;
  let latOffset = 0n;
  let lonOffset = 0n;

  while (s.pos < s.end) {
    const tag = readVarintNum(buf, s);
    const fn = tag >> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      const len = readVarintNum(buf, s);
      const ss = { pos: s.pos, end: s.pos + len };
      while (ss.pos < ss.end) {
        const st = readVarintNum(buf, ss);
        if ((st >> 3) === 1 && (st & 7) === 2) {
          const slen = readVarintNum(buf, ss);
          strings.push(buf.subarray(ss.pos, ss.pos + slen).toString('utf8'));
          ss.pos += slen;
        } else {
          skipField(buf, ss, st & 7);
        }
      }
      s.pos += len;
    } else if (fn === 2 && wt === 2) {
      const len = readVarintNum(buf, s);
      groups.push(buf.subarray(s.pos, s.pos + len));
      s.pos += len;
    } else if (fn === 17 && wt === 0) {
      granularity = BigInt(readVarintNum(buf, s));
    } else if (fn === 19 && wt === 0) {
      latOffset = readVarint(buf, s);
    } else if (fn === 20 && wt === 0) {
      lonOffset = readVarint(buf, s);
    } else {
      skipField(buf, s, wt);
    }
  }

  for (const gbuf of groups) {
    const gs = { pos: 0, end: gbuf.length };
    while (gs.pos < gs.end) {
      const tag = readVarintNum(gbuf, gs);
      const fn = tag >> 3;
      const wt = tag & 7;
      if (fn === 2 && wt === 2) {
        const len = readVarintNum(gbuf, gs);
        parseDenseNodes(
          gbuf.subarray(gs.pos, gs.pos + len),
          granularity,
          latOffset,
          lonOffset,
          nodeLon,
          nodeLat,
          filterBbox,
        );
        gs.pos += len;
      } else if (fn === 3 && wt === 2) {
        const len = readVarintNum(gbuf, gs);
        const way = parseWay(gbuf.subarray(gs.pos, gs.pos + len), strings);
        if (way) rawWays.push(way);
        gs.pos += len;
      } else {
        skipField(gbuf, gs, wt);
      }
    }
  }
}

function parseDenseNodes(buf, granularity, latOffset, lonOffset, nodeLon, nodeLat, filterBbox) {
  const s = { pos: 0, end: buf.length };
  let idBuf = null, latBuf = null, lonBuf = null;
  while (s.pos < s.end) {
    const tag = readVarintNum(buf, s);
    const fn = tag >> 3;
    const wt = tag & 7;
    if (wt === 2 && (fn === 1 || fn === 8 || fn === 9)) {
      const len = readVarintNum(buf, s);
      const sub = buf.subarray(s.pos, s.pos + len);
      if (fn === 1) idBuf = sub;
      else if (fn === 8) latBuf = sub;
      else lonBuf = sub;
      s.pos += len;
    } else {
      skipField(buf, s, wt);
    }
  }
  if (!idBuf || !latBuf || !lonBuf) return;

  const is = { pos: 0, end: idBuf.length };
  const las = { pos: 0, end: latBuf.length };
  const los = { pos: 0, end: lonBuf.length };
  let id = 0n, lat = 0n, lon = 0n;
  const pad = 0.02;
  while (is.pos < is.end) {
    id += zigzag(readVarint(idBuf, is));
    lat += zigzag(readVarint(latBuf, las));
    lon += zigzag(readVarint(lonBuf, los));
    const latDeg = Number(latOffset + granularity * lat) * 1e-9;
    const lonDeg = Number(lonOffset + granularity * lon) * 1e-9;
    if (
      filterBbox &&
      (lonDeg < filterBbox.west - pad ||
        lonDeg > filterBbox.east + pad ||
        latDeg < filterBbox.south - pad ||
        latDeg > filterBbox.north + pad)
    ) {
      continue;
    }
    const idNum = Number(id);
    nodeLat.set(idNum, latDeg);
    nodeLon.set(idNum, lonDeg);
  }
}

function parseWay(buf, strings) {
  const s = { pos: 0, end: buf.length };
  let id = 0n;
  const keys = [];
  const vals = [];
  const refs = [];
  while (s.pos < s.end) {
    const tag = readVarintNum(buf, s);
    const fn = tag >> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 0) {
      id = readVarint(buf, s);
    } else if (fn === 2 && wt === 2) {
      const len = readVarintNum(buf, s);
      const ps = { pos: s.pos, end: s.pos + len };
      while (ps.pos < ps.end) keys.push(readVarintNum(buf, ps));
      s.pos += len;
    } else if (fn === 3 && wt === 2) {
      const len = readVarintNum(buf, s);
      const ps = { pos: s.pos, end: s.pos + len };
      while (ps.pos < ps.end) vals.push(readVarintNum(buf, ps));
      s.pos += len;
    } else if (fn === 8 && wt === 2) {
      const len = readVarintNum(buf, s);
      const ps = { pos: s.pos, end: s.pos + len };
      let ref = 0n;
      while (ps.pos < ps.end) {
        ref += zigzag(readVarint(buf, ps));
        refs.push(Number(ref));
      }
      s.pos += len;
    } else {
      skipField(buf, s, wt);
    }
  }

  let highway = null;
  let name = null;
  let nameVi = null;
  let refTag = null;
  for (let i = 0; i < keys.length; i++) {
    const k = strings[keys[i]];
    if (k === 'highway') highway = strings[vals[i]];
    else if (k === 'name') name = strings[vals[i]];
    else if (k === 'name:vi') nameVi = strings[vals[i]];
    else if (k === 'ref') refTag = strings[vals[i]];
  }

  if (!highway || !ALLOWED_HIGHWAYS.has(highway)) return null;
  const finalName = (nameVi && nameVi.trim()) || (name && name.trim()) || null;
  if (!finalName || refs.length < 2) return null;
  return { id: Number(id), highway, name: finalName, ref: refTag?.trim() || null, refs };
}

function coordsToWkt(coords) {
  return `LINESTRING(${coords.map(([x, y]) => `${x.toFixed(7)} ${y.toFixed(7)}`).join(',')})`;
}

function escapeCopyField(val) {
  if (val === null || val === undefined) return '\\N';
  return String(val)
    .replace(/\\/g, '\\\\')
    .replace(/\t/g, '\\t')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
}

function writeSqlDump(sqlOutPath, roads, backfillAll) {
  const outDir = path.dirname(path.resolve(sqlOutPath));
  fs.mkdirSync(outDir, { recursive: true });
  const ws = fs.createWriteStream(sqlOutPath, { encoding: 'utf8' });
  ws.write(`-- Generated by scripts/import_hcmc_osm_roads.mjs on ${new Date().toISOString()}\n`);
  ws.write(`-- Roads: ${roads.length}\n`);
  ws.write(`BEGIN;\n`);
  ws.write(`TRUNCATE TABLE osm_roads RESTART IDENTITY;\n`);
  ws.write(`COPY osm_roads (osm_id, name, ref, highway, geometry) FROM stdin;\n`);
  for (const r of roads) {
    const ewkt = `SRID=4326;${coordsToWkt(r.coords)}`;
    ws.write(
      `${r.osmId}\t${escapeCopyField(r.name)}\t${escapeCopyField(r.ref)}\t${escapeCopyField(r.highway)}\t${ewkt}\n`,
    );
  }
  ws.write(`\\.\n`);
  ws.write(`ANALYZE osm_roads;\n`);
  ws.write(`-- Reset display_address on signs missing road_name so SpatialAdminBackfillService (or SQL below) re-resolves them\n`);
  if (backfillAll) {
    ws.write(`UPDATE verified_traffic_signs SET road_name = NULL, display_address = NULL WHERE location IS NOT NULL;\n`);
  } else {
    ws.write(`UPDATE verified_traffic_signs SET display_address = NULL WHERE location IS NOT NULL AND road_name IS NULL;\n`);
  }
  ws.write(`COMMIT;\n`);
  return new Promise((resolve, reject) => {
    ws.on('finish', resolve);
    ws.on('error', reject);
    ws.end();
  });
}

async function downloadPbf(url) {
  const tmpPath = path.join(os.tmpdir(), `hcmc_osm_${Date.now()}.osm.pbf`);
  console.log(`Downloading ${url} ...`);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Download failed: ${res.status} ${res.statusText}`);
  }
  const arrayBuf = await res.arrayBuffer();
  fs.writeFileSync(tmpPath, Buffer.from(arrayBuf));
  console.log(`Downloaded ${(arrayBuf.byteLength / (1024 * 1024)).toFixed(2)} MB -> ${tmpPath}`);
  return tmpPath;
}

function loadPgClient() {
  const require = createRequire(import.meta.url);
  const searchPaths = [
    __dirname,
    path.resolve(__dirname, '..'),
    path.resolve(__dirname, '..', 'apps', 'nestjs'),
  ];
  const pgPath = require.resolve('pg', { paths: searchPaths });
  const { Client } = require(pgPath);
  return new Client({
    connectionString:
      process.env.DATABASE_URL ||
      `postgresql://${process.env.POSTGRES_USER || 'stm_user'}:${
        process.env.POSTGRES_PASSWORD || 'stm_password'
      }@${process.env.POSTGRES_HOST || 'localhost'}:${process.env.POSTGRES_PORT || '5432'}/${
        process.env.POSTGRES_DB || 'signtrustmap'
      }`,
  });
}

async function importToDatabase(roads, { backfill, backfillAll }) {
  const client = loadPgClient();
  await client.connect();
  console.log('Connected to PostgreSQL.');

  try {
    await client.query('BEGIN');
    await client.query('TRUNCATE TABLE osm_roads RESTART IDENTITY');

    const BATCH_SIZE = 500;
    for (let i = 0; i < roads.length; i += BATCH_SIZE) {
      const batch = roads.slice(i, i + BATCH_SIZE);
      const values = [];
      const placeholders = batch.map((r, idx) => {
        const base = idx * 5;
        values.push(r.osmId, r.name, r.ref, r.highway, coordsToWkt(r.coords));
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, ST_GeomFromText($${base + 5}, 4326))`;
      });
      await client.query(
        `INSERT INTO osm_roads (osm_id, name, ref, highway, geometry) VALUES ${placeholders.join(',')}`,
        values,
      );
      if ((i + batch.length) % 10000 === 0 || i + batch.length === roads.length) {
        console.log(`Inserted ${i + batch.length} / ${roads.length} roads...`);
      }
    }

    await client.query('COMMIT');
    await client.query('ANALYZE osm_roads');
    console.log(`Successfully replaced osm_roads with ${roads.length} HCMC OSM roads.`);

    if (backfill) {
      await backfillVerifiedSigns(client, backfillAll);
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

async function backfillVerifiedSigns(client, backfillAll) {
  const whereClause = backfillAll
    ? 'v.location IS NOT NULL'
    : 'v.location IS NOT NULL AND (v.road_name IS NULL OR v.display_address IS NULL)';

  const { rows: signs } = await client.query(`
    SELECT
      v.id,
      ST_X(v.location::geometry) AS lon,
      ST_Y(v.location::geometry) AS lat,
      c.name AS commune_name,
      p.name AS province_name
    FROM verified_traffic_signs v
    LEFT JOIN admin_communes c ON c.code = v.commune_code
    LEFT JOIN admin_provinces p ON p.code = c.province_code
    WHERE ${whereClause}
  `);

  console.log(`Backfilling ${signs.length} verified_traffic_signs...`);
  let updated = 0;
  for (const s of signs) {
    const { rows: nearby } = await client.query(
      `SELECT name
       FROM osm_roads
       WHERE ST_DWithin(geometry, ST_SetSRID(ST_Point($1, $2), 4326), 0.002)
       ORDER BY geometry <-> ST_SetSRID(ST_Point($1, $2), 4326)
       LIMIT 8`,
      [Number(s.lon), Number(s.lat)],
    );

    let roadName = null;
    for (const r of nearby) {
      const clean = resolveCleanRoadName(r.name);
      if (clean) {
        roadName = clean;
        break;
      }
    }

    if (!roadName && !backfillAll) continue;

    const parts = [];
    if (roadName) parts.push(roadName);
    if (s.commune_name) parts.push(s.commune_name.trim());
    if (s.province_name) parts.push(s.province_name.trim());
    const displayAddress = parts.length > 0 ? parts.join(', ') : null;

    await client.query(
      `UPDATE verified_traffic_signs
       SET road_name = $1,
           display_address = COALESCE($2, display_address),
           updated_at = NOW()
       WHERE id = $3`,
      [roadName, displayAddress, s.id],
    );
    updated++;
  }
  console.log(`Backfilled ${updated} / ${signs.length} verified signs with canonical road names.`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let pbfPath = opts.pbf;
  let downloadedTmp = false;

  if (!pbfPath) {
    pbfPath = await downloadPbf(opts.url);
    downloadedTmp = true;
  }

  try {
    const t0 = Date.now();
    const { headerBbox, totalNodes, roads } = parseOsmRoadsFromPbf(pbfPath, opts.bbox);
    const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);

    const byHighway = {};
    for (const r of roads) {
      byHighway[r.highway] = (byHighway[r.highway] || 0) + 1;
    }

    console.log(`Parsed ${pbfPath} in ${elapsedSec}s`);
    console.log('PBF Header BBox:', headerBbox);
    console.log(`Nodes: ${totalNodes}, Named road ways: ${roads.length}`);
    console.log('Highway breakdown:', byHighway);

    if (opts.sqlOut) {
      await writeSqlDump(opts.sqlOut, roads, opts.backfillAll);
      const sizeMb = (fs.statSync(opts.sqlOut).size / (1024 * 1024)).toFixed(2);
      console.log(`Wrote standalone SQL file: ${opts.sqlOut} (${sizeMb} MB)`);
    }

    if (!opts.dryRun) {
      await importToDatabase(roads, {
        backfill: opts.backfill,
        backfillAll: opts.backfillAll,
      });
    } else {
      console.log('Dry run complete (no database changes made).');
    }
  } finally {
    if (downloadedTmp && pbfPath && fs.existsSync(pbfPath)) {
      fs.unlinkSync(pbfPath);
    }
  }
}

main().catch((err) => {
  console.error('Import failed:', err);
  process.exit(1);
});
