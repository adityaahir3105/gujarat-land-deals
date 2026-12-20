'use client';

import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { FeatureCollection } from 'geojson';
import { CATEGORY_META, EntryCategory, PinMap } from '@/lib/land';
import { ControlPoint, XY, solveAffine } from '@/lib/overlay';
import { BoundaryCollection, MapShape, outerRings, ringCentroid } from '@/lib/geo';
import { useT } from '@/lib/i18n';
import type { ParcelFile } from '@/lib/parcels';

export interface MapPin {
  survey: string;
  lat: number;
  lng: number;
  category: EntryCategory;
  label: string;
  /** One of your own survey numbers. */
  mine?: boolean;
}

/** How a survey parcel is drawn: tinted when notices name it, gold when it is your land. */
export interface ParcelLook {
  /** Fill colour (category of the latest notice). */
  fill?: string;
  mine?: boolean;
  /** For a number with several pieces: the piece that is yours (from your pin); null = all. */
  mineRing?: number | null;
  /** Tooltip lines after the number (already escaped/plain text). */
  lines?: string[];
}

/** A scanned village map sheet to draw under the pins. */
export interface MapOverlay {
  id: string;
  url: string;
  points: ControlPoint[];
  opacity: number;
}

interface LandMapProps {
  center: { lat: number; lng: number };
  centerLabel: string;
  pins: MapPin[];
  selected: string | null;
  /** Draw a ring of this radius around your own pins; 0 for none. */
  myRadiusKm?: number;
  /** When set, the next map click is reported through onPlace. */
  placing: boolean;
  onPlace: (latlng: { lat: number; lng: number }) => void;
  onSelect: (survey: string) => void;
  /** Aligned scans to draw (three control points each). */
  overlays?: MapOverlay[];
  /** Satellite points picked so far while aligning a scan, drawn as numbered markers. */
  alignPoints?: { lat: number; lng: number }[];
  /** Public outlines of the village and its neighbours; the map starts zoomed to the village. */
  boundary?: { data: BoundaryCollection; attribution: string };
  /** Shapes imported from KML/KMZ; `mine` marks outlines of your own survey numbers. */
  shapes?: (MapShape & { mine?: boolean })[];
  /** Survey parcels from the re-survey village map. */
  parcels?: ParcelFile | null;
  parcelLook?: Map<string, ParcelLook>;
  /** Parcel number to outline in white (the selected survey's parcel). */
  selectedParcel?: string | null;
  onSelectParcel?: (n: string) => void;
}

const LABEL_ZOOM = 16;

const ESRI_ATTR = 'Imagery &copy; Esri, Maxar, Earthstar Geographics, and the GIS User Community';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function label(text: string, strong: boolean) {
  return L.divIcon({
    className: '',
    html: `<div style="transform:translate(-50%,-50%);white-space:nowrap;font:${strong ? 600 : 500} ${strong ? 13 : 11}px system-ui;color:${strong ? '#FFD700' : '#e4e4e7'};text-shadow:0 0 3px #000,0 0 2px #000">${esc(text)}</div>`,
    iconSize: [0, 0],
  });
}

