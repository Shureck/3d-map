import type { LonLat } from "./math";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sampleCoords(coords: LonLat[], maxSamples: number): LonLat[] {
  if (coords.length <= maxSamples) return coords;
  const step = (coords.length - 1) / (maxSamples - 1);
  const out: LonLat[] = [];
  for (let i = 0; i < maxSamples; i += 1) {
    out.push(coords[Math.round(i * step)]);
  }
  return out;
}

export async function fetchOpenMeteoElevations(coords: LonLat[]): Promise<number[]> {
  const batchSize = 40;
  const out: number[] = [];
  for (let i = 0; i < coords.length; i += batchSize) {
    if (i > 0) await sleep(400);
    const batch = coords.slice(i, i + batchSize);
    const lats = batch.map((c) => c[1].toFixed(5)).join(",");
    const lons = batch.map((c) => c[0].toFixed(5)).join(",");
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lons}`;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const res = await fetch(url);
        if (res.status === 429) {
          await sleep(1000 * (attempt + 1));
          continue;
        }
        if (!res.ok) throw new Error(`Open-Meteo elevation failed: ${res.status}`);
        const data = (await res.json()) as { elevation?: number[] };
        const elev = data.elevation ?? [];
        if (elev.length !== batch.length) {
          throw new Error(`Open-Meteo elevation length mismatch: ${elev.length} vs ${batch.length}`);
        }
        out.push(...elev);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        await sleep(800 * (attempt + 1));
      }
    }
    if (lastError) throw lastError;
  }
  return out;
}

export function interpolateElevations(
  coords: LonLat[],
  sampledCoords: LonLat[],
  sampledElevs: number[],
): number[] {
  if (coords.length === 0) return [];
  if (sampledCoords.length !== sampledElevs.length) {
    throw new Error("Sampled coords and elevations length mismatch");
  }
  if (sampledCoords.length === 1) {
    return coords.map(() => sampledElevs[0]);
  }

  const sampleDistances = [0];
  for (let i = 1; i < sampledCoords.length; i += 1) {
    const [lon1, lat1] = sampledCoords[i - 1];
    const [lon2, lat2] = sampledCoords[i];
    const dLat = (lat2 - lat1) * (Math.PI / 180);
    const dLon = (lon2 - lon1) * (Math.PI / 180);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * (Math.PI / 180)) *
        Math.cos(lat2 * (Math.PI / 180)) *
        Math.sin(dLon / 2) ** 2;
    sampleDistances.push(sampleDistances[i - 1] + 6371000 * 2 * Math.asin(Math.sqrt(a)));
  }

  const coordDistances = [0];
  for (let i = 1; i < coords.length; i += 1) {
    const [lon1, lat1] = coords[i - 1];
    const [lon2, lat2] = coords[i];
    const dLat = (lat2 - lat1) * (Math.PI / 180);
    const dLon = (lon2 - lon1) * (Math.PI / 180);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * (Math.PI / 180)) *
        Math.cos(lat2 * (Math.PI / 180)) *
        Math.sin(dLon / 2) ** 2;
    coordDistances.push(coordDistances[i - 1] + 6371000 * 2 * Math.asin(Math.sqrt(a)));
  }

  return coordDistances.map((distance) => {
    if (distance <= sampleDistances[0]) return sampledElevs[0];
    const last = sampleDistances.length - 1;
    if (distance >= sampleDistances[last]) return sampledElevs[last];

    let hi = 1;
    while (hi < sampleDistances.length && sampleDistances[hi] < distance) hi += 1;
    const lo = hi - 1;
    const span = sampleDistances[hi] - sampleDistances[lo];
    const t = span > 0 ? (distance - sampleDistances[lo]) / span : 0;
    return sampledElevs[lo] + (sampledElevs[hi] - sampledElevs[lo]) * t;
  });
}

type TerrainQueryable = {
  queryTerrainElevation?: (position: { lng: number; lat: number }) => number | null | undefined;
};

export function queryMapElevations(map: TerrainQueryable, coords: LonLat[]): (number | null)[] {
  if (!map.queryTerrainElevation) return coords.map(() => null);
  return coords.map(([lon, lat]) => {
    const value = map.queryTerrainElevation!({ lng: lon, lat: lat });
    return value != null && Number.isFinite(value) ? value : null;
  });
}
