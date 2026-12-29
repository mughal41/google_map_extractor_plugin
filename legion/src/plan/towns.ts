// @ts-expect-error The dashboard's files have no types.
import { FLAGS } from '../../public/flags.js';
import { allCities, type City } from './cities.ts';
import { cityRadiusKm } from './tiles.ts';

const COUNTRY_CODES = FLAGS as Record<string, string>;
const KM_PER_DEGREE = 111.32;
const FAR_KM = 60;
type Town = City & { country: string };
let grid: Map<string, Town[]> | undefined;

/** The town a point belongs to: the nearest one, measured in sizes of the town. */
export function townAt(lat: number, lng: number): Town | null {
  if (!grid) {
    grid = new Map();
    for (const [country, cities] of Object.entries(allCities())) {
      for (const city of cities) {
        const key = `${Math.floor(city.lat)}/${Math.floor(city.lng)}`;
        const cell = grid.get(key);
        if (cell) cell.push({ ...city, country: country.trim() }); else grid.set(key, [{ ...city, country: country.trim() }]);
      }
    }
  }
  let best: Town | null = null;
  let least = Infinity;
  for (let y = -1; y <= 1; y += 1) {
    for (let x = -1; x <= 1; x += 1) {
      for (const town of grid.get(`${Math.floor(lat) + y}/${Math.floor(lng) + x}`) ?? []) {
        const km = Math.hypot(town.lat - lat, (town.lng - lng) * Math.cos((lat * Math.PI) / 180)) * KM_PER_DEGREE;
        const reach = km / cityRadiusKm(town.population);
        if (km <= FAR_KM && reach < least) { best = town; least = reach; }
      }
    }
  }
  return best;
}

export const codeOf = (country: string): string | null => COUNTRY_CODES[country]?.toUpperCase() ?? null;
export const countryCode = (town: Town | null): string | null => town && codeOf(town.country);