export function LandMap({
  center,
  centerLabel,
  pins,
  selected,
  myRadiusKm = 0,
  placing,
  onPlace,
  onSelect,
  overlays = [],
  alignPoints = [],
  boundary,
  shapes = [],
  parcels = null,
  parcelLook,
  selectedParcel = null,
  onSelectParcel,
}: LandMapProps) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const pinLayer = useRef<L.LayerGroup | null>(null);
  const centerLayer = useRef<L.LayerGroup | null>(null);
  const handlers = useRef({ onPlace, onSelect, placing, onSelectParcel });
  const parcelLayer = useRef<L.FeatureGroup | null>(null);
  const parcelLabels = useRef<L.LayerGroup | null>(null);
  // Polygons per parcel number (one per piece), restyled without rebuilding.
  const parcelPolys = useRef(new Map<string, L.Polygon[]>());
  const lookRef = useRef<{ look?: Map<string, ParcelLook>; t: (en: string, gu: string) => string }>({ t: (en) => en });
  const drawLabels = useRef<() => void>(() => {});
  const alignLayer = useRef<L.LayerGroup | null>(null);
  const shapeLayer = useRef<L.LayerGroup | null>(null);
  // Layers listed in the layer switcher; the switcher is rebuilt when the language changes.
  const switchable = useRef<{ satellite: L.Layer; streets: L.Layer; labels: L.Layer; outlines?: L.Layer; shapes: L.Layer; parcels: L.Layer } | null>(null);
  const t = useT();
  // Scan <img> elements by overlay id, and a function that re-places them for the current zoom.
  const scanEls = useRef(new Map<string, { img: HTMLImageElement; points: ControlPoint[] }>());
  const placeScans = useRef<() => void>(() => {});

  useEffect(() => {
    handlers.current = { onPlace, onSelect, placing, onSelectParcel };
  }, [onPlace, onSelect, placing, onSelectParcel]);

  // Create the map once.
  useEffect(() => {
    if (!el.current) return;
    const m = L.map(el.current, { zoomControl: true, attributionControl: true }).setView([center.lat, center.lng], 14);
    const own = boundary?.data.features.find((f) => f.properties.role === 'village');
    const satellite = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 19,
      attribution: ESRI_ATTR,
    });
    const labels = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: 19, attribution: 'Labels &copy; Esri' }
    );
    const streets = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    });
    satellite.addTo(m);
    labels.addTo(m);
    let outlinesLayer: L.Layer | undefined;

    // Village outlines: gold for this village, thin dashed for the ones around it.
    if (boundary) {
      const outlines = L.layerGroup();
      // Neighbours first, so the village's own line is drawn on top where borders are shared.
      const ordered = [...boundary.data.features].sort((x, y) => Number(x.properties.role === 'village') - Number(y.properties.role === 'village'));
      L.geoJSON({ type: 'FeatureCollection', features: ordered } as unknown as FeatureCollection, {
        interactive: false,
        attribution: boundary.attribution,
        style: (f) =>
          f?.properties?.role === 'village'
            ? { color: '#FFD700', weight: 2.5, opacity: 0.95, fill: false }
            : { color: '#e4e4e7', weight: 1.2, opacity: 0.7, dashArray: '5 5', fill: false },
      }).addTo(outlines);
      for (const f of boundary.data.features) {
        const ring = outerRings(f).sort((a, b) => b.length - a.length)[0];
        const c = ringCentroid(ring);
        const name = f.properties.kind === 'Town' ? `${f.properties.name} (town)` : f.properties.name;
        L.marker([c.lat, c.lng], { interactive: false, keyboard: false, icon: label(name, f.properties.role === 'village') }).addTo(outlines);
      }
      outlines.addTo(m);
      outlinesLayer = outlines;
    }
    shapeLayer.current = L.layerGroup().addTo(m);
    // Parcels: many polygons, so a canvas renderer; numbers only when zoomed in.
    const parcelPane = m.createPane('parcels');
    parcelPane.style.zIndex = '380';
    parcelLayer.current = L.featureGroup().addTo(m);
    parcelLabels.current = L.layerGroup().addTo(m);
    drawLabels.current = () => {
      const lab = parcelLabels.current;
      if (!lab) return;
      lab.clearLayers();
      if (m.getZoom() < LABEL_ZOOM || !m.hasLayer(parcelLayer.current!)) return;
      const view = m.getBounds().pad(0.1);
      let n = 0;
      for (const [num, polys] of parcelPolys.current) {
        const at = (polys[0] as L.Polygon & { _label?: L.LatLng })._label;
        if (!at || !view.contains(at) || n++ > 600) continue;
        L.marker(at, {
          interactive: false,
          keyboard: false,
          icon: L.divIcon({
            className: '',
            html: `<div style="transform:translate(-50%,-50%);white-space:nowrap;font:600 11px system-ui;color:#fef08a;text-shadow:0 0 3px #000,0 0 2px #000">${esc(num)}</div>`,
            iconSize: [0, 0],
          }),
        }).addTo(lab);
      }
    };
    m.on('moveend zoomend', () => drawLabels.current());
    m.on('overlayadd overlayremove', () => drawLabels.current());
    switchable.current = { satellite, streets, labels, outlines: outlinesLayer, shapes: shapeLayer.current, parcels: parcelLayer.current };
    if (own) {
      const b = L.latLngBounds(outerRings(own).flat().map(([lng, lat]) => [lat, lng] as [number, number]));
      m.fitBounds(b, { padding: [12, 12] });
    }
    L.control.scale({ metric: true, imperial: false }).addTo(m);

    // Scans sit above the imagery and below pins; they never take clicks.
    const scanPane = m.createPane('scans');
    scanPane.style.zIndex = '350';
    scanPane.style.pointerEvents = 'none';
    // Multiply: the scan's white paper turns see-through and only the ink shows over the imagery.
    scanPane.style.mixBlendMode = 'multiply';
    placeScans.current = () => {
      for (const { img, points } of scanEls.current.values()) {
        const src = points.map((p) => p.img) as [XY, XY, XY];
        const dst = points.map((p) => {
          const lp = m.latLngToLayerPoint([p.geo.lat, p.geo.lng]);
          return { x: lp.x, y: lp.y };
        }) as [XY, XY, XY];
        const t = solveAffine(src, dst);
        img.style.display = t ? '' : 'none';
        if (t) img.style.transform = `matrix(${t.join(',')})`;
      }
    };
    m.on('zoomend viewreset', () => placeScans.current());

    centerLayer.current = L.layerGroup().addTo(m);
    alignLayer.current = L.layerGroup().addTo(m);
    pinLayer.current = L.layerGroup().addTo(m);
    m.on('click', (e: L.LeafletMouseEvent) => {
      if (handlers.current.placing) handlers.current.onPlace({ lat: e.latlng.lat, lng: e.latlng.lng });
    });
    map.current = m;
    const els = scanEls.current;
    return () => {
      els.clear();
      m.remove();
      map.current = null;
    };
    // The map is created once; later centre changes are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Layer switcher, in the chosen language.
  useEffect(() => {
    const m = map.current;
    const l = switchable.current;
    if (!m || !l) return;
    const overlays: Record<string, L.Layer> = { [t('Place labels', 'સ્થળનાં નામ')]: l.labels };
    if (l.outlines) overlays[t('Village boundaries', 'ગામની હદ')] = l.outlines;
    overlays[t('Survey parcels', 'સર્વે નંબરની હદ')] = l.parcels;
    overlays[t('Imported shapes', 'ઉમેરેલા આકાર')] = l.shapes;
    const control = L.control
      .layers({ [t('Satellite', 'સેટેલાઇટ')]: l.satellite, [t('Streets', 'રસ્તા')]: l.streets }, overlays, { position: 'topright' })
      .addTo(m);
    return () => {
      control.remove();
    };
  }, [t]);

  // Survey parcels: build the polygons once per parcel file.
  useEffect(() => {
    const group = parcelLayer.current;
    const m = map.current;
    if (!group || !m) return;
    group.clearLayers();
    parcelPolys.current.clear();
    if (!parcels) return;
    const renderer = L.canvas({ padding: 0.5, pane: 'parcels' });
    const toLatLng = (r: number[][]) => r.map(([lng, lat]) => [lat, lng] as [number, number]);
    for (const u of parcels.unnumbered) {
      for (const r of u.r) L.polygon(toLatLng(r), { renderer, interactive: false, color: '#a1a1aa', weight: 0.6, opacity: 0.5, dashArray: '3 3', fill: false }).addTo(group);
    }
    for (const nl of parcels.named) {
      for (const r of nl.r) {
        L.polygon(toLatLng(r), { renderer, color: '#7dd3fc', weight: 0.8, opacity: 0.6, fillColor: '#38bdf8', fillOpacity: 0.1 })
          .bindTooltip(esc(nl.name), { sticky: true })
          .addTo(group);
      }
    }
    for (const p of parcels.parcels) {
      const polys = p.r.map((r, i) => {
        const poly = L.polygon(toLatLng(r), { renderer, color: '#fde047', weight: 0.7, opacity: 0.6, fillColor: '#fde047', fillOpacity: 0 }) as L.Polygon & {
          _label?: L.LatLng;
        };
        if (i === 0) poly._label = L.latLng(p.l[1], p.l[0]);
        poly
          .bindTooltip(() => {
            const { look, t: tr } = lookRef.current;
            const lk = look?.get(p.n);
            const ha = (p.a / 10000).toFixed(2);
            const lines = [
              `<b>${tr('Survey', 'સર્વે')} ${esc(p.n)}</b>${lk?.mine ? tr(' (your land)', ' (તમારી જમીન)') : ''}`,
              `≈ ${ha} ${tr('ha on the map', 'હેક્ટર, નકશા પરથી')}${p.x ? ` · ${tr('number appears in several places', 'આ નંબર નકશામાં ઘણી જગ્યાએ છે')}` : ''}`,
              ...(lk?.lines ?? []),
            ];
            return lines.join('<br/>');
          }, { sticky: true })
          .on('click', (e) => {
            if (handlers.current.placing) return; // the map click places the pin / alignment point
            L.DomEvent.stopPropagation(e);
            handlers.current.onSelectParcel?.(p.n);
          })
          .addTo(group);
        return poly;
      });
      parcelPolys.current.set(p.n, polys);
    }
    drawLabels.current();
  }, [parcels]);

  // Parcel colours: notices, your land, selection.
  useEffect(() => {
    lookRef.current = { look: parcelLook, t };
    for (const [n, polys] of parcelPolys.current) {
      const lk = parcelLook?.get(n);
      polys.forEach((poly, i) => {
        const mine = !!lk?.mine && (lk.mineRing == null || lk.mineRing === i);
        const sel = n === selectedParcel;
        poly.setStyle(
          sel
            ? { color: '#ffffff', weight: 3, opacity: 1, fillColor: mine ? '#FFD700' : lk?.fill ?? '#ffffff', fillOpacity: 0.3 }
            : mine
              ? { color: '#FFD700', weight: 2.5, opacity: 1, fillColor: '#FFD700', fillOpacity: 0.25 }
              : lk?.fill
                ? { color: '#fde047', weight: 0.9, opacity: 0.7, fillColor: lk.fill, fillOpacity: 0.4 }
                : { color: '#fde047', weight: 0.7, opacity: 0.6, fillColor: '#fde047', fillOpacity: 0 }
        );
        if (sel || mine) poly.bringToFront();
      });
    }
  }, [parcelLook, selectedParcel, parcels, t]);

  // Fly to the selected parcel when the survey has no pin of its own.
  useEffect(() => {
    const m = map.current;
    const polys = selectedParcel ? parcelPolys.current.get(selectedParcel) : undefined;
    if (!m || !polys?.length || pins.some((p) => p.survey === selected)) return;
    const b = L.latLngBounds([]);
    polys.forEach((p) => b.extend(p.getBounds()));
    m.flyToBounds(b, { maxZoom: 17, duration: 0.6, padding: [40, 40] });
    // Only when the selection changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedParcel]);

  // Approximate village centre.
  useEffect(() => {
    const layer = centerLayer.current;
    if (!layer) return;
    layer.clearLayers();
    // Without an outline, a dashed ring stands in for "somewhere around here".
    if (!boundary) {
      L.circle([center.lat, center.lng], {
        radius: 1500,
        color: '#a1a1aa',
        weight: 1,
        dashArray: '4 4',
        fill: false,
        interactive: false,
      }).addTo(layer);
    }
    L.circleMarker([center.lat, center.lng], { radius: 4, color: '#fafafa', weight: 1, fillColor: '#a1a1aa', fillOpacity: 1 })
      .bindTooltip(centerLabel)
      .addTo(layer);
  }, [center.lat, center.lng, centerLabel, boundary]);

  // Shapes imported from Google Earth.
  useEffect(() => {
    const layer = shapeLayer.current;
    if (!layer) return;
    layer.clearLayers();
    for (const s of shapes) {
      const color = s.mine ? '#FFD700' : '#38bdf8';
      const tip = `<b>${esc(s.name)}</b>${s.survey ? `<br/>${t('Survey', 'સર્વે')} ${esc(s.survey)}${s.mine ? t(' (your land)', ' (તમારી જમીન)') : ''}` : ''}<br/><span style="opacity:.7">${t('Imported shape', 'ઉમેરેલો આકાર')}</span>`;
      const layerFor =
        s.type === 'polygon'
          ? L.polygon(s.coords, { color, weight: 2, fillColor: color, fillOpacity: 0.08 })
          : s.type === 'line'
            ? L.polyline(s.coords, { color, weight: 2 })
            : L.circleMarker(s.coords[0], { radius: 5, color: '#09090b', weight: 1.5, fillColor: color, fillOpacity: 1 });
      layerFor.bindTooltip(tip, { sticky: s.type !== 'point' }).addTo(layer);
    }
  }, [shapes, t]);

  // Survey pins.
  useEffect(() => {
    const layer = pinLayer.current;
    if (!layer) return;
    layer.clearLayers();
    for (const p of pins.filter((x) => x.mine && myRadiusKm > 0)) {
      L.circle([p.lat, p.lng], {
        radius: myRadiusKm * 1000,
        color: '#FFD700',
        weight: 1,
        opacity: 0.6,
        dashArray: '6 6',
        fillColor: '#FFD700',
        fillOpacity: 0.04,
        interactive: false,
      }).addTo(layer);
    }
    // Your pins last, so they sit on top.
    for (const p of [...pins].sort((a, b) => Number(!!a.mine) - Number(!!b.mine))) {
      const isSel = p.survey === selected;
      L.circleMarker([p.lat, p.lng], {
        radius: isSel ? 10 : p.mine ? 8 : 7,
        color: isSel ? '#FFD700' : p.mine ? '#fafafa' : '#09090b',
        weight: 2,
        fillColor: p.mine ? '#FFD700' : CATEGORY_META[p.category].color,
        fillOpacity: 1,
      })
        .bindTooltip(`<b>${p.survey}</b>${p.mine ? t(' (your land)', ' (તમારી જમીન)') : ''}<br/>${p.label}`, { direction: 'top', offset: [0, -6] })
        .on('click', (e) => {
          L.DomEvent.stopPropagation(e);
          handlers.current.onSelect(p.survey);
        })
        .addTo(layer);
    }
  }, [pins, selected, myRadiusKm, t]);

  // Fly to the selected pin.
  useEffect(() => {
    const p = pins.find((x) => x.survey === selected);
    if (p && map.current) map.current.flyTo([p.lat, p.lng], Math.max(map.current.getZoom(), 16), { duration: 0.6 });
    // Only when the selection changes, not on every pin edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  useEffect(() => {
    if (el.current) el.current.style.cursor = placing ? 'crosshair' : '';
  }, [placing]);

  // Scanned village map sheets.
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    const pane = m.getPane('scans');
    if (!pane) return;
    const wanted = new Map(overlays.filter((o) => o.points.length === 3).map((o) => [o.id, o]));
    for (const [id, { img }] of scanEls.current) {
      if (!wanted.has(id)) {
        img.remove();
        scanEls.current.delete(id);
      }
    }
    for (const o of wanted.values()) {
      let entry = scanEls.current.get(o.id);
      if (!entry) {
        const img = document.createElement('img');
        img.alt = '';
        img.className = 'leaflet-zoom-hide';
        Object.assign(img.style, { position: 'absolute', left: '0', top: '0', transformOrigin: '0 0', maxWidth: 'none', userSelect: 'none' });
        pane.appendChild(img);
        entry = { img, points: o.points };
        scanEls.current.set(o.id, entry);
      }
      if (entry.img.src !== o.url) entry.img.src = o.url;
      entry.img.style.opacity = String(o.opacity);
      entry.points = o.points;
    }
    placeScans.current();
  }, [overlays]);

  // Numbered markers for satellite points picked while aligning.
  useEffect(() => {
    const layer = alignLayer.current;
    if (!layer) return;
    layer.clearLayers();
    alignPoints.forEach((p, i) => {
      L.marker([p.lat, p.lng], {
        interactive: false,
        icon: L.divIcon({
          className: '',
          html: `<div style="width:22px;height:22px;border-radius:9999px;background:#38bdf8;color:#09090b;font:600 12px/22px system-ui;text-align:center;border:2px solid #09090b">${i + 1}</div>`,
          iconSize: [22, 22],
          iconAnchor: [11, 11],
        }),
      }).addTo(layer);
    });
  }, [alignPoints]);

  return <div ref={el} className="h-[420px] w-full overflow-hidden rounded-lg border border-zinc-800 sm:h-[520px]" role="region" aria-label={t('Map of the village with pinned survey numbers', 'પિન કરેલા સર્વે નંબર સાથે ગામનો નકશો')} />;
}

export function pinMapToList(pins: PinMap, describe: (survey: string) => { category: EntryCategory; label: string; mine?: boolean }): MapPin[] {
  return Object.entries(pins).map(([survey, p]) => ({ survey, lat: p.lat, lng: p.lng, ...describe(survey) }));
}

