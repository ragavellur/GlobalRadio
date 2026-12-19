# Catalog API (read-only)

Small read-only HTTP API for querying the existing GlobalRadio city/station catalog.

This API is isolated from the web app. It reads the same public catalog files already published by the site (`index.json` and per-country station shard JSON files) and does **not** change existing app behavior.

## Data sources (verified)

The API uses the existing catalog files:

- `public/data/index.json`
  - Actual schema: a JSON array of rows.
  - Row shape: `[cityName, countryCode, lat, lon, stationCount]`
  - Observed types: `string, string, number, number, number`
  - Example: `["Aalst", "BE", 50.9378, 4.041, 8]`
- `public/data/stations/{countryCode}.json` (lowercase filename)
  - Actual schema: JSON object keyed by city key.
  - Key shape is usually `"CityName,CC"` (e.g. `"Aalst,BE"`), with some existing formatting quirks in source data (for example a space before comma in some ES keys like `"Arroyo de la ,ES"`, and `"City, CC"` spacing in some files such as `chn.json`/`rus.json`).
  - Value shape: array of station entries.
  - Station entry shape: `[stationName, streamUrl]`
  - Example: `["97.9 Easy Fm", "http://96.31.83.86:8134/stream"]`

Catalog notes (verified):

- `index.json` currently contains 12,707 city rows across 166 country codes.
- There are duplicate city names (e.g. `Aalst` exists in both `BE` and `NL`; `San Salvador,AR` appears twice as distinct rows).
- Coordinates span lon `-176.1765..179.363`, lat `-63.3983..78.2232` (includes near-antimeridian locations).
- Station URLs are already publicly exposed by the existing app/catalog files; the API returns only `name` and `url` fields from that same catalog.

## Stable city ID

`cityId` is the row index of the city in `index.json` (0-based), the same identity used by the existing app data transform (`cityId: index`). It is stable for a given published `index.json` build.

Limitation: if `index.json` is regenerated/reordered, numeric IDs can change. Clients should treat IDs as catalog-build identifiers.

## Hosting / implementation

- Implementation: Supabase Edge Function at `supabase/functions/catalog-api/`.
- This follows the repository's existing serverless function convention (`supabase/functions/*` using `Deno.serve`).
- The static site is deployed to GitHub Pages; the Supabase function is deployed separately via Supabase.

The handler supports the requested API paths:

- `/api/v1/health`
- `/api/v1/cities`
- `/api/v1/cities/{cityId}/stations`

When invoked as a Supabase function directly, the same routes are also available under the function mount prefix, e.g.:

- `/functions/v1/catalog-api/api/v1/health`

## Endpoints

### `GET /api/v1/health`

Returns service/API version status.

**Response 200 (or 503 when degraded):**

```json
{
  "status": "ok",
  "service": "globalradio-catalog-api",
  "version": "v1",
  "time": "2026-12-19T00:00:00.000Z",
  "catalog": {
    "status": "ok",
    "cityCount": 12707,
    "dataBaseUrl": "https://radio.vellur.in/data"
  }
}
```

Fields:
- `status`: `"ok" | "degraded"`
- `service`: string
- `version`: API version (`"v1"`)
- `time`: ISO timestamp
- `catalog.status`: `"ok" | "degraded"`
- `catalog.cityCount`: number | null
- `catalog.dataBaseUrl`: catalog base URL used by the API

### `GET /api/v1/cities?bbox=west,south,east,north&zoom={z}&cursor={cursor}&limit={n}`

Returns cities within the requested geographic bounds.

Query params:
- `bbox` (required): `west,south,east,north` (decimal degrees)
- `zoom` (optional, default `2`): integer `0..22`
- `cursor` (optional, default `0`): non-negative integer offset into the result set
- `limit` (optional, default `200`, max `500`): page size

Behavior:
- Validates input and returns `400` for malformed params.
- Handles antimeridian-crossing bounds (`west > east`) by matching longitudes on either side of the dateline.
- Bounds and paginates results.
- At low zoom (`<= 5`), returns clustered/bounded representative results (`mode: "clusters"`).
- At higher zoom (`> 5`), returns city item records (`mode: "items"`).

**Response 200 (`mode: "items"`):**

