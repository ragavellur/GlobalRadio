import { useEffect, useRef, useCallback } from 'react';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { useRadioStore } from '../lib/store';
import { buildSpatialIndex, findNearestCityFromPoint, findNearestCity } from '../lib/spatialIndex';
import { addDotLayer, highlightCity } from '../lib/dotRenderer';
import { initSearch } from '../lib/search';
import { transformCities } from '../lib/transform';
import { getTheme } from '../lib/themes';
import type { City, MapStyle } from '../types';

function applyMapTheme(m: maplibregl.Map, themeId: string, mapStyle: MapStyle) {
  if (!m.getLayer('satellite-layer')) return;
  const theme = getTheme(themeId);
  const accent = theme?.accent ?? '#00C864';
  const outline = themeId === 'gray' || mapStyle === 'outline';
  m.setLayoutProperty('satellite-layer', 'visibility', outline ? 'none' : 'visible');
  if (m.getLayer('country-borders')) {
    m.setLayoutProperty('country-borders', 'visibility', outline ? 'visible' : 'none');
    m.setPaintProperty('country-borders', 'line-color', themeId === 'gray' ? '#ffffff' : accent);
  }
  if (m.getLayer('radio-dots')) {
    m.setPaintProperty('radio-dots', 'circle-color', outline ? (themeId === 'gray' ? '#E8E8E8' : accent) : accent);
    m.setPaintProperty('radio-dots', 'circle-stroke-color', outline ? 'rgba(0,0,0,0)' : '#ffffff');
  }
}

