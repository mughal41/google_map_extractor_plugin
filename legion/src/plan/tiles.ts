/** Web-Mercator tiles. A search job is one category on one tile, so two cities never search the same area twice. */
export interface Tile { z: number; x: number; y: number }

/** About 17 km across in Pakistan. Dense tiles split, so starting large only saves searches. */
export const BASE_ZOOM = 11;
export const MAX_ZOOM = 16;
/** At this offset a tile is about 720 px wide, so it just fits the worker's 1280x800 window. */
const VIEW_ZOOM_OFFSET = 1.5;
const KM_PER_DEGREE = 111.32;

const clampLat = (lat: number) => Math.max(-85, Math.min(85, lat));

export function tileAt(lat: number, lng: number, z: number): Tile {
  const n = 2 ** z;
  const rad = (clampLat(lat) * Math.PI) / 180;
  const clamp = (v: number) => Math.max(0, Math.min(n - 1, Math.floor(v)));
  return {
    z,
    x: clamp(((lng + 180) / 360) * n),
    y: clamp(((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * n),
  };
}

export function tileCenter({ z, x, y }: Tile): { lat: number; lng: number } {
  const n = 2 ** z;
  return {
    lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n))) * 180) / Math.PI,
    lng: ((x + 0.5) / n) * 360 - 180,
  };
}

export function childTiles({ z, x, y }: Tile): Tile[] {
  if (z >= MAX_ZOOM) return [];
  return [[0, 0], [1, 0], [0, 1], [1, 1]].map(([dx, dy]) => ({ z: z + 1, x: x * 2 + dx!, y: y * 2 + dy! }));
}

/** Rough city radius: about 1.5 km at 20,000 people, 10 km at a million, never above 20 km. */
export function cityRadiusKm(population: number): number {
  return Math.min(20, Math.max(1, 0.0105 * Math.sqrt(Math.max(0, population))));
}

/** Tiles touching the city's square, nearest to the centre first. */
export function cityTiles(city: { lat: number; lng: number; population: number }, z = BASE_ZOOM): Tile[] {
  const dLat = cityRadiusKm(city.population) / KM_PER_DEGREE;
  const dLng = dLat / Math.cos((clampLat(city.lat) * Math.PI) / 180);
  const nw = tileAt(city.lat + dLat, Math.max(-180, city.lng - dLng), z);
  const se = tileAt(city.lat - dLat, Math.min(179.999, city.lng + dLng), z);
  const mid = tileAt(city.lat, city.lng, z);
  const tiles: Tile[] = [];
  for (let x = nw.x; x <= se.x; x += 1) for (let y = nw.y; y <= se.y; y += 1) tiles.push({ z, x, y });
  const distance = (t: Tile) => (t.x - mid.x) ** 2 + (t.y - mid.y) ** 2;
  return tiles.sort((a, b) => distance(a) - distance(b));
}

const FULL_AT = 100;
const FAR_IN_TILES = 2;
const FAR_ALLOWED = 5;

/**
 * Whether a tile hides more places than Google showed (it stops at about 120).
 * Once Google runs out of local results it pads the list with distant ones, so
 * a long list with several far places in it is complete, not full.
 */
export function isTileFull(tile: Tile, places: readonly { lat: number; lng: number }[]): boolean {
  if (places.length < FULL_AT) return false;
  const center = tileCenter(tile);
  const width = 360 / 2 ** tile.z;
  const height = width * Math.cos((center.lat * Math.PI) / 180);
  const far = places.filter((p) =>
    Math.max(Math.abs(p.lng - center.lng) / width, Math.abs(p.lat - center.lat) / height) > FAR_IN_TILES);
  return far.length < FAR_ALLOWED;
}

export function searchUrl(query: string, tile: Tile): string {
  const { lat, lng } = tileCenter(tile);
  return `https://www.google.com/maps/search/${encodeURIComponent(query)}/@${lat.toFixed(6)},${lng.toFixed(6)},${tile.z + VIEW_ZOOM_OFFSET}z?hl=en`;
}