```json
{
  "data": [
    {
      "id": 4831,
      "name": "London",
      "countryCode": "GB",
      "lat": 51.5074,
      "lon": -0.1278,
      "stationCount": 62
    }
  ],
  "page": {
    "cursor": 0,
    "nextCursor": "200",
    "limit": 200
  },
  "meta": {
    "bbox": [-10, 40, 10, 60],
    "zoom": 8,
    "mode": "items",
    "totalMatched": 421
  }
}
```

City item fields (compact record):
- `id`: stable city ID (index.json row index)
- `name`: city name
- `countryCode`: existing catalog country code (preserved as-is, uppercased)
- `lat`: latitude
- `lon`: longitude
- `stationCount`: station count from catalog

**Response 200 (`mode: "clusters"`, low zoom):**

```json
{
  "data": [
    {
      "id": "cluster:2:3:10",
      "type": "cluster",
      "lat": 51.23,
      "lon": -0.12,
      "cityCount": 14,
      "stationCount": 120,
      "bounds": {
        "west": -1.2,
        "south": 50.1,
        "east": 1.4,
        "north": 52.0
      },
      "sampleCityIds": [100, 101, 102]
    }
  ],
  "page": {
    "cursor": 0,
    "nextCursor": null,
    "limit": 200
  },
  "meta": {
    "bbox": [-180, -90, 180, 90],
    "zoom": 2,
    "mode": "clusters",
    "totalMatched": 12707
  }
}
```

Cluster fields:
- `id`: deterministic cluster ID for the zoom/cell
- `type`: `"cluster"`
- `lat`, `lon`: representative cluster center
- `cityCount`: number of cities represented
- `stationCount`: total station count represented
- `bounds`: bounding box of cities in the cluster
- `sampleCityIds`: up to 5 sample stable city IDs

### `GET /api/v1/cities/{cityId}/stations?cursor={cursor}&limit={n}`

Returns stations for exactly one city by stable numeric `cityId`.

Query params:
- `cursor` (optional, default `0`): non-negative integer offset
- `limit` (optional, default `200`, max `500`): page size

Behavior:
- `cityId` must be a non-negative integer.
- Returns `404` for unknown city IDs.
- Returns an empty `data` list when the city has no stations (or no matching shard key).
- Paginates results.

**Response 200:**

```json
{
  "data": [
    {
      "name": "Radio Uno",
      "url": "https://example.com/stream"
    }
  ],
  "page": {
    "cursor": 0,
    "nextCursor": null,
    "limit": 200
  },
  "meta": {
    "cityId": 1,
    "city": {
      "id": 1,
      "name": "Aalst",
      "countryCode": "NL",
      "lat": 50.9378,
      "lon": 4.041,
      "stationCount": 6
    },
    "total": 1
  }
}
```

Station fields:
- `name`: station name from catalog
- `url`: stream URL from catalog

## Errors

Errors use a consistent JSON shape:

```json
{
  "error": {
    "code": "invalid_request",
    "message": "bbox must be four comma-separated numbers: west,south,east,north"
  }
}
```

Common error codes:
- `400 invalid_request` (malformed bbox/zoom/cursor/limit/cityId)
- `404 not_found` (unknown endpoint or unknown cityId)
- `405 method_not_allowed` (non-GET)
- `502 catalog_upstream_error` (station shard fetch/load failure)
- `503 catalog_unavailable` (catalog index unavailable)
- `500 internal_error`

## Caching / ETags

- JSON responses include `ETag` and `Cache-Control`.
- `GET` requests with matching `If-None-Match` return `304 Not Modified`.
- Catalog data responses use public cache headers (`max-age=300, s-maxage=300, stale-while-revalidate=3600`).
- Health responses use `no-store`.
- Error responses use `no-store`.

## Security / limits

- Read-only `GET` API only.
- No secrets are exposed; no auth credentials are required.
- Inputs are validated and bounded (`limit` max 500).
- CORS is enabled for read access (`Access-Control-Allow-Origin: *`).

## Limitations

- This repo's primary deployment is static GitHub Pages (`radio.vellur.in`). The API code is provided as a Supabase Edge Function and must be deployed to Supabase to be callable as an HTTP API endpoint.
- `cityId` is based on `index.json` row index (stable per published catalog build, not a permanent global UUID).
- Some source station shard keys have formatting inconsistencies (e.g. trailing space before comma); the API normalizes these when matching cities.
- Station stream URLs are third-party endpoints from the existing public catalog; availability/uptime is external.
- Clustering is grid-based (deterministic, bounded) intended for low-zoom map usage, not a full tile/geo clustering service.
