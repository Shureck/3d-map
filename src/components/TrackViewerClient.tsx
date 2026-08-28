"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { XMLParser } from "fast-xml-parser";
import Map, { Marker, type MapRef } from "react-map-gl/maplibre";
import type { FeatureCollection, LineString, Point } from "geojson";
import {
  fetchOpenMeteoElevations,
  interpolateElevations,
  queryMapElevations,
  sampleCoords,
} from "@/lib/geo/elevation";
import type { LonLat } from "@/lib/geo/math";
import { bearingDeg, cumulativeDistances } from "@/lib/geo/math";
import { fetchTopographicNames } from "@/lib/geo/topo-names";
import "maplibre-gl/dist/maplibre-gl.css";

type TrackPoint = {
  lon: number;
  lat: number;
  ele: number | null;
  time: string | null;
};

type ElevationSource = "gpx" | "map" | "mixed";

type LoadedTrack = {
  id: string;
  color: string;
  name: string;
  fileName: string;
  points: TrackPoint[];
  distanceM: number;
  gainM: number;
  lossM: number;
  minEle: number | null;
  maxEle: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  elevationSource: ElevationSource;
};

type GeoJsonSourceLike = { setData: (data: unknown) => void };

const TRACK_COLORS = [
  "#ffb45a",
  "#5eead4",
  "#93c5fd",
  "#f472b6",
  "#a3e635",
  "#c4b5fd",
  "#fb7185",
  "#fcd34d",
];

const EMPTY_TOPO: FeatureCollection<Point> = { type: "FeatureCollection", features: [] };

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
});

const baseStyle = {
  version: 8 as const,
  glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
  sources: {
    satellite: {
      type: "raster" as const,
      tiles: [
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      ],
      tileSize: 256,
      attribution: "© Esri",
      maxzoom: 19,
    },
    terrain: {
      type: "raster-dem" as const,
      tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"],
      encoding: "terrarium" as const,
      tileSize: 256,
      maxzoom: 15,
      attribution: "Terrain: AWS / Mapzen",
    },
    hillshade: {
      type: "raster-dem" as const,
      tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"],
      encoding: "terrarium" as const,
      tileSize: 256,
      maxzoom: 15,
    },
    places: {
      type: "raster" as const,
      tiles: [
        "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
      ],
      tileSize: 256,
      attribution: "Labels © Esri",
      maxzoom: 19,
    },
  },
  layers: [
    { id: "satellite", type: "raster" as const, source: "satellite" },
    {
      id: "hillshade",
      type: "hillshade" as const,
      source: "hillshade",
      paint: {
        "hillshade-exaggeration": 0.5,
        "hillshade-shadow-color": "#071014",
        "hillshade-highlight-color": "#f2fbff",
        "hillshade-illumination-direction": 315,
      },
    },
    {
      id: "places-ref",
      type: "raster" as const,
      source: "places",
      paint: { "raster-opacity": 0.9 },
    },
  ],
  sky: {
    "sky-color": "#172833",
    "sky-horizon-blend": 0.6,
    "horizon-color": "#76909a",
    "horizon-fog-blend": 0.8,
    "fog-color": "#091014",
    "fog-ground-blend": 0.55,
  },
};

function toRecordArray(value: unknown): Record<string, unknown>[] {
  if (!value) return [];
  const values = Array.isArray(value) ? value : [value];
  return values.filter(
    (item): item is Record<string, unknown> => typeof item === "object" && item !== null,
  );
}

function formatDistance(meters: number): string {
  if (!Number.isFinite(meters)) return "0 км";
  return `${(meters / 1000).toFixed(meters > 10000 ? 1 : 2)} км`;
}

function formatElevation(value: number | null): string {
  return value == null ? "нет данных" : `${Math.round(value)} м`;
}

