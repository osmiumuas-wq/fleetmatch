// MapLibre GL map with OpenFreeMap vector tiles (no API key). Degrades to a plain canvas when offline.

import { useEffect, useRef } from 'react';
import * as maplibregl from 'maplibre-gl';
import type { LngLatBoundsLike, Map as MlMap, Marker } from 'maplibre-gl';
// Bundle MapLibre's worker explicitly: its default URL is resolved relative to the library file, which Vite relocates.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';

maplibregl.setWorkerUrl(workerUrl);

export interface MapMarker {
  id: string;
  lat: number;
  lon: number;
  kind?: 'truck' | 'pin' | 'origin' | 'dest' | 'service' | 'alert';
  color?: string;
  label?: string;
  pulse?: boolean;
  onClick?: () => void;
}

export interface MapLine {
  id: string;
  coords: Array<[number, number]>; // [lon, lat]
  color?: string;
  dashed?: boolean;
  width?: number;
}

const STYLE = 'https://tiles.openfreemap.org/styles/positron';
const FALLBACK_STYLE = { version: 8 as const, sources: {}, layers: [{ id: 'bg', type: 'background' as const, paint: { 'background-color': '#eef2f6' } }] };

function markerEl(m: MapMarker) {
  const el = document.createElement('div');
  const color = m.color ?? (m.kind === 'origin' ? '#0ca30c' : m.kind === 'dest' ? '#d03b3b' : m.kind === 'alert' ? '#d03b3b' : '#2a78d6');
  if (m.kind === 'truck' || m.kind === 'alert') {
    el.className = `fm-truck${m.pulse ? ' fm-pulse' : ''}`;
    el.style.background = color;
    el.innerHTML = m.kind === 'alert' ? '!' : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2"/><path d="M15 18H9"/><path d="M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14"/><circle cx="17" cy="18" r="2"/><circle cx="7" cy="18" r="2"/></svg>';
  } else {
    el.className = 'fm-marker';
    el.style.background = color;
  }
  if (m.label) el.title = m.label;
  el.style.cursor = m.onClick ? 'pointer' : 'default';
  return el;
}

export function MapView({ markers = [], lines = [], height = 360, center = [78.9, 21.5], zoom = 4, fit = true, className }: { markers?: MapMarker[]; lines?: MapLine[]; height?: number | string; center?: [number, number]; zoom?: number; fit?: boolean; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const map = useRef<MlMap | null>(null);
  const placed = useRef<Marker[]>([]);
  const loaded = useRef(false);
  const fitted = useRef(false);

  useEffect(() => {
    if (!ref.current) return;
    let m: MlMap;
    try {
      m = new maplibregl.Map({ container: ref.current, style: STYLE, center, zoom, attributionControl: { compact: true }, cooperativeGestures: false });
    } catch {
      return;
    }
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    m.on('error', (e) => {
      // Tiles unreachable (offline / blocked): keep markers on a neutral background.
      if (!loaded.current && String((e as unknown as { error?: { message?: string } }).error?.message ?? '').match(/fetch|network|style/i)) {
        m.setStyle(FALLBACK_STYLE);
      }
    });
    m.on('load', () => {
      loaded.current = true;
      drawLines(m, lines);
    });
    map.current = m;
    return () => {
      m.remove();
      map.current = null;
      loaded.current = false;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const m = map.current;
    if (!m) return;
    for (const p of placed.current) p.remove();
    placed.current = markers.filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lon)).map((x) => {
      const el = markerEl(x);
      if (x.onClick) el.addEventListener('click', x.onClick);
      const mk = new maplibregl.Marker({ element: el }).setLngLat([x.lon, x.lat]);
      if (x.label) mk.setPopup(new maplibregl.Popup({ offset: 14, closeButton: false }).setText(x.label));
      return mk.addTo(m);
    });
    if (loaded.current) drawLines(m, lines);
    else m.once('load', () => drawLines(m, lines));
    if (fit && !fitted.current) {
      const pts: Array<[number, number]> = [...markers.map((x) => [x.lon, x.lat] as [number, number]), ...lines.flatMap((l) => l.coords)];
      if (pts.length >= 2) {
        const lons = pts.map((p) => p[0]);
        const lats = pts.map((p) => p[1]);
        const b: LngLatBoundsLike = [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]];
        m.fitBounds(b, { padding: 48, maxZoom: 9, duration: 0 });
        fitted.current = true;
      } else if (pts.length === 1) {
        m.jumpTo({ center: pts[0], zoom: 9 });
        fitted.current = true;
      }
    }
  }, [JSON.stringify(markers.map((x) => [x.id, x.lat, x.lon, x.color, x.kind])), JSON.stringify(lines.map((l) => [l.id, l.coords.length, l.coords.at(-1)]))]); // eslint-disable-line react-hooks/exhaustive-deps

  return <div ref={ref} className={className ?? 'w-full overflow-hidden rounded-xl border border-line'} style={{ height }} />;
}

function drawLines(m: MlMap, lines: MapLine[]) {
  try {
    const existing = (m.getStyle()?.layers ?? []).filter((l) => l.id.startsWith('fm-line-'));
    for (const l of existing) {
      if (m.getLayer(l.id)) m.removeLayer(l.id);
      if (m.getSource(l.id)) m.removeSource(l.id);
    }
    for (const l of lines) {
      if (l.coords.length < 2) continue;
      const id = `fm-line-${l.id}`;
      m.addSource(id, { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: l.coords } } });
      m.addLayer({ id, type: 'line', source: id, layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': l.color ?? '#2a78d6', 'line-width': l.width ?? 3, ...(l.dashed ? { 'line-dasharray': [2, 2] } : {}) } });
    }
  } catch {
    // style not ready yet; the load handler redraws
  }
}
