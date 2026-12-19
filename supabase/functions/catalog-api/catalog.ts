/**
 * Catalog loading and query helpers for the read-only GlobalRadio API.
 *
 * Data source is the existing public catalog (index.json + per-country station
 * shards) already used by the web app. This module is intentionally isolated so
 * it does not affect existing app behavior.
 */

export type RawCity = [string, string, number, number, number];

export interface CatalogCity {
  /** Stable city identity for this catalog build: row index in index.json. */
  id: number;
  name: string;
  countryCode: string;
  lat: number;
  lon: number;
  stationCount: number;
}

export interface CatalogStation {
  name: string;
  url: string;
}

export interface CatalogData {
  cities: CatalogCity[];
  byId: Map<number, CatalogCity>;
  stationsByCountry: Map<string, Map<string, CatalogStation[]>>;
}

export interface CityResultItem {
  id: number;
  name: string;
  countryCode: string;
  lat: number;
  lon: number;
  stationCount: number;
}

export interface ClusterItem {
  id: string;
  type: 'cluster';
  lat: number;
  lon: number;
  cityCount: number;
  stationCount: number;
  bounds: { west: number; south: number; east: number; north: number };
  sampleCityIds: number[];
}

export interface CitiesApiResult {
  data: Array<CityResultItem | ClusterItem>;
  page: { cursor: number | null; nextCursor: string | null; limit: number };
  meta: {
    bbox: [number, number, number, number];
    zoom: number;
    mode: 'items' | 'clusters';
    totalMatched: number;
  };
}

export interface StationsPage {
  items: CatalogStation[];
  page: { cursor: number | null; nextCursor: string | null; limit: number };
  meta: { cityId: number; total: number };
}

export const DEFAULT_DATA_BASE_URL = 'https://radio.vellur.in/data';
export const DEFAULT_LIMIT = 200;
export const MAX_LIMIT = 500;
export const DEFAULT_STATION_LIMIT = 200;
export const MAX_STATION_LIMIT = 500;

export function parseCatalogIndex(raw: unknown): CatalogCity[] {
  if (!Array.isArray(raw)) {
    throw new Error('index.json must be an array');
  }
  const cities: CatalogCity[] = [];
  for (let i = 0; i < raw.length; i++) {
    const row = raw[i];
    if (!Array.isArray(row) || row.length < 5) {
      throw new Error(`index.json row ${i} is malformed`);
    }
    const [name, countryCode, lat, lon, stationCount] = row as unknown[];
    if (typeof name !== 'string' || !name.trim()) {
      throw new Error(`index.json row ${i} has invalid name`);
    }
    if (typeof countryCode !== 'string' || !/^[A-Za-z0-9]{1,6}$/.test(countryCode.trim())) {
      throw new Error(`index.json row ${i} has invalid country code`);
    }
    if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) {
      throw new Error(`index.json row ${i} has invalid latitude`);
    }
    if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) {
      throw new Error(`index.json row ${i} has invalid longitude`);
    }
    if (typeof stationCount !== 'number' || !Number.isFinite(stationCount) || stationCount < 0) {
      throw new Error(`index.json row ${i} has invalid stationCount`);
    }
    cities.push({
      id: i,
      name: name.trim(),
      countryCode: countryCode.trim().toUpperCase(),
      lat,
      lon,
      stationCount: Math.trunc(stationCount),
    });
  }
  return cities;
}

export function normalizeCityKey(name: string, countryCode: string): string {
  return `${name.trim().toLowerCase()},${countryCode.trim().toLowerCase()}`;
}

export function normalizeCityKeyFromShardKey(key: string, countryCode: string): string {
  // Station shard keys are usually "City,CC" but some files contain a space
  // before the comma (e.g. "Arroyo de la ,ES"). Normalize by trimming the
  // city portion and using the requested country code as the canonical suffix.
  const idx = key.lastIndexOf(',');
  const cityPart = idx >= 0 ? key.slice(0, idx) : key;
  return normalizeCityKey(cityPart, countryCode);
}

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function parseStationShard(raw: unknown, countryCode: string): Map<string, CatalogStation[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`station shard for ${countryCode} must be an object`);
  }
  const out = new Map<string, CatalogStation[]>();
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key !== 'string' || !key.includes(',')) {
      throw new Error(`station shard for ${countryCode} has invalid key`);
    }
    if (!Array.isArray(value)) {
      throw new Error(`station shard for ${countryCode} has invalid station list for ${key}`);
    }
    const stations: CatalogStation[] = [];
    for (let i = 0; i < value.length; i++) {
      const entry = value[i];
      if (!Array.isArray(entry) || entry.length < 2) {
        throw new Error(`station shard for ${countryCode} has malformed station at ${key}[${i}]`);
      }
      const [name, url] = entry as unknown[];
      if (typeof name !== 'string' || !name.trim()) {
        throw new Error(`station shard for ${countryCode} has invalid station name at ${key}[${i}]`);
      }
      if (typeof url !== 'string' || !isHttpUrl(url)) {
        throw new Error(`station shard for ${countryCode} has invalid station url at ${key}[${i}]`);
      }
      stations.push({ name: name.trim(), url: url.trim() });
    }
    out.set(normalizeCityKeyFromShardKey(key, countryCode), stations);
  }
  return out;
}

