import {
  assertEquals,
  assertRejects,
  assertThrows,
} from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  buildCitiesResponse,
  cityInBbox,
  getStationsForCity,
  parseBbox,
  parseCatalogIndex,
  parseCursor,
  parseLimit,
  parseStationShard,
  parseZoom,
  type CatalogData,
} from './catalog.ts';

function sampleCatalog() {
  return parseCatalogIndex([
    ['Aalst', 'BE', 50.9378, 4.041, 8],
    ['Aalst', 'NL', 50.9378, 4.041, 6], // duplicate name, different country
    ['Nukuʻalofa', 'TO', -21.1393, -175.2049, 3], // near antimeridian (west side)
    ['Apia', 'WS', -13.8507, -171.7514, 8],
    ['Suva', 'FJ', -18.1405, 178.4415, 5], // east side of antimeridian
    ['London', 'GB', 51.5074, -0.1278, 20],
  ]);
}

Deno.test('parseCatalogIndex parses rows and preserves stable index IDs', () => {
  const cities = sampleCatalog();
  assertEquals(cities[0], { id: 0, name: 'Aalst', countryCode: 'BE', lat: 50.9378, lon: 4.041, stationCount: 8 });
  assertEquals(cities[1].id, 1);
  assertEquals(cities[5].name, 'London');
});

Deno.test('parseCatalogIndex rejects malformed data', () => {
  assertThrows(() => parseCatalogIndex({}), Error, 'array');
  assertThrows(() => parseCatalogIndex([['Missing fields']]), Error, 'malformed');
  assertThrows(() => parseCatalogIndex([['X', 'GB', 999, 0, 1]]), Error, 'latitude');
  assertThrows(() => parseCatalogIndex([['X', 'GB', 0, 0, -1]]), Error, 'stationCount');
});

Deno.test('parseCatalogIndex allows rows with extra columns (forward-compatible)', () => {
  const cities = parseCatalogIndex([['X', 'GB', 1, 2, 3, 'extra']]);
  assertEquals(cities[0].stationCount, 3);
});

Deno.test('parseBbox validates and accepts antimeridian-crossing bounds', () => {
  assertEquals(parseBbox('-10,40,10,60'), [-10, 40, 10, 60]);
  assertEquals(parseBbox('170,-30,-170,10'), [170, -30, -170, 10]);
  assertThrows(() => parseBbox('1,2,3'), Error, 'four');
  assertThrows(() => parseBbox('10,60,-10,40'), Error, 'south');
  assertThrows(() => parseBbox('-999,0,0,1'), Error, 'longitudes');
});

Deno.test('parseZoom/parseCursor/parseLimit validate input', () => {
  assertEquals(parseZoom(null), 2);
  assertEquals(parseZoom('8'), 8);
  assertThrows(() => parseZoom('-1'), Error, 'zoom');
  assertThrows(() => parseZoom('1.5'), Error, 'zoom');

  assertEquals(parseCursor(null), 0);
  assertEquals(parseCursor('20'), 20);
  assertThrows(() => parseCursor('-1'), Error, 'cursor');
  assertThrows(() => parseCursor('abc'), Error, 'cursor');

  assertEquals(parseLimit(null, 200, 500), 200);
  assertEquals(parseLimit('50', 200, 500), 50);
  assertThrows(() => parseLimit('0', 200, 500), Error, 'limit');
  assertThrows(() => parseLimit('501', 200, 500), Error, 'limit');
});

Deno.test('cityInBbox supports normal and antimeridian-crossing bounds', () => {
  const fiji = { lat: -18.1405, lon: 178.4415 };
  const tonga = { lat: -21.1393, lon: -175.2049 };
  const london = { lat: 51.5074, lon: -0.1278 };

  assertEquals(cityInBbox(london, [-10, 40, 10, 60]), true);
  assertEquals(cityInBbox(fiji, [-10, 40, 10, 60]), false);

  // crossing bbox: west=170, east=-170
  assertEquals(cityInBbox(fiji, [170, -30, -170, 10]), true);
  assertEquals(cityInBbox(tonga, [170, -30, -170, 10]), true);
  assertEquals(cityInBbox(london, [170, -30, -170, 10]), false);
});

Deno.test('buildCitiesResponse filters by bbox and returns paginated items at high zoom', () => {
  const cities = sampleCatalog();
  // Covers London and both Aalst entries (BE/NL share coords near 4.04,50.94)
  const res = buildCitiesResponse(cities, [-10, 40, 10, 60], 8, 0, 10);
  assertEquals(res.meta.mode, 'items');
  assertEquals(res.meta.totalMatched, 3);
  const names = res.data.map((c) => (c as { name: string; countryCode: string }).name + ':' + (c as { countryCode: string }).countryCode).sort();
  assertEquals(names, ['Aalst:BE', 'Aalst:NL', 'London:GB']);
  assertEquals(res.page.nextCursor, null);
});

