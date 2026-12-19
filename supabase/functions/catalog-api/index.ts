/**
 * Read-only catalog API (Supabase Edge Function).
 *
 * Endpoints:
 *   GET /api/v1/health
 *   GET /api/v1/cities?bbox=west,south,east,north&zoom={z}&cursor={cursor}&limit={n}
 *   GET /api/v1/cities/{cityId}/stations?cursor={cursor}&limit={n}
 *
 * Also accepts the function-local paths without the /api/v1 prefix when invoked
 * directly as /functions/v1/catalog-api/... for local/dev convenience.
 *
 * Data is loaded from the existing public catalog (index.json + station shards).
 * No secrets are exposed. Responses include ETag and Cache-Control.
 */

import {
  buildCitiesResponse,
  DEFAULT_DATA_BASE_URL,
  DEFAULT_LIMIT,
  DEFAULT_STATION_LIMIT,
  getStationsForCity,
  loadCatalogFromBaseUrl,
  MAX_LIMIT,
  MAX_STATION_LIMIT,
  parseBbox,
  parseCursor,
  parseLimit,
  parseZoom,
  type CatalogData,
} from './catalog.ts';

const API_VERSION = 'v1';
const SERVICE_NAME = 'globalradio-catalog-api';

const corsHeaders: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, if-none-match',
  'Access-Control-Expose-Headers': 'ETag, Cache-Control, X-API-Version',
};

interface ErrorBody {
  error: {
    code: string;
    message: string;
  };
}

let catalogPromise: Promise<CatalogData> | null = null;

export function _resetCatalogCacheForTests() { catalogPromise = null; }

function getDataBaseUrl(): string {
  const fromEnv = Deno.env.get('CATALOG_DATA_BASE_URL')?.trim();
  return (fromEnv || DEFAULT_DATA_BASE_URL).replace(/\/$/, '');
}

async function getCatalog(): Promise<CatalogData> {
  if (!catalogPromise) {
    catalogPromise = loadCatalogFromBaseUrl(getDataBaseUrl(), fetch).catch((err) => {
      // Allow retry on next request if catalog loading fails transiently.
      catalogPromise = null;
      throw err;
    });
  }
  return catalogPromise;
}

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8',
      'X-API-Version': API_VERSION,
      ...extraHeaders,
    },
  });
}

function errorResponse(status: number, code: string, message: string): Response {
  const body: ErrorBody = { error: { code, message } };
  return jsonResponse(body, status, { 'Cache-Control': 'no-store' });
}

function normalizePath(pathname: string): string {
  // Support:
  // - /api/v1/... (custom routing / spec path)
  // - /functions/v1/catalog-api/api/v1/... (Supabase direct invocation)
  // - /catalog-api/api/v1/... (local/dev)
  let p = pathname.replace(/\/+/g, '/');

  // Strip Supabase function mount prefix if present.
  const fnMount = '/functions/v1/catalog-api';
  if (p === fnMount) p = '/';
  else if (p.startsWith(fnMount + '/')) p = p.slice(fnMount.length);

  // Strip bare function name prefix if present.
  const fnPrefix = '/catalog-api';
  if (p === fnPrefix) p = '/';
  else if (p.startsWith(fnPrefix + '/')) p = p.slice(fnPrefix.length);

  return p || '/';
}

async function etagFor(body: unknown): Promise<string> {
  const text = JSON.stringify(body);
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(hash);
  // short but stable ETag
  let hex = '';
  for (let i = 0; i < 16; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return `"${hex}"`;
}

function ifNoneMatchMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const value = ifNoneMatch.trim();
  if (value === '*') return true;
  // support weak/strong and multiple values
  return value.split(',').map((s) => s.trim()).some((token) => token === etag || token === `W/${etag}`);
}

async function cachedJson(
  req: Request,
  body: unknown,
  status = 200,
  cacheControl = 'public, max-age=300, s-maxage=300, stale-while-revalidate=3600',
): Promise<Response> {
  const etag = await etagFor(body);
  if (ifNoneMatchMatches(req.headers.get('if-none-match'), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        ...corsHeaders,
        ETag: etag,
        'Cache-Control': cacheControl,
        'X-API-Version': API_VERSION,
      },
    });
  }
  return jsonResponse(body, status, {
    ETag: etag,
    'Cache-Control': cacheControl,
  });
}

function parseCityId(segment: string): number {
  if (!/^\d+$/.test(segment)) {
    throw new Error('cityId must be a non-negative integer');
  }
  const n = Number(segment);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error('cityId must be a non-negative integer');
  }
  return n;
}