export function parseBbox(value: string | null): [number, number, number, number] {
  if (!value) throw new Error('bbox is required (west,south,east,north)');
  const parts = value.split(',').map((p) => p.trim());
  if (parts.length !== 4 || parts.some((p) => p === '' || !Number.isFinite(Number(p)))) {
    throw new Error('bbox must be four comma-separated numbers: west,south,east,north');
  }
  const [west, south, east, north] = parts.map(Number) as [number, number, number, number];
  if (west < -180 || west > 180 || east < -180 || east > 180) {
    throw new Error('bbox longitudes must be between -180 and 180');
  }
  if (south < -90 || south > 90 || north < -90 || north > 90) {
    throw new Error('bbox latitudes must be between -90 and 90');
  }
  if (south > north) {
    throw new Error('bbox south must be <= north');
  }
  return [west, south, east, north];
}

export function parseZoom(value: string | null): number {
  if (value === null || value === '') return 2;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 22) {
    throw new Error('zoom must be an integer between 0 and 22');
  }
  return n;
}

export function parseCursor(value: string | null): number {
  if (value === null || value === '') return 0;
  if (!/^\d+$/.test(value)) throw new Error('cursor must be a non-negative integer');
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('cursor must be a non-negative integer');
  return n;
}

export function parseLimit(value: string | null, def: number, max: number): number {
  if (value === null || value === '') return def;
  if (!/^\d+$/.test(value)) throw new Error('limit must be a positive integer');
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new Error(`limit must be between 1 and ${max}`);
  }
  return n;
}

export function bboxCrossesAntimeridian(bbox: [number, number, number, number]): boolean {
  return bbox[0] > bbox[2];
}

export function cityInBbox(city: Pick<CatalogCity, 'lat' | 'lon'>, bbox: [number, number, number, number]): boolean {
  const [west, south, east, north] = bbox;
  if (city.lat < south || city.lat > north) return false;
  if (west <= east) {
    return city.lon >= west && city.lon <= east;
  }
  // Antimeridian crossing: match either side of the split world.
  return city.lon >= west || city.lon <= east;
}

export function filterCitiesByBbox(cities: CatalogCity[], bbox: [number, number, number, number]): CatalogCity[] {
  return cities.filter((city) => cityInBbox(city, bbox));
}