function formatDate(value: string | null): string {
  if (!value) return "нет времени";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("ru-RU", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function parsePoint(point: Record<string, unknown>): TrackPoint | null {
  const lon = Number(point.lon);
  const lat = Number(point.lat);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;

  const rawEle = Number(point.ele);
  const rawTime = point.time;
  return {
    lon,
    lat,
    ele: Number.isFinite(rawEle) ? rawEle : null,
    time: typeof rawTime === "string" ? rawTime : null,
  };
}

function elevationCoverage(points: TrackPoint[]): number {
  if (!points.length) return 0;
  return points.filter((point) => point.ele != null).length / points.length;
}

function buildTrackStats(
  points: TrackPoint[],
  meta: Pick<
    LoadedTrack,
    "id" | "color" | "name" | "fileName" | "startedAt" | "finishedAt" | "elevationSource"
  >,
): LoadedTrack {
  const lonLat = points.map((point) => [point.lon, point.lat] as LonLat);
  const knownElevs = points.map((point) => point.ele).filter((ele): ele is number => ele != null);
  let gainM = 0;
  let lossM = 0;
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1].ele;
    const next = points[i].ele;
    if (prev == null || next == null) continue;
    const delta = next - prev;
    if (Math.abs(delta) < 1) continue;
    if (delta > 0) gainM += delta;
    else lossM += Math.abs(delta);
  }

  return {
    ...meta,
    points,
    distanceM: cumulativeDistances(lonLat).at(-1) ?? 0,
    gainM,
    lossM,
    minEle: knownElevs.length ? Math.min(...knownElevs) : null,
    maxEle: knownElevs.length ? Math.max(...knownElevs) : null,
  };
}

function collectPointsFromGpx(
  xml: string,
  fileName: string,
  id: string,
  color: string,
): LoadedTrack {
  const doc = parser.parse(xml);
  const tracks = toRecordArray(doc.gpx?.trk);
  const routes = toRecordArray(doc.gpx?.rte);
  const points: TrackPoint[] = [];
  const names: string[] = [];

  for (const track of tracks) {
    if (typeof track.name === "string") names.push(track.name);
    for (const segment of toRecordArray(track.trkseg)) {
      for (const point of toRecordArray(segment.trkpt)) {
        const parsed = parsePoint(point);
        if (parsed) points.push(parsed);
      }
    }
  }

  for (const route of routes) {
    if (typeof route.name === "string") names.push(route.name);
    for (const point of toRecordArray(route.rtept)) {
      const parsed = parsePoint(point);
      if (parsed) points.push(parsed);
    }
  }

  if (points.length < 2) {
    throw new Error("В файле не найден трек GPX с двумя или более точками.");
  }

  return buildTrackStats(points, {
    id,
    color,
    name: names[0] ?? fileName.replace(/\.[^.]+$/, ""),
    fileName,
    startedAt: points.find((point) => point.time)?.time ?? null,
    finishedAt: [...points].reverse().find((point) => point.time)?.time ?? null,
    elevationSource: elevationCoverage(points) >= 0.9 ? "gpx" : "mixed",
  });
}

type TerrainQueryable = {
  queryTerrainElevation?: (position: { lng: number; lat: number }) => number | null | undefined;
};

async function enrichTrackElevations(
  track: LoadedTrack,
  map: TerrainQueryable | null,
): Promise<LoadedTrack> {
  const coords = track.points.map((point) => [point.lon, point.lat] as LonLat);
  const coverage = elevationCoverage(track.points);
  if (coverage >= 0.9) return track;

  const sampledCoords = sampleCoords(coords, 120);
  let sampledElevs: (number | null)[] = map ? queryMapElevations(map, sampledCoords) : [];
  const missingFromMap = sampledElevs.filter((value) => value == null).length;

  if (missingFromMap > 0) {
    const apiElevs = await fetchOpenMeteoElevations(sampledCoords);
    sampledElevs = sampledElevs.map((value, index) => value ?? apiElevs[index] ?? null);
  }

  if (sampledElevs.some((value) => value == null)) {
    throw new Error("Не удалось получить высоты для части маршрута.");
  }

  const interpolated = interpolateElevations(coords, sampledCoords, sampledElevs as number[]);
  const points = track.points.map((point, index) => ({
    ...point,
    ele: point.ele ?? interpolated[index] ?? null,
  }));

  return buildTrackStats(points, {
    id: track.id,
    color: track.color,
    name: track.name,
    fileName: track.fileName,
    startedAt: track.startedAt,
    finishedAt: track.finishedAt,
    elevationSource: coverage > 0 ? "mixed" : "map",
  });
}

function boundsFor(points: TrackPoint[]) {
  const lons = points.map((point) => point.lon);
  const lats = points.map((point) => point.lat);
  return [
    [Math.min(...lons), Math.min(...lats)],
    [Math.max(...lons), Math.max(...lats)],
  ] as [[number, number], [number, number]];
}

