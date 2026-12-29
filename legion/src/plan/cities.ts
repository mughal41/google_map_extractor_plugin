import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { COUNTRY_ORDER } from './categories.ts';
import { cityTiles } from './tiles.ts';

export interface City { name: string; state: string; population: number; lat: number; lng: number }

let cache: Record<string, City[]> | undefined;

/** Bundled GeoNames list (CC BY 4.0): towns with 500+ people, largest first per country. */
export function allCities(): Record<string, City[]> {
  cache ??= JSON.parse(gunzipSync(readFileSync(new URL('./places.json.gz', import.meta.url))).toString('utf8')) as Record<string, City[]>;
  return cache;
}

/** Tells apart towns that share a name, such as the Springfields. */
export const cityLabel = (city: City): string => (city.state && city.state !== city.name ? `${city.name}, ${city.state}` : city.name);

export interface Area { id: number; country: string; name: string; population: number; tiles: number[]; within: number | null }

/**
 * Every country and town in collecting order. Each map tile goes to the first town that
 * reaches it; a town left without tiles is collected with the neighbour that has its centre.
 */
export function planWorld(cities: Record<string, City[]> = allCities()): { countries: string[]; areas: Area[] } {
  const people = (name: string) => cities[name]!.reduce((sum, c) => sum + c.population, 0);
  const rank = (name: string) => (COUNTRY_ORDER.includes(name) ? COUNTRY_ORDER.indexOf(name) : COUNTRY_ORDER.length);
  const names = Object.keys(cities).filter((c) => cities[c]!.length)
    .map((name) => ({ name, rank: rank(name), people: people(name) }))
    .sort((a, b) => a.rank - b.rank || b.people - a.people).map((c) => c.name);
  const owner = new Map<string, number>();
  const areas: Area[] = [];
  for (const country of names) {
    for (const city of [...cities[country]!].sort((a, b) => b.population - a.population)) {
      const id = areas.length + 1;
      const own: number[] = [];
      const reached = cityTiles(city);
      for (const { x, y } of reached) {
        if (owner.has(`${x}/${y}`)) continue;
        owner.set(`${x}/${y}`, id);
        own.push(x, y);
      }
      areas.push({
        id, country: country.trim(), name: cityLabel(city), population: city.population, tiles: own,
        within: own.length ? null : owner.get(`${reached[0]!.x}/${reached[0]!.y}`)!,
      });
    }
  }
  return { countries: names.map((n) => n.trim()), areas };
}
