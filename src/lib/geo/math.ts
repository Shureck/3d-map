export type LonLat = [number, number];

const EARTH_RADIUS_M = 6371000;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export function haversineDistanceM(a: LonLat, b: LonLat): number {
  const [lon1, lat1] = a;
  const [lon2, lat2] = b;
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const la1 = lat1 * DEG_TO_RAD;
  const la2 = lat2 * DEG_TO_RAD;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

export function bearingDeg(a: LonLat, b: LonLat): number {
  const [lon1, lat1] = a.map((v) => v * DEG_TO_RAD) as LonLat;
  const [lon2, lat2] = b.map((v) => v * DEG_TO_RAD) as LonLat;
  const y = Math.sin(lon2 - lon1) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(lon2 - lon1);
  return (Math.atan2(y, x) * RAD_TO_DEG + 360) % 360;
}

export function cumulativeDistances(points: LonLat[]): number[] {
  const result = [0];
  for (let i = 1; i < points.length; i += 1) {
    result.push(result[i - 1] + haversineDistanceM(points[i - 1], points[i]));
  }
  return result;
}