function boundsForTracks(tracks: LoadedTrack[]) {
  const points = tracks.flatMap((track) => track.points);
  if (!points.length) return null;
  return boundsFor(points);
}

function routeBearing(points: TrackPoint[]): number {
  const start = points[0];
  const end = points.at(-1);
  if (!start || !end) return -25;
  return bearingDeg([start.lon, start.lat], [end.lon, end.lat]) - 30;
}

function nextTrackColor(index: number) {
  return TRACK_COLORS[index % TRACK_COLORS.length];
}

export function TrackViewerClient() {
  const mapRef = useRef<MapRef | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const trackCountRef = useRef(0);
  const [tracks, setTracks] = useState<LoadedTrack[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [enrichingIds, setEnrichingIds] = useState<string[]>([]);
  const [mapReady, setMapReady] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [panelOpen, setPanelOpen] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [topoGeoJson, setTopoGeoJson] = useState<FeatureCollection<Point>>({
    type: "FeatureCollection",
    features: [],
  });

  const activeTrack = useMemo(
    () => tracks.find((track) => track.id === activeId) ?? tracks.at(-1) ?? null,
    [activeId, tracks],
  );

  const displayTopoGeoJson = tracks.length ? topoGeoJson : EMPTY_TOPO;

  const routeGeoJson = useMemo<FeatureCollection<LineString>>(
    () => ({
      type: "FeatureCollection",
      features: tracks.map((track) => ({
        type: "Feature",
        properties: {
          id: track.id,
          name: track.name,
          color: track.color,
          active: track.id === activeTrack?.id ? 1 : 0,
        },
        geometry: {
          type: "LineString",
          coordinates: track.points.map((point) => [point.lon, point.lat]),
        },
      })),
    }),
    [activeTrack?.id, tracks],
  );

  const enrichTrack = useCallback(async (entry: LoadedTrack) => {
    if (elevationCoverage(entry.points) >= 0.9) return;

    setEnrichingIds((prev) => [...prev, entry.id]);
    try {
      const map = mapRef.current?.getMap() ?? null;
      if (map) {
        map.fitBounds(boundsFor(entry.points), {
          padding: { top: 90, right: 90, bottom: 90, left: 90 },
          pitch: 62,
          bearing: routeBearing(entry.points),
          duration: 0,
        } as never);
        await new Promise<void>((resolve) => {
          if (!map.isMoving()) {
            resolve();
            return;
          }
          map.once("idle", () => resolve());
        });
      }

      const enriched = await enrichTrackElevations(entry, map);
      setTracks((prev) => prev.map((track) => (track.id === entry.id ? enriched : track)));
    } catch (cause) {
      setError(
        cause instanceof Error
          ? `${entry.name}: ${cause.message}`
          : `Не удалось подтянуть высоты для «${entry.name}».`,
      );
    } finally {
      setEnrichingIds((prev) => prev.filter((id) => id !== entry.id));
    }
  }, []);

  const loadFiles = useCallback(
    async (files: FileList | File[]) => {
      setError(null);
      const list = Array.from(files).filter((file) => file.name.toLowerCase().endsWith(".gpx"));
      if (!list.length) {
        setError("Выберите один или несколько GPX-файлов.");
        return;
      }

      const added: LoadedTrack[] = [];
      for (const file of list) {
        try {
          const text = await file.text();
          const color = nextTrackColor(trackCountRef.current);
          trackCountRef.current += 1;
          const parsed = collectPointsFromGpx(text, file.name, crypto.randomUUID(), color);
          added.push(parsed);
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : `Не удалось прочитать ${file.name}.`);
        }
      }

      if (!added.length) return;

      setTracks((prev) => [...prev, ...added]);
      setActiveId(added.at(-1)!.id);

      for (const entry of added) {
        if (elevationCoverage(entry.points) < 0.9) {
          await enrichTrack(entry);
        }
      }
    },
    [enrichTrack],
  );

  const removeTrack = useCallback((id: string) => {
    setTracks((prev) => {
      const next = prev.filter((track) => track.id !== id);
      setActiveId((current) => {
        if (current !== id) return current;
        return next.at(-1)?.id ?? null;
      });
      return next;
    });
    setEnrichingIds((prev) => prev.filter((trackId) => trackId !== id));
  }, []);

  const clearTracks = useCallback(() => {
    setTracks([]);
    setActiveId(null);
    setEnrichingIds([]);
    trackCountRef.current = 0;
  }, []);

  const fitTracks = useCallback(
    (targetTracks: LoadedTrack[], animate = true) => {
      const bounds = boundsForTracks(targetTracks);
      if (!bounds) return;
      const map = mapRef.current?.getMap();
      if (!map) return;

      const bearing =
        targetTracks.length === 1 ? routeBearing(targetTracks[0].points) : map.getBearing();

      map.fitBounds(bounds, {
        padding: { top: 90, right: 90, bottom: 90, left: 90 },
        pitch: 62,
        bearing,
        duration: animate ? 1200 : 0,
      } as never);
    },
    [],
  );

  const focusStart = useCallback((track: LoadedTrack) => {
    const start = track.points[0];
    mapRef.current?.flyTo({
      center: [start.lon, start.lat],
      zoom: 14.5,
      pitch: 70,
      bearing: routeBearing(track.points),
      duration: 1000,
    });
  }, []);

  const focusFinish = useCallback((track: LoadedTrack) => {
    const finish = track.points.at(-1);
    if (!finish) return;
    mapRef.current?.flyTo({
      center: [finish.lon, finish.lat],
      zoom: 14.5,
      pitch: 70,
      bearing: routeBearing(track.points),
      duration: 1000,
    });
  }, []);

  useEffect(() => {
    if (!mapReady) return;
    const map = mapRef.current?.getMap();
    if (!map) return;

    const syncRoute = () => {
      if (!map.isStyleLoaded()) return;
      try {
        if (!map.getTerrain() && map.getSource("terrain")) {
          map.setTerrain({ source: "terrain", exaggeration: 1.9 });
        }

        const source = map.getSource("uploaded-route") as GeoJsonSourceLike | undefined;
        if (source?.setData) {
          source.setData(routeGeoJson);
        } else {
          map.addSource("uploaded-route", { type: "geojson", data: routeGeoJson as never });
        }

        if (!map.getLayer("uploaded-route-glow")) {
          map.addLayer({
            id: "uploaded-route-glow",
            type: "line",
            source: "uploaded-route",
            layout: { "line-join": "round", "line-cap": "round" },
            paint: {
              "line-color": ["get", "color"],
              "line-width": ["case", ["==", ["get", "active"], 1], 12, 8],
              "line-opacity": ["case", ["==", ["get", "active"], 1], 0.38, 0.22],
              "line-blur": 4,
            },
          } as never);
        }

        if (!map.getLayer("uploaded-route-line")) {
          map.addLayer({
            id: "uploaded-route-line",
            type: "line",
            source: "uploaded-route",
            layout: { "line-join": "round", "line-cap": "round" },
            paint: {
              "line-color": ["get", "color"],
              "line-width": ["case", ["==", ["get", "active"], 1], 5, 3.5],
              "line-opacity": ["case", ["==", ["get", "active"], 1], 1, 0.82],
            },
          } as never);
        }
      } catch (syncError) {
        console.warn("Track route sync deferred", syncError);
      }
    };

    syncRoute();
    map.on("styledata", syncRoute);
    map.on("idle", syncRoute);
    return () => {
      map.off("styledata", syncRoute);
      map.off("idle", syncRoute);
    };
  }, [mapReady, routeGeoJson]);

  useEffect(() => {
    const bounds = boundsForTracks(tracks);
    if (!bounds) return;

    let cancelled = false;
    void fetchTopographicNames(bounds)
      .then((collection) => {
        if (!cancelled) setTopoGeoJson(collection);
      })
      .catch((cause) => {
        console.warn("Topographic names fetch failed", cause);
      });

    return () => {
      cancelled = true;
    };
  }, [tracks]);

  useEffect(() => {
    if (!mapReady) return;
    const map = mapRef.current?.getMap();
    if (!map) return;

    const syncTopoLabels = () => {
      if (!map.isStyleLoaded()) return;
      try {
        const source = map.getSource("topo-names") as GeoJsonSourceLike | undefined;
        if (source?.setData) {
          source.setData(displayTopoGeoJson);
        } else {
          map.addSource("topo-names", { type: "geojson", data: displayTopoGeoJson as never });
        }

        if (!map.getLayer("topo-names-labels")) {
          map.addLayer({
            id: "topo-names-labels",
            type: "symbol",
            source: "topo-names",
            minzoom: 9,
            layout: {
              "text-field": ["get", "name"],
              "text-font": ["Open Sans Regular", "Arial Unicode MS Regular"],
              "text-size": [
                "match",
                ["get", "kind"],
                "peak",
                13,
                "place",
                12,
                "waterway",
                11,
                10,
              ],
              "text-anchor": "top",
              "text-offset": [0, 0.4],
              "text-max-width": 9,
              "text-allow-overlap": false,
            },
            paint: {
              "text-color": [
                "match",
                ["get", "kind"],
                "peak",
                "#fff4dc",
                "waterway",
                "#b8e6ff",
                "water",
                "#b8e6ff",
                "#eef3f8",
              ],
              "text-halo-color": "#0a1218",
              "text-halo-width": 1.4,
            },
          } as never);
        }
      } catch (syncError) {
        console.warn("Topo labels sync deferred", syncError);
      }
    };

    syncTopoLabels();
    map.on("styledata", syncTopoLabels);
    map.on("idle", syncTopoLabels);
    return () => {
      map.off("styledata", syncTopoLabels);
      map.off("idle", syncTopoLabels);
    };
  }, [displayTopoGeoJson, mapReady]);

  useEffect(() => {
    if (!mapReady || !tracks.length || enrichingIds.length > 0) return;
    fitTracks(tracks, false);
  }, [enrichingIds.length, fitTracks, mapReady, tracks]);

  useEffect(() => {
    if (!mapReady) return;
    const map = mapRef.current?.getMap();
    if (!map) return;
    const timer = window.setTimeout(() => map.resize(), 220);
    return () => window.clearTimeout(timer);
  }, [mapReady, panelOpen]);

  const elevationLabel = activeTrack
    ? activeTrack.elevationSource === "gpx"
      ? "из GPX"
      : activeTrack.elevationSource === "mixed"
        ? "GPX + карта"
        : "с карты"
    : null;

  const activeEnriching = activeTrack ? enrichingIds.includes(activeTrack.id) : false;

  const stats = activeTrack
    ? [
        { label: "Длина", value: formatDistance(activeTrack.distanceM) },
        { label: "Точек", value: activeTrack.points.length.toLocaleString("ru-RU") },
        { label: "Набор", value: formatElevation(activeTrack.gainM) },
        { label: "Сброс", value: formatElevation(activeTrack.lossM) },
        { label: "Мин. высота", value: formatElevation(activeTrack.minEle) },
        { label: "Макс. высота", value: formatElevation(activeTrack.maxEle) },
      ]
    : [];

  return (
    <main className="min-h-screen bg-[#070b10] text-slate-100">
      <section className="relative h-screen overflow-hidden">
        <Map
          ref={mapRef}
          style={{ width: "100%", height: "100%", position: "absolute", inset: 0 }}
          onError={(event) => console.error("MapLibre error", event?.error ?? event)}
          onLoad={(event) => {
            const map = event.target;
            map.resize();
            map.setTerrain({ source: "terrain", exaggeration: 1.9 });
            setMapReady(true);
          }}
          initialViewState={{
            longitude: 33.6,
            latitude: 67.79,
            zoom: 10.8,
            pitch: 62,
            bearing: -25,
          }}
          mapStyle={baseStyle as never}
          attributionControl={false}
          maxPitch={75}
          dragRotate
          touchPitch
        >
          {tracks.map((track) => {
            const isActive = track.id === activeTrack?.id;
            const start = track.points[0];
            const finish = track.points.at(-1);
            if (!finish) return null;

            return (
              <Fragment key={track.id}>
                <Marker longitude={start.lon} latitude={start.lat}>
                  {isActive ? (
                    <div className="rounded-full border border-white/70 bg-emerald-400 px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-black shadow-[0_0_18px_rgba(52,211,153,0.7)]">
                      Старт
                    </div>
                  ) : (
                    <div
                      className="h-3 w-3 rounded-full border-2 border-white/80 shadow-lg"
                      style={{ backgroundColor: track.color }}
                    />
                  )}
                </Marker>
                <Marker longitude={finish.lon} latitude={finish.lat}>
                  {isActive ? (
                    <div
                      className="rounded-full border border-white/70 px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-black shadow-lg"
                      style={{ backgroundColor: track.color }}
                    >
                      Финиш
                    </div>
                  ) : (
                    <div
                      className="h-3 w-3 rounded-full border-2 border-white/80 shadow-lg"
                      style={{ backgroundColor: track.color, opacity: 0.85 }}
                    />
                  )}
                </Marker>
              </Fragment>
            );
          })}
        </Map>

        <div
          className={`pointer-events-none absolute inset-0 transition-opacity duration-300 ${
            panelOpen
              ? "opacity-100 bg-[radial-gradient(circle_at_20%_15%,rgba(255,138,61,0.22),transparent_34%),linear-gradient(180deg,rgba(7,11,16,0.72),transparent_38%)] md:bg-[radial-gradient(circle_at_20%_15%,rgba(255,138,61,0.22),transparent_34%),linear-gradient(90deg,rgba(7,11,16,0.9),rgba(7,11,16,0.34)_42%,rgba(7,11,16,0.08))]"
              : "opacity-0 md:opacity-100 md:bg-[radial-gradient(circle_at_20%_15%,rgba(255,138,61,0.22),transparent_34%),linear-gradient(90deg,rgba(7,11,16,0.9),rgba(7,11,16,0.34)_42%,rgba(7,11,16,0.08))]"
          }`}
        />

        {!panelOpen && (
          <button
            type="button"
            onClick={() => setPanelOpen(true)}
            className="absolute left-4 top-4 z-20 flex items-center gap-2 rounded-full border border-white/15 bg-black/70 px-4 py-2.5 text-sm font-semibold text-white shadow-lg backdrop-blur-xl md:left-6 md:top-6"
          >
            <span className="text-orange-300">☰</span>
            {tracks.length ? `${tracks.length} маршр.` : "Загрузить GPX"}
          </button>
        )}

        <div
          className={`absolute z-10 transition-all duration-300 ease-out ${
            panelOpen
              ? "pointer-events-auto translate-y-0 opacity-100"
              : "pointer-events-none translate-y-4 opacity-0"
          } inset-x-3 bottom-3 max-h-[min(72vh,620px)] w-auto overflow-y-auto rounded-3xl border border-white/12 bg-black/72 p-4 shadow-2xl shadow-black/40 backdrop-blur-xl md:inset-x-auto md:bottom-auto md:left-6 md:top-6 md:max-h-[calc(100vh-3rem)] md:w-[min(420px,calc(100vw-2rem))] md:p-5`}
          aria-hidden={!panelOpen}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-[10px] uppercase tracking-[0.28em] text-orange-300 md:text-xs md:tracking-[0.32em]">
                3D Track Viewer
              </p>
              <h1 className="mt-2 text-xl font-semibold leading-tight text-white md:mt-3 md:text-3xl lg:text-4xl">
                {tracks.length ? `${tracks.length} маршрут${tracks.length > 1 ? (tracks.length < 5 ? "а" : "ов") : ""}` : "Загрузите треки"}
              </h1>
            </div>
            <button
              type="button"
              onClick={() => setPanelOpen(false)}
              className="shrink-0 rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-white/16"
              aria-label="Скрыть панель"
            >
              Скрыть
            </button>
          </div>

          <p className="mt-2 text-xs leading-5 text-slate-300 md:mt-3 md:text-sm md:leading-6">
            Можно добавить несколько GPX. Каждый маршрут — своим цветом на карте.
          </p>

          <input
            ref={fileInputRef}
            type="file"
            accept=".gpx,application/gpx+xml,text/xml,application/xml"
            multiple
            className="sr-only"
            onChange={(event) => {
              const files = event.target.files;
              if (files?.length) void loadFiles(files);
              event.target.value = "";
            }}
          />

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            onDragOver={(event) => {
              event.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setIsDragging(false);
              const files = event.dataTransfer.files;
              if (files.length) void loadFiles(files);
            }}
            className={`mt-4 block w-full rounded-2xl border px-4 py-4 text-left transition md:mt-5 md:px-5 md:py-6 ${
              isDragging
                ? "border-orange-300 bg-orange-300/18"
                : "border-white/15 bg-white/8 hover:border-orange-300/70 hover:bg-white/12"
            }`}
          >
            <span className="block text-sm font-semibold text-white">
              {tracks.length ? "Добавить GPX" : "Выбрать GPX-файл"}
            </span>
            <span className="mt-1 block text-xs text-slate-400">
              один или несколько файлов, можно перетащить
            </span>
          </button>

          {error && (
            <p className="mt-3 rounded-xl border border-red-400/30 bg-red-500/12 px-3 py-2 text-sm text-red-100">
              {error}
            </p>
          )}

          {tracks.length > 0 && (
            <div className="mt-3 space-y-2 md:mt-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-500">
                  Маршруты
                </p>
                <button
                  type="button"
                  onClick={clearTracks}
                  className="text-xs text-slate-400 hover:text-slate-200"
                >
                  Очистить все
                </button>
              </div>
              {tracks.map((track) => {
                const isActive = track.id === activeTrack?.id;
                const isEnriching = enrichingIds.includes(track.id);
                return (
                  <div
                    key={track.id}
                    className={`rounded-2xl border p-3 transition ${
                      isActive
                        ? "border-orange-300/40 bg-white/10"
                        : "border-white/10 bg-black/35 hover:bg-white/8"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setActiveId(track.id)}
                      className="flex w-full items-start gap-3 text-left"
                    >
                      <span
                        className="mt-1 h-3 w-3 shrink-0 rounded-full"
                        style={{ backgroundColor: track.color }}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold text-white">
                          {track.name}
                        </span>
                        <span className="mt-0.5 block truncate text-xs text-slate-400">
                          {formatDistance(track.distanceM)}
                          {isEnriching ? " · высоты…" : ""}
                        </span>
                      </span>
                    </button>
                    <div className="mt-2 flex flex-wrap gap-2 pl-6">
                      <button
                        type="button"
                        onClick={() => fitTracks([track])}
                        className="rounded-full border border-white/15 bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-white/16"
                      >
                        Показать
                      </button>
                      <button
                        type="button"
                        onClick={() => removeTrack(track.id)}
                        className="rounded-full border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-slate-300 hover:bg-white/10"
                      >
                        Удалить
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {activeTrack && (
            <div className="mt-3 rounded-2xl border border-white/10 bg-black/35 p-3 md:mt-4 md:p-4">
              <p className="truncate text-xs text-slate-400 md:text-sm">{activeTrack.fileName}</p>
              {activeEnriching && (
                <p className="mt-3 rounded-xl border border-orange-300/25 bg-orange-400/10 px-3 py-2 text-xs text-orange-100">
                  Подтягиваем высоты с карты…
                </p>
              )}
              {elevationLabel && !activeEnriching && (
                <p className="mt-3 text-xs text-slate-400">Высоты: {elevationLabel}</p>
              )}
              <div className="mt-4 grid grid-cols-2 gap-2">
                {stats.map((item) => (
                  <div key={item.label} className="rounded-xl bg-white/8 px-3 py-2">
                    <p className="text-[10px] uppercase tracking-[0.18em] text-slate-500">
                      {item.label}
                    </p>
                    <p className="mt-1 text-sm font-semibold text-slate-100">{item.value}</p>
                  </div>
                ))}
              </div>
              <div className="mt-3 rounded-xl bg-white/8 px-3 py-2 text-xs leading-5 text-slate-300">
                <div>Начало: {formatDate(activeTrack.startedAt)}</div>
                <div>Финиш: {formatDate(activeTrack.finishedAt)}</div>
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => fitTracks(tracks)}
                  className="rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/16"
                >
                  Все маршруты
                </button>
                <button
                  type="button"
                  onClick={() => fitTracks([activeTrack])}
                  className="rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/16"
                >
                  Этот маршрут
                </button>
                <button
                  type="button"
                  onClick={() => focusStart(activeTrack)}
                  className="rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/16"
                >
                  К старту
                </button>
                <button
                  type="button"
                  onClick={() => focusFinish(activeTrack)}
                  className="rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/16"
                >
                  К финишу
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="absolute bottom-4 right-4 z-10 hidden rounded-2xl border border-white/10 bg-black/55 px-4 py-3 text-xs leading-5 text-slate-300 backdrop-blur-xl md:block">
          <div>Колесо: масштаб</div>
          <div>ПКМ/двумя пальцами: вращение и наклон</div>
          <div>Рельеф: satellite + DEM terrain</div>
          <div>Названия: Esri + OpenStreetMap</div>
        </div>
      </section>
    </main>
  );
}