export default function Globe() {
  const mapContainer = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const citiesRef = useRef<City[]>([]);
  const rotationRef = useRef<number | null>(null);
  const rotationActiveRef = useRef(false);
  const { setCities, setIndexLoaded, setIndexError, selectCity, themeId, mapStyle } = useRadioStore();
  const themeIdRef = useRef(themeId);
  const mapStyleRef = useRef(mapStyle);
  const accentRef = useRef(getTheme(themeId)?.accent ?? '#00C864');

  useEffect(() => {
    themeIdRef.current = themeId;
    mapStyleRef.current = mapStyle;
    accentRef.current = getTheme(themeId)?.accent ?? '#00C864';
    const m = mapRef.current;
    if (m) applyMapTheme(m, themeId, mapStyle);
  }, [themeId, mapStyle]);

  const handleCityClick = useCallback((city: City) => {
    if (!city || !mapRef.current) return;

    rotationActiveRef.current = false;
    if (rotationRef.current) {
      cancelAnimationFrame(rotationRef.current);
      rotationRef.current = null;
    }

    selectCity(city);
    highlightCity(mapRef.current, city.cityId);
    mapRef.current.flyTo({
      center: [city.lon, city.lat],
      zoom: 7,
      bearing: Math.random() * 30 - 15,
      duration: 2000,
    });
  }, [selectCity]);

  useEffect(() => {
    if (!mapContainer.current) return;

    const origWarn = console.warn;
    const origError = console.error;
    const suppressCheck = (...args: any[]) => {
      return typeof args[0] === 'string' && args[0].includes('READ-usage buffer');
    };
    console.warn = (...args: any[]) => { if (!suppressCheck(...args)) origWarn.apply(console, args); };
    console.error = (...args: any[]) => { if (!suppressCheck(...args)) origError.apply(console, args); };

    const stopRotation = () => {
      rotationActiveRef.current = false;
      if (rotationRef.current) {
        cancelAnimationFrame(rotationRef.current);
        rotationRef.current = null;
      }
    };

    const m = new maplibregl.Map({
      container: mapContainer.current,
      style: {
        version: 8,
        sources: {
          'satellite': {
            type: 'raster',
            tiles: [
              'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            ],
            tileSize: 256,
            attribution: 'Esri, Maxar, Earthstar Geographics',
          },
        },
        layers: [
          {
            id: 'bg',
            type: 'background',
            paint: { 'background-color': '#000000' },
          },
          {
            id: 'satellite-layer',
            type: 'raster',
            source: 'satellite',
            paint: {
              'raster-brightness-max': 0.65,
              'raster-contrast': 0.1,
              'raster-saturation': -0.2,
            },
          },
        ],
      },
      center: [78, 20],
      zoom: 1.5,
      pitch: 0,
      bearing: 0,
    });
    mapRef.current = m;
    (window as any).__map = m;

    const ro = new ResizeObserver(() => { try { m.resize(); } catch {} });
    ro.observe(mapContainer.current);

    m.on('mousedown', stopRotation);
    m.on('touchstart', stopRotation);
    m.on('dragstart', stopRotation);
    m.on('zoomstart', stopRotation);
    m.on('movestart', stopRotation);

    m.on('load', () => {
      try { m.setProjection({ type: 'globe' }); } catch {}
      applyMapTheme(m, themeIdRef.current, mapStyleRef.current);

      // Respect reduced motion and keep it idle until user interacts
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      if (!mq.matches) {
        rotationActiveRef.current = true;
        const rotate = () => {
          if (!rotationActiveRef.current || !mapRef.current) return;
          const c = mapRef.current.getCenter();
          mapRef.current.setCenter([c.lng - 0.02, c.lat]);
          rotationRef.current = requestAnimationFrame(rotate);
        };
        rotationRef.current = requestAnimationFrame(rotate);
      }
    });

    // Load the search index independently of the map's 'load' event so
    // city/station search works even while satellite tiles are still loading.
    void loadCityIndex(m);

    m.on('click', (e: maplibregl.MapMouseEvent) => {
      const city = findNearestCityFromPoint(e.point.x, e.point.y, m, citiesRef.current, 10);
      if (city) handleCityClick(city);
    });

    (window as any).__flyToCity = (city: City) => {
      handleCityClick(city);
    };

    (window as any).__playNearestCity = () => {
      stopRotation();

      if (citiesRef.current.length === 0) return;

      const flyToCity = (city: City) => {
        handleCityClick(city);
      };

      if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
          (position) => {
            const { latitude, longitude } = position.coords;
            const city = findNearestCity(longitude, latitude, 500);
            if (city) {
              flyToCity(city);
            } else {
              const fallback = findNearestCity(73.8567, 18.5204, 500);
              if (fallback) flyToCity(fallback);
            }
          },
          () => {
            const fallback = findNearestCity(73.8567, 18.5204, 500);
            if (fallback) flyToCity(fallback);
          },
          { timeout: 10000, enableHighAccuracy: true, maximumAge: 60000 }
        );
      } else {
        const fallback = findNearestCity(73.8567, 18.5204, 500);
        if (fallback) flyToCity(fallback);
      }
    };

    return () => {
      console.warn = origWarn;
      console.error = origError;
      stopRotation();
      m.off('mousedown', stopRotation);
      m.off('touchstart', stopRotation);
      m.off('dragstart', stopRotation);
      m.off('zoomstart', stopRotation);
      m.off('movestart', stopRotation);
      ro.disconnect();
      m.remove();
      mapRef.current = null;
      delete (window as any).__flyToCity;
      delete (window as any).__playNearestCity;
    };
  }, []);

  const loadCityIndex = async (m: maplibregl.Map) => {
    try {
      const response = await fetch('/data/index.json');
      if (!response.ok) throw new Error('Failed to load index');
      const rawData = await response.json();
      const data = transformCities(rawData);
      citiesRef.current = data;
      setCities(data);
      buildSpatialIndex(data);
      initSearch(data);
      setIndexLoaded(true);

      const addBorders = async () => {
        try {
          const bordersRes = await fetch('/data/country_borders.geojson');
          if (bordersRes.ok && !m.getSource('countries')) {
            const geojson = await bordersRes.json();
            if (!m.getSource('countries')) {
              m.addSource('countries', { type: 'geojson', data: geojson });
              m.addLayer({
                id: 'country-borders',
                type: 'line',
                source: 'countries',
                layout: { visibility: 'none' },
                paint: { 'line-color': '#ffffff', 'line-width': 1 },
              });
            }
          }
        } catch {
          console.warn('Country borders unavailable');
        }
      };

      const finish = async () => {
        await addBorders();
        addDotLayer(m, data, accentRef.current);
        applyMapTheme(m, themeIdRef.current, mapStyleRef.current);
      };

      if (m.loaded()) {
        void finish();
      } else {
        m.once('load', () => {
          void finish();
        });
      }
    } catch (err) {
      console.error('Failed to load city index:', err);
      setIndexError(err instanceof Error ? err.message : 'Failed to load radio data');
    }
  };

  return (
    <div
      ref={mapContainer}
      className="absolute inset-0 w-full h-full"
      style={{ background: '#000' }}
    />
  );
}