function clusterCellSizeDeg(zoom: number): number {
  // Coarser grid at low zoom to keep responses bounded and usable.
  if (zoom <= 1) return 30;
  if (zoom === 2) return 20;
  if (zoom === 3) return 10;
  if (zoom === 4) return 5;
  if (zoom === 5) return 2;
  return 0; // no clustering
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeLonForBbox(lon: number, bbox: [number, number, number, number]): number {
  const [west, , east] = bbox;
  if (west <= east) return lon;
  // crossing bbox: shift western-side longitudes (< west) into a continuous range
  return lon < west ? lon + 360 : lon;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function toCityResultItem(city: CatalogCity): CityResultItem {
  return {
    id: city.id,
    name: city.name,
    countryCode: city.countryCode,
    lat: city.lat,
    lon: city.lon,
    stationCount: city.stationCount,
  };
}

export function buildCitiesResponse(
  cities: CatalogCity[],
  bbox: [number, number, number, number],
  zoom: number,
  cursor: number,
  limit: number,
): CitiesApiResult {
  const matched = filterCitiesByBbox(cities, bbox);
  const cellSize = clusterCellSizeDeg(zoom);

  if (cellSize <= 0) {
    const pageItems = matched.slice(cursor, cursor + limit).map(toCityResultItem);
    const next = cursor + pageItems.length < matched.length ? cursor + pageItems.length : null;
    return {
      data: pageItems,
      page: { cursor, nextCursor: next === null ? null : String(next), limit },
      meta: { bbox, zoom, mode: 'items', totalMatched: matched.length },
    };
  }

  const [, south, , north] = bbox;
  const clusters = new Map<string, {
    row: number; col: number;
    latSum: number; xSum: number; ySum: number; count: number;
    stationCount: number; sampleCityIds: number[];
    west: number; east: number; southBound: number; northBound: number;
  }>();

  for (const city of matched) {
    const row = Math.floor((clamp(city.lat, south, north) - (-90)) / cellSize);
    const normLon = normalizeLonForBbox(city.lon, bbox);
    const col = Math.floor((normLon - (-180)) / cellSize);
    const key = `${row}:${col}`;
    let c = clusters.get(key);
    if (!c) {
      c = {
        row, col,
        latSum: 0, xSum: 0, ySum: 0, count: 0,
        stationCount: 0, sampleCityIds: [],
        west: 180, east: -180, southBound: 90, northBound: -90,
      };
      clusters.set(key, c);
    }
    c.count += 1;
    c.stationCount += city.stationCount;
    c.latSum += city.lat;
    const rad = (city.lon * Math.PI) / 180;
    c.xSum += Math.cos(rad);
    c.ySum += Math.sin(rad);
    if (c.sampleCityIds.length < 5) c.sampleCityIds.push(city.id);
    c.west = Math.min(c.west, city.lon);
    c.east = Math.max(c.east, city.lon);
    c.southBound = Math.min(c.southBound, city.lat);
    c.northBound = Math.max(c.northBound, city.lat);
  }

  const clusterList: ClusterItem[] = Array.from(clusters.values())
    .map((c) => ({
      id: `cluster:${zoom}:${c.row}:${c.col}`,
      type: 'cluster' as const,
      lat: round6(c.latSum / c.count),
      lon: round6((Math.atan2(c.ySum / c.count, c.xSum / c.count) * 180) / Math.PI),
      cityCount: c.count,
      stationCount: c.stationCount,
      bounds: { west: c.west, south: c.southBound, east: c.east, north: c.northBound },
      sampleCityIds: c.sampleCityIds,
    }))
    .sort((a, b) => {
      // stable, deterministic order: by row/col embedded in id
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return 0;
    });

  const pageItems = clusterList.slice(cursor, cursor + limit);
  const next = cursor + pageItems.length < clusterList.length ? cursor + pageItems.length : null;
  return {
    data: pageItems,
    page: { cursor, nextCursor: next === null ? null : String(next), limit },
    meta: { bbox, zoom, mode: 'clusters', totalMatched: matched.length },
  };
}

export async function loadCatalogFromBaseUrl(
  baseUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<CatalogData> {
  const indexUrl = `${baseUrl.replace(/\/$/, '')}/index.json`;
  const res = await fetcher(indexUrl);
  if (!res.ok) {
    throw new Error(`Failed to load catalog index: ${res.status}`);
  }
  const raw = await res.json();
  const cities = parseCatalogIndex(raw);
  return {
    cities,
    byId: new Map(cities.map((c) => [c.id, c])),
    stationsByCountry: new Map(),
  };
}

export async function getStationsForCity(
  catalog: CatalogData,
  cityId: number,
  baseUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<{ city: CatalogCity; stations: CatalogStation[] } | null> {
  const city = catalog.byId.get(cityId);
  if (!city) return null;
  const countryKey = city.countryCode.toLowerCase();
  let countryMap = catalog.stationsByCountry.get(countryKey);
  if (!countryMap) {
    const url = `${baseUrl.replace(/\/$/, '')}/stations/${encodeURIComponent(countryKey)}.json`;
    const res = await fetcher(url);
    if (!res.ok) {
      if (res.status === 404) {
        // Missing shard: treat as no stations rather than server error.
        countryMap = new Map();
      } else {
        throw new Error(`Failed to load station shard for ${city.countryCode}: ${res.status}`);
      }
    } else {
      const raw = await res.json();
      countryMap = parseStationShard(raw, city.countryCode);
    }
    catalog.stationsByCountry.set(countryKey, countryMap);
  }
  const key = normalizeCityKey(city.name, city.countryCode);
  const stations = countryMap.get(key) ?? [];
  return { city, stations };
}