async function handleHealth(req: Request): Promise<Response> {
  let catalogStatus: 'ok' | 'degraded' = 'ok';
  let cityCount: number | null = null;
  try {
    const catalog = await getCatalog();
    cityCount = catalog.cities.length;
  } catch {
    catalogStatus = 'degraded';
  }
  const body = {
    status: catalogStatus === 'ok' ? 'ok' : 'degraded',
    service: SERVICE_NAME,
    version: API_VERSION,
    time: new Date().toISOString(),
    catalog: {
      status: catalogStatus,
      cityCount,
      dataBaseUrl: getDataBaseUrl(),
    },
  };
  const status = catalogStatus === 'ok' ? 200 : 503;
  return cachedJson(req, body, status, 'no-store');
}

async function handleCities(req: Request, url: URL): Promise<Response> {
  let bbox;
  let zoom;
  let cursor;
  let limit;
  try {
    bbox = parseBbox(url.searchParams.get('bbox'));
    zoom = parseZoom(url.searchParams.get('zoom'));
    cursor = parseCursor(url.searchParams.get('cursor'));
    limit = parseLimit(url.searchParams.get('limit'), DEFAULT_LIMIT, MAX_LIMIT);
  } catch (err) {
    return errorResponse(400, 'invalid_request', err instanceof Error ? err.message : 'Invalid request');
  }

  let catalog: CatalogData;
  try {
    catalog = await getCatalog();
  } catch (err) {
    console.error('catalog load failed:', err);
    return errorResponse(503, 'catalog_unavailable', 'Catalog data is temporarily unavailable');
  }

  const result = buildCitiesResponse(catalog.cities, bbox, zoom, cursor, limit);
  const body = {
    data: result.data,
    page: result.page,
    meta: result.meta,
  };
  return cachedJson(req, body, 200, 'public, max-age=300, s-maxage=300, stale-while-revalidate=3600');
}

async function handleCityStations(req: Request, url: URL, cityIdRaw: string): Promise<Response> {
  let cityId: number;
  let cursor: number;
  let limit: number;
  try {
    cityId = parseCityId(cityIdRaw);
    cursor = parseCursor(url.searchParams.get('cursor'));
    limit = parseLimit(url.searchParams.get('limit'), DEFAULT_STATION_LIMIT, MAX_STATION_LIMIT);
  } catch (err) {
    return errorResponse(400, 'invalid_request', err instanceof Error ? err.message : 'Invalid request');
  }

  let catalog: CatalogData;
  try {
    catalog = await getCatalog();
  } catch (err) {
    console.error('catalog load failed:', err);
    return errorResponse(503, 'catalog_unavailable', 'Catalog data is temporarily unavailable');
  }

  const city = catalog.byId.get(cityId);
  if (!city) {
    return errorResponse(404, 'not_found', `City ${cityId} was not found`);
  }

  let stationsResult;
  try {
    stationsResult = await getStationsForCity(catalog, cityId, getDataBaseUrl(), fetch);
  } catch (err) {
    console.error('station shard load failed:', err);
    return errorResponse(502, 'catalog_upstream_error', 'Failed to load station data for this city');
  }

  // stationsResult is null only when city missing; we already checked.
  const stations = stationsResult?.stations ?? [];
  const pageItems = stations.slice(cursor, cursor + limit);
  const next = cursor + pageItems.length < stations.length ? cursor + pageItems.length : null;
  const body = {
    data: pageItems.map((s) => ({ name: s.name, url: s.url })),
    page: { cursor, nextCursor: next === null ? null : String(next), limit },
    meta: {
      cityId: city.id,
      city: { id: city.id, name: city.name, countryCode: city.countryCode, lat: city.lat, lon: city.lon, stationCount: city.stationCount },
      total: stations.length,
    },
  };
  return cachedJson(req, body, 200, 'public, max-age=300, s-maxage=300, stale-while-revalidate=3600');
}

export async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method !== 'GET') {
    return errorResponse(405, 'method_not_allowed', 'Only GET is supported');
  }

  const url = new URL(req.url);
  const path = normalizePath(url.pathname);

  try {
    if (path === '/api/v1/health' || path === '/health') {
      return await handleHealth(req);
    }
    if (path === '/api/v1/cities' || path === '/cities') {
      return await handleCities(req, url);
    }

    const cityStationsMatch = path.match(/^\/api\/v1\/cities\/([^/]+)\/stations$/) || path.match(/^\/cities\/([^/]+)\/stations$/);
    if (cityStationsMatch) {
      return await handleCityStations(req, url, decodeURIComponent(cityStationsMatch[1]));
    }

    return errorResponse(404, 'not_found', 'Endpoint not found');
  } catch (err) {
    console.error('catalog-api unhandled error:', err);
    return errorResponse(500, 'internal_error', 'Unexpected server error');
  }
}

Deno.serve(handler);
