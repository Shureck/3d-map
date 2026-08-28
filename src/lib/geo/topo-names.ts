import type { Feature, FeatureCollection, Point } from "geojson";

type Bbox = [[number, number], [number, number]];

type OverpassElement = {
  type: "node" | "way" | "relation";
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
};

export type TopoKind = "peak" | "saddle" | "water" | "waterway" | "place" | "other";

export type TopoFeature = Feature<
  Point,
  {
    name: string;
    kind: TopoKind;
    priority: number;
  }
>;

const OVERPASS_ENDPOINTS = [
  "https://overpass.openstreetmap.fr/api/interpreter",
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];

const KIND_PRIORITY: Record<TopoKind, number> = {
  peak: 0,
  saddle: 1,
  water: 2,
  waterway: 3,
  place: 4,
  other: 5,
};

function expandBounds(bounds: Bbox, padding = 0.15): Bbox {
  const [[minLon, minLat], [maxLon, maxLat]] = bounds;
  return [
    [minLon - padding, minLat - padding],
    [maxLon + padding, maxLat + padding],
  ];
}

function pickName(tags: Record<string, string>): string | null {
  const candidates = [
    tags.name,
    tags["name:ru"],
    tags["name:en"],
    tags.int_name,
    tags.official_name,
  ];
  for (const value of candidates) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function elementKind(tags: Record<string, string>): TopoKind {
  if (tags.natural === "peak" || tags.natural === "volcano") return "peak";
  if (tags.natural === "saddle") return "saddle";
  if (tags.place) return "place";
  if (tags.waterway) return "waterway";
  if (tags.natural === "water" || tags.water === "lake" || tags.water === "reservoir") {
    return "water";
  }
  return "other";
}

function elementCoords(element: OverpassElement): [number, number] | null {
  if (element.lat != null && element.lon != null) return [element.lon, element.lat];
  if (element.center) return [element.center.lon, element.center.lat];
  return null;
}

function buildQuery(bounds: Bbox): string {
  const [[minLon, minLat], [maxLon, maxLat]] = bounds;
  const south = minLat.toFixed(5);
  const west = minLon.toFixed(5);
  const north = maxLat.toFixed(5);
  const east = maxLon.toFixed(5);

  return `[out:json][timeout:45];
(
  node["natural"~"peak|volcano|saddle"](${south},${west},${north},${east});
  node["place"~"city|town|village|hamlet|locality|suburb|neighbourhood|isolated_dwelling"](${south},${west},${north},${east});
  way["natural"="water"](${south},${west},${north},${east});
  way["water"~"lake|reservoir"](${south},${west},${north},${east});
  relation["natural"="water"](${south},${west},${north},${east});
  relation["water"~"lake|reservoir"](${south},${west},${north},${east});
  way["waterway"~"river|stream"](${south},${west},${north},${east});
);
out tags center 320;`;
}

async function requestOverpass(endpoint: string, query: string): Promise<{ elements?: OverpassElement[] }> {
  const headers = {
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    "User-Agent": "3d-map-viewer/1.0",
    Accept: "*/*",
  };
  const body = new URLSearchParams({ data: query }).toString();

  let response = await fetch(endpoint, { method: "POST", headers, body });
  if (response.status === 406) {
    response = await fetch(`${endpoint}?data=${encodeURIComponent(query)}`, {
      method: "GET",
      headers: { "User-Agent": headers["User-Agent"], Accept: "*/*" },
    });
  }
  if (!response.ok) throw new Error(`Overpass ${response.status}`);
  return (await response.json()) as { elements?: OverpassElement[] };
}

function toFeatures(elements: OverpassElement[]): TopoFeature[] {
  const seen = new Set<string>();
  const features: TopoFeature[] = [];

  for (const element of elements) {
    const tags = element.tags ?? {};
    const name = pickName(tags);
    const coords = elementCoords(element);
    if (!name || !coords) continue;

    const kind = elementKind(tags);
    if (kind === "other") continue;

    const key = `${kind}:${name}:${coords[0].toFixed(3)}:${coords[1].toFixed(3)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    features.push({
      type: "Feature",
      properties: { name, kind, priority: KIND_PRIORITY[kind] },
      geometry: { type: "Point", coordinates: coords },
    });
  }

  return features.sort((a, b) => {
    if (a.properties.priority !== b.properties.priority) {
      return a.properties.priority - b.properties.priority;
    }
    return a.properties.name.localeCompare(b.properties.name, "ru");
  });
}

export function selectTopoLabels(features: TopoFeature[], zoom: number, limit = 120): TopoFeature[] {
  if (zoom < 8) return [];
  const cap = zoom < 11 ? 50 : zoom < 13 ? 90 : limit;
  return features.slice(0, cap);
}

export async function fetchTopographicNames(bounds: Bbox): Promise<FeatureCollection<Point>> {
  const query = buildQuery(expandBounds(bounds));
  let lastError: unknown = null;

  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const data = await requestOverpass(endpoint, query);
      return { type: "FeatureCollection", features: toFeatures(data.elements ?? []) };
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Overpass unavailable");
}

export function topoLabelColor(kind: TopoKind): string {
  switch (kind) {
    case "peak":
      return "#fff4dc";
    case "water":
    case "waterway":
      return "#b8e6ff";
    case "place":
      return "#eef3f8";
    default:
      return "#d8e2ea";
  }
}
