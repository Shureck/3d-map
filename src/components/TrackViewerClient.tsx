"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { XMLParser } from "fast-xml-parser";
import Map, { Marker, type MapRef } from "react-map-gl/maplibre";
import type { FeatureCollection, LineString } from "geojson";
import {
  fetchOpenMeteoElevations,
  interpolateElevations,
  queryMapElevations,
  sampleCoords,
} from "@/lib/geo/elevation";
import type { LonLat } from "@/lib/geo/math";
import { bearingDeg, cumulativeDistances } from "@/lib/geo/math";
import "maplibre-gl/dist/maplibre-gl.css";

type TrackPoint = {
  lon: number;
  lat: number;
  ele: number | null;
  time: string | null;
};

type ElevationSource = "gpx" | "map" | "mixed";

type LoadedTrack = {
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
  },
  layers: [
    {
      id: "satellite",
      type: "raster" as const,
      source: "satellite",
    },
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
  meta: Pick<LoadedTrack, "name" | "fileName" | "startedAt" | "finishedAt" | "elevationSource">,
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

function collectPointsFromGpx(xml: string, fileName: string): LoadedTrack {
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

function routeBearing(points: TrackPoint[]): number {
  const start = points[0];
  const end = points.at(-1);
  if (!start || !end) return -25;
  return bearingDeg([start.lon, start.lat], [end.lon, end.lat]) - 30;
}

export function TrackViewerClient() {
  const mapRef = useRef<MapRef | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [track, setTrack] = useState<LoadedTrack | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [isLoadingElevation, setIsLoadingElevation] = useState(false);
  const [panelOpen, setPanelOpen] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const routeGeoJson = useMemo<FeatureCollection<LineString>>(
    () => ({
      type: "FeatureCollection",
      features: track
        ? [
            {
              type: "Feature",
              properties: { name: track.name },
              geometry: {
                type: "LineString",
                coordinates: track.points.map((point) => [point.lon, point.lat]),
              },
            },
          ]
        : [],
    }),
    [track],
  );

  const loadFile = useCallback(async (file: File) => {
    setError(null);
    try {
      const text = await file.text();
      const parsed = collectPointsFromGpx(text, file.name);
      setTrack(parsed);
      if (elevationCoverage(parsed.points) < 0.9) {
        setIsLoadingElevation(true);
      }
    } catch (cause) {
      setTrack(null);
      setIsLoadingElevation(false);
      setError(cause instanceof Error ? cause.message : "Не удалось прочитать файл.");
    }
  }, []);

  const fitTrack = useCallback(
    (animate = true) => {
      if (!track) return;
      const map = mapRef.current?.getMap();
      if (!map) return;
      map.fitBounds(boundsFor(track.points), {
        padding: { top: 90, right: 90, bottom: 90, left: 90 },
        pitch: 62,
        bearing: routeBearing(track.points),
        duration: animate ? 1200 : 0,
      } as never);
    },
    [track],
  );

  const focusStart = useCallback(() => {
    if (!track) return;
    const start = track.points[0];
    mapRef.current?.flyTo({
      center: [start.lon, start.lat],
      zoom: 14.5,
      pitch: 70,
      bearing: routeBearing(track.points),
      duration: 1000,
    });
  }, [track]);

  const focusFinish = useCallback(() => {
    if (!track) return;
    const finish = track.points.at(-1);
    if (!finish) return;
    mapRef.current?.flyTo({
      center: [finish.lon, finish.lat],
      zoom: 14.5,
      pitch: 70,
      bearing: routeBearing(track.points),
      duration: 1000,
    });
  }, [track]);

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
              "line-color": "#ff8a3d",
              "line-width": 12,
              "line-opacity": 0.34,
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
              "line-color": "#ffb45a",
              "line-width": 4.5,
              "line-opacity": 1,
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
    if (!mapReady || !track || !isLoadingElevation) return;

    let cancelled = false;
    const run = async () => {
      try {
        const map = mapRef.current?.getMap() ?? null;
        if (map) {
          map.fitBounds(boundsFor(track.points), {
            padding: { top: 90, right: 90, bottom: 90, left: 90 },
            pitch: 62,
            bearing: routeBearing(track.points),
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

        const enriched = await enrichTrackElevations(track, map);
        if (cancelled) return;
        setTrack(enriched);
      } catch (cause) {
        if (cancelled) return;
        setError(
          cause instanceof Error
            ? cause.message
            : "Не удалось подтянуть высоты с карты.",
        );
      } finally {
        if (!cancelled) setIsLoadingElevation(false);
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [isLoadingElevation, mapReady, track]);

  useEffect(() => {
    if (!mapReady || !track || isLoadingElevation) return;
    fitTrack(false);
  }, [fitTrack, isLoadingElevation, mapReady, track]);

  useEffect(() => {
    if (!mapReady) return;
    const map = mapRef.current?.getMap();
    if (!map) return;
    const timer = window.setTimeout(() => map.resize(), 220);
    return () => window.clearTimeout(timer);
  }, [mapReady, panelOpen]);

  const elevationLabel =
    track?.elevationSource === "gpx"
      ? "из GPX"
      : track?.elevationSource === "mixed"
        ? "GPX + карта"
        : track?.elevationSource === "map"
          ? "с карты"
          : null;

  const stats = [
    { label: "Длина", value: track ? formatDistance(track.distanceM) : "—" },
    { label: "Точек", value: track ? track.points.length.toLocaleString("ru-RU") : "—" },
    { label: "Набор", value: track ? formatElevation(track.gainM) : "—" },
    { label: "Сброс", value: track ? formatElevation(track.lossM) : "—" },
    { label: "Мин. высота", value: track ? formatElevation(track.minEle) : "—" },
    { label: "Макс. высота", value: track ? formatElevation(track.maxEle) : "—" },
  ];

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
          {track && (
            <>
              <Marker longitude={track.points[0].lon} latitude={track.points[0].lat}>
                <div className="rounded-full border border-white/70 bg-emerald-400 px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-black shadow-[0_0_18px_rgba(52,211,153,0.7)]">
                  Старт
                </div>
              </Marker>
              <Marker longitude={track.points.at(-1)!.lon} latitude={track.points.at(-1)!.lat}>
                <div className="rounded-full border border-white/70 bg-orange-400 px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-black shadow-[0_0_18px_rgba(251,146,60,0.7)]">
                  Финиш
                </div>
              </Marker>
            </>
          )}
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
            {track ? track.name : "Загрузить GPX"}
          </button>
        )}

        <div
          className={`absolute z-10 transition-all duration-300 ease-out ${
            panelOpen
              ? "pointer-events-auto translate-y-0 opacity-100"
              : "pointer-events-none translate-y-4 opacity-0"
          } inset-x-3 bottom-3 max-h-[min(68vh,560px)] w-auto overflow-y-auto rounded-3xl border border-white/12 bg-black/72 p-4 shadow-2xl shadow-black/40 backdrop-blur-xl md:inset-x-auto md:bottom-auto md:left-6 md:top-6 md:max-h-[calc(100vh-3rem)] md:w-[min(420px,calc(100vw-2rem))] md:p-5`}
          aria-hidden={!panelOpen}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-[10px] uppercase tracking-[0.28em] text-orange-300 md:text-xs md:tracking-[0.32em]">
                3D Track Viewer
              </p>
              <h1 className="mt-2 text-xl font-semibold leading-tight text-white md:mt-3 md:text-3xl lg:text-4xl">
                {track ? track.name : "Загрузите трек"}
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
            GPX читается локально. Если высот нет — подтягиваются с DEM-карты.
          </p>

          <input
            ref={fileInputRef}
            type="file"
            accept=".gpx,application/gpx+xml,text/xml,application/xml"
            className="sr-only"
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void loadFile(file);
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
              const file = event.dataTransfer.files[0];
              if (file) void loadFile(file);
            }}
            className={`mt-4 block w-full rounded-2xl border px-4 py-4 text-left transition md:mt-5 md:px-5 md:py-6 ${
              isDragging
                ? "border-orange-300 bg-orange-300/18"
                : "border-white/15 bg-white/8 hover:border-orange-300/70 hover:bg-white/12"
            }`}
          >
            <span className="block text-sm font-semibold text-white">Выбрать GPX-файл</span>
            <span className="mt-1 block text-xs text-slate-400">
              или перетащите запись трека в эту область
            </span>
          </button>

          {error && (
            <p className="mt-3 rounded-xl border border-red-400/30 bg-red-500/12 px-3 py-2 text-sm text-red-100">
              {error}
            </p>
          )}

          {track && (
            <div className="mt-3 rounded-2xl border border-white/10 bg-black/35 p-3 md:mt-4 md:p-4">
              <p className="truncate text-xs text-slate-400 md:text-sm">{track.fileName}</p>
              {isLoadingElevation && (
                <p className="mt-3 rounded-xl border border-orange-300/25 bg-orange-400/10 px-3 py-2 text-xs text-orange-100">
                  Подтягиваем высоты с карты…
                </p>
              )}
              {elevationLabel && !isLoadingElevation && (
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
                <div>Начало: {formatDate(track.startedAt)}</div>
                <div>Финиш: {formatDate(track.finishedAt)}</div>
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => fitTrack()}
                  className="rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/16"
                >
                  Весь маршрут
                </button>
                <button
                  type="button"
                  onClick={focusStart}
                  className="rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/16"
                >
                  К старту
                </button>
                <button
                  type="button"
                  onClick={focusFinish}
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
        </div>
      </section>
    </main>
  );
}
