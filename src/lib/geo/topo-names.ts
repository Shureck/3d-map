import type { FeatureCollection, Point } from "geojson";

type Bbox = [[number, number], [number, number]];

type OverpassElement = {
  type: "node" | "way" | "relation";
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
};

const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];

function expandBounds(bounds: Bbox, padding = 0.12): Bbox {
  const [[minLon, minLat], [maxLon, maxLat]] = bounds;
  return [
    [minLon - padding, minLat - padding],
    [maxLon + padding, maxLat + padding],
  ];
}

function elementKind(tags: Record<string, string>): string {
  if (tags.natural === "peak" || tags.natural === "volcano") return "peak";
  if (tags.natural === "saddle") return "saddle";
  if (tags.place) return "place";
  if (tags.waterway) return "waterway";
  if (tags.natural === "water") return "water";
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

  return `
[out:json][timeout:25];
(
  node["name"]["natural"="peak"](${south},${west},${north},${east});
  node["name"]["natural"="volcano"](${south},${west},${north},${east});
  node["name"]["natural"="saddle"](${south},${west},${north},${east});
  node["name"]["place"~"city|town|village|hamlet|locality|suburb|neighbourhood"](${south},${west},${north},${east});
  way["name"]["natural"="water"](${south},${west},${north},${east});
  way["name"]["waterway"~"river|stream"](${south},${west},${north},${east});
);
out center 150;
`.trim();
}

export async function fetchTopographicNames(bounds: Bbox): Promise<FeatureCollection<Point>> {
  const query = buildQuery(expandBounds(bounds));
  let lastError: unknown = null;

  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        },
        body: new URLSearchParams({ data: query }).toString(),
      });
      if (!res.ok) throw new Error(`Overpass ${res.status}`);
      const data = (await res.json()) as { elements?: OverpassElement[] };
      const seen = new Set<string>();
      const features = (data.elements ?? [])
        .map((element) => {
          const name = element.tags?.name?.trim();
          const coords = elementCoords(element);
          if (!name || !coords) return null;
          const kind = elementKind(element.tags ?? {});
          const key = `${name}:${coords[0].toFixed(3)}:${coords[1].toFixed(3)}`;
          if (seen.has(key)) return null;
          seen.add(key);
          return {
            type: "Feature" as const,
            properties: { name, kind },
            geometry: { type: "Point" as const, coordinates: coords },
          };
        })
        .filter((feature): feature is NonNullable<typeof feature> => feature != null);

      return { type: "FeatureCollection", features };
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError instanceof Error ? lastError : new Error("Overpass unavailable");
}