Deno.test('buildCitiesResponse paginates item results', () => {
  const cities = sampleCatalog();
  // bbox covers both Aalst entries
  const res = buildCitiesResponse(cities, [4.0, 50.9, 4.1, 51.0], 8, 0, 1);
  assertEquals(res.data.length, 1);
  assertEquals(res.page.nextCursor, '1');
  const res2 = buildCitiesResponse(cities, [4.0, 50.9, 4.1, 51.0], 8, 1, 1);
  assertEquals(res2.data.length, 1);
  assertEquals(res2.page.nextCursor, null);
});

Deno.test('buildCitiesResponse handles antimeridian bbox and returns matching cities', () => {
  const cities = sampleCatalog();
  // Crossing bbox (west=170 to east=-170) includes Fiji (178.44) and Tonga (-175.20).
  // Apia (-171.75) is also within the same longitude window and latitude band.
  const res = buildCitiesResponse(cities, [170, -30, -170, 10], 8, 0, 10);
  const names = res.data.map((c) => (c as { name: string }).name).sort();
  assertEquals(res.meta.mode, 'items');
  assertEquals(names, ['Apia', 'Nukuʻalofa', 'Suva']);
});

Deno.test('buildCitiesResponse clusters at low zoom and paginates clusters', () => {
  const cities = sampleCatalog();
  const res = buildCitiesResponse(cities, [-180, -90, 180, 90], 2, 0, 1);
  assertEquals(res.meta.mode, 'clusters');
  assertEquals(res.meta.totalMatched, 6);
  assertEquals(res.data.length, 1);
  assertEquals((res.data[0] as { type: string }).type, 'cluster');
  assertEquals(typeof res.page.nextCursor, 'string');

  const res2 = buildCitiesResponse(cities, [-180, -90, 180, 90], 2, 1, 10);
  assertEquals(res2.page.cursor, 1);
  assertEquals(res2.data.length > 0, true);
});

Deno.test('buildCitiesResponse preserves duplicate city names as distinct IDs/countries', () => {
  const cities = sampleCatalog();
  const res = buildCitiesResponse(cities, [4.0, 50.9, 4.1, 51.0], 8, 0, 10);
  assertEquals(res.data.length, 2);
  const ids = res.data.map((c) => (c as { id: number }).id).sort((a, b) => a - b);
  const countries = res.data.map((c) => (c as { countryCode: string }).countryCode).sort();
  assertEquals(ids, [0, 1]);
  assertEquals(countries, ['BE', 'NL']);
});

Deno.test('parseStationShard normalizes trailing-space keys and validates station shape', () => {
  const shard = parseStationShard({
    'Arroyo de la ,ES': [['Radio Uno', 'https://example.com/stream']],
    'Madrid,ES': [['Radio Dos', 'http://example.com/live']],
  }, 'ES');
  assertEquals(shard.get('arroyo de la,es')?.[0].name, 'Radio Uno');
  assertEquals(shard.get('madrid,es')?.[0].url, 'http://example.com/live');
});

Deno.test('parseStationShard rejects malformed data', () => {
  assertThrows(() => parseStationShard([], 'ES'), Error, 'object');
  assertThrows(() => parseStationShard({ 'X,ES': 'nope' }, 'ES'), Error, 'invalid station list');
  assertThrows(() => parseStationShard({ 'X,ES': [['OnlyName']] }, 'ES'), Error, 'malformed');
  assertThrows(() => parseStationShard({ 'X,ES': [['Name', 'ftp://bad']] }, 'ES'), Error, 'invalid station url');
});

Deno.test('getStationsForCity returns empty list when city key is missing (no throw)', async () => {
  const cities = parseCatalogIndex([['Ghost Town', 'ZZ', 0, 0, 1]]);
  const catalog: CatalogData = {
    cities,
    byId: new Map(cities.map((c) => [c.id, c])),
    stationsByCountry: new Map(),
  };
  const fakeFetch: typeof fetch = (() =>
    Promise.resolve(new Response(JSON.stringify({ 'Other,ZZ': [['A', 'https://a.test']] }), { status: 200 }))) as unknown as typeof fetch;

  const result = await getStationsForCity(catalog, 0, 'https://example.test/data', fakeFetch);
  assertEquals(result?.city.name, 'Ghost Town');
  assertEquals(result?.stations, []);
});

Deno.test('getStationsForCity returns null for invalid city id', async () => {
  const catalog: CatalogData = { cities: [], byId: new Map(), stationsByCountry: new Map() };
  const result = await getStationsForCity(catalog, 999, 'https://example.test/data', fetch);
  assertEquals(result, null);
});

Deno.test('getStationsForCity treats missing shard (404) as empty station list', async () => {
  const cities = parseCatalogIndex([['Nowhere', 'ZZ', 1, 2, 0]]);
  const catalog: CatalogData = { cities, byId: new Map(cities.map((c) => [c.id, c])), stationsByCountry: new Map() };
  const fakeFetch: typeof fetch = (() => Promise.resolve(new Response('not found', { status: 404 }))) as unknown as typeof fetch;
  const result = await getStationsForCity(catalog, 0, 'https://example.test/data', fakeFetch);
  assertEquals(result?.stations, []);
});
