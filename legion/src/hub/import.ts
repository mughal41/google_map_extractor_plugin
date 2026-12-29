/** Takes over the CSV files of the old extractor. They fill gaps and never replace what Legion collected. */
import type pg from 'pg';
import { facts, listedCategory, PHONE } from '../maps/visible.ts';
import { countryCode, townAt } from '../plan/towns.ts';
import { placeSchema, type Place } from '../protocol.ts';
import { transaction } from './db.ts';
import { fillGaps } from './gaps.ts';

/** Stands where a soldier's name stands. Together with last_seen before first_seen it marks a place Legion has not visited yet. */
export const IMPORTED = 'Import';

export interface OldPlace extends Place { seenAt: string }

export function* csvRows(text: string): Generator<string[]> {
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\n') {
      row.push(cell.replace(/\r$/, ''));
      yield row;
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) yield [...row, cell];
}

/** What Google calls a place, and the Legion category it would be found under. The first match counts. */
const FOUND_UNDER: [RegExp, string][] = [
  [/animal hospital|veterinar/i, 'veterinary_clinics'],
  [/supplier|wholesale|manufactur|equipment|school supply/i, ''],
  [/hospital$/i, 'hospitals'],
  [/^(medical|dental|walk-in|skin care|pain control|women's health|mental health|physical therapy|fertility|travel) (clinic|center)$|^urgent care center$/i, 'clinics'],
  [/^(pharmacy|drug store)$/i, 'pharmacies'],
  [/supermarket|^grocery store$|hypermarket/i, 'supermarkets'],
  [/^gas station$/i, 'gas_stations'],
  [/^atm$/i, 'atms'],
  [/\bbank$/i, 'banks'],
  [/^police station$/i, 'police_stations'],
  [/^fire station$/i, 'fire_stations'],
  [/restaurant$/i, 'restaurants'],
  [/^(cafe|coffee shop)$/i, 'cafes'],
  [/bakery$|^(cake|bagel) shop$|^patisserie$/i, 'bakeries'],
  [/^((elementary|middle|high|secondary|higher secondary|international|general education|government|private|public|religious|boarding) school|school)$/i, 'schools'],
  [/^(dentist|cosmetic dentist)$/i, 'dentists'],
  [/^medical laboratory$/i, 'medical_laboratories'],
  [/^bus (station|stop)$/i, 'bus_stations'],
  [/^train station$/i, 'train_stations'],
  [/^post office$/i, 'post_offices'],
  [/^(mosque|church|.* church|temple|synagogue|place of worship)$/i, 'places_of_worship'],
  [/^(auto repair shop|mechanic|car repair and maintenance service)$/i, 'car_repair'],
  [/^(mobile|cell) phone repair shop$/i, 'mobile_phone_repair'],
  [/^(beauty|nail|hair) salon$/i, 'beauty_salons'],
  [/^barber shop$/i, 'barber_shops'],
  [/^(gym|fitness center)$/i, 'gyms'],
  [/^(laundromat|laundry|laundry service|dry cleaner)$/i, 'laundry_services'],
  [/^plumber$/i, 'plumbers'],
  [/^electrician$/i, 'electricians'],
  [/^hardware store$/i, 'hardware_stores'],
  [/hotel$|^(motel|hostel|guest house|lodging)$/i, 'hotels'],
  [/clothing store$/i, 'clothing_stores'],
  [/^electronics store$/i, 'electronics_stores'],
  [/furniture store$/i, 'furniture_stores'],
  [/attorney$|^(lawyer|law firm)$/i, 'lawyers'],
  [/^(real estate|commercial real estate|industrial real estate) agency$/i, 'real_estate_agencies'],
  [/^(park|city park)$/i, 'parks'],
  [/^(movie theater|cinema)$/i, 'cinemas'],
];
export const foundUnder = (category: string | undefined): string | null =>
  (category && FOUND_UNDER.find(([pattern]) => pattern.test(category))?.[1]) || null;

function oldPlace(row: Record<string, string | undefined>): OldPlace | null {
  const value = (key: string) => row[`g_${key}`]?.trim() || null;
  let more: { current_status?: string; review_count?: number; accessibility?: string[] } = {};
  try { more = JSON.parse(value('additional_info') ?? '{}') as typeof more; } catch { /* One broken cell is no reason to lose the place. */ }
  const lat = Number(value('lat') ?? NaN);
  const lng = Number(value('lng') ?? NaN);
  const town = Number.isFinite(lat) && Number.isFinite(lng) ? townAt(lat, lng) : null;
  const { price, amenities, isHotel } = facts(more.accessibility ?? []);
  const image = value('image_url');
  const type = listedCategory(value('category') ?? '') ?? (isHotel ? 'Hotel' : null);
  const street = value('street') ?? value('neighborhood');
  const seen = new Date(row.verified_at ?? NaN);
  const rating = Number(value('rating') ?? NaN);
  const parsed = placeSchema.safeParse({
    placeId: value('place_id') ?? /!19s(ChI[\w-]+)/.exec(row.g_maps_url ?? '')?.[1],
    // Written as ="123" to keep spreadsheets from rounding it.
    cid: value('cid')?.replace(/^="(\d+)"$/, '$1') ?? null,
    name: value('name'), categories: type ? [type] : [],
    address: value('address') ?? street, street, city: value('city') ?? town?.name ?? null, postalCode: value('postal_code'),
    countryCode: value('country_code')?.toUpperCase() ?? countryCode(town),
    lat, lng, phone: value('phone')?.replace(/^'/, '') ?? PHONE.exec(more.current_status ?? '')?.[1] ?? null, website: value('website'),
    rating: rating > 0 ? rating : null, reviewCount: Number.isInteger(more.review_count) ? more.review_count : null,
    hours: null, timezone: null,
    // The rest are Google's placeholder icons.
    imageUrl: image && /^https:\/\/[\w-]+\.(googleusercontent|ggpht)\.com\//.test(image) ? image : null,
    amenities,
    closed: value('permanently_closed') === 'true' ? 'permanently' : value('temporarily_closed') === 'true' ? 'temporarily' : null,
    extra: price ? { price } : null,
  });
  return parsed.success && !Number.isNaN(seen.getTime()) ? { ...parsed.data, seenAt: seen.toISOString() } : null;
}

/** Reads one file, or several in a row, each with its own heading. The newest line of a place wins, and older ones fill its gaps. */
export function readOldPlaces(text: string): { places: OldPlace[]; rows: number; unusable: number } {
  const places = new Map<string, OldPlace>();
  let heading: string[] | null = null;
  let rows = 0;
  let unusable = 0;
  for (const cells of csvRows(text)) {
    if (cells.length < 2) continue;
    if (/^\uFEFF?g_place_id$/.test(cells[0]!)) { heading = ['g_place_id', ...cells.slice(1)]; continue; }
    if (!heading) continue;
    rows += 1;
    const place = oldPlace(Object.fromEntries(heading.map((name, i) => [name, cells[i]])));
    if (!place) { unusable += 1; continue; }
    const other = places.get(place.placeId);
    const [newer, older] = other && other.seenAt > place.seenAt ? [other, place] : [place, other];
    places.set(place.placeId, older ? {
      ...older, ...Object.fromEntries(Object.entries(newer).filter(([key, v]) => v !== null && !(key === 'categories' && !(v as string[]).length))),
      // An old "closed" does not outlive a newer visit.
      closed: newer.closed,
    } as OldPlace : place);
  }
  return { places: [...places.values()], rows, unusable };
}

class OnlyChecking extends Error {}

export async function importPlaces(pool: pg.Pool, places: readonly OldPlace[], checkOnly = false): Promise<{ added: number; known: number }> {
  const sorted = [...places].sort((a, b) => (a.placeId < b.placeId ? -1 : 1))
    .map((p) => ({ ...p, category: foundUnder(p.categories[0]) }));
  let added = 0;
  try {
    await transaction(pool, async (tx) => {
      for (let i = 0; i < sorted.length; i += 1000) {
        const slice = sorted.slice(i, i + 1000);
        // first_seen is the day of the import, so the next backup saves these places too.
        added += await fillGaps(tx, slice, IMPORTED);
        await tx.query(
          `insert into place_categories (place_id, category)
           select r."placeId", r.category from jsonb_to_recordset($1::jsonb) as r("placeId" text, category text) join categories c on c.id = r.category
           on conflict do nothing`, [JSON.stringify(slice)]);
      }
      if (checkOnly) throw new OnlyChecking();
    });
  } catch (error) {
    if (!(error instanceof OnlyChecking)) throw error;
  }
  return { added, known: places.length - added };
}
