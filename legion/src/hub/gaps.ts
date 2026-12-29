import type { Place } from '../protocol.ts';
import type { Tx } from './db.ts';

/**
 * Saves places of which little is known. They never replace anything fuller. With `seenAt` the look was in the past;
 * without it, it was just now, so rating, reviews and "closed" are brought up to date. Returns how many are new.
 */
export async function fillGaps(tx: Tx, places: readonly (Place & { seenAt?: string })[], foundBy: string): Promise<number> {
  if (!places.length) return 0;
  const { rows } = await tx.query<{ inserted: boolean }>(
    `insert into places as p (place_id, cid, name, categories, address, street, city, postal_code, country_code,
            lat, lng, phone, website, rating, review_count, image_url, amenities, closed, extra, found_by, last_seen)
     select r."placeId", r.cid, r.name, r.categories, r.address, r.street, r.city, r."postalCode", r."countryCode",
            r.lat, r.lng, r.phone, r.website, r.rating, r."reviewCount", r."imageUrl", r.amenities, r.closed, r.extra, $2, coalesce(r."seenAt", now())
     from jsonb_to_recordset($1::jsonb) as r("placeId" text, cid text, name text, categories text[], address text, street text,
            city text, "postalCode" text, "countryCode" text, lat float8, lng float8, phone text, website text, rating real,
            "reviewCount" int, "imageUrl" text, amenities jsonb, closed text, extra jsonb, "seenAt" timestamptz)
     on conflict (place_id) do update set
            categories   = case when cardinality(p.categories) > 0 then p.categories else excluded.categories end,
            cid          = coalesce(p.cid, excluded.cid),
            address      = coalesce(p.address, excluded.address),
            street       = coalesce(p.street, excluded.street),
            city         = coalesce(p.city, excluded.city),
            postal_code  = coalesce(p.postal_code, excluded.postal_code),
            country_code = coalesce(p.country_code, excluded.country_code),
            phone        = coalesce(p.phone, excluded.phone),
            website      = coalesce(p.website, excluded.website),
            rating       = case when $3 then coalesce(excluded.rating, p.rating) else coalesce(p.rating, excluded.rating) end,
            review_count = case when $3 then coalesce(excluded.review_count, p.review_count) else coalesce(p.review_count, excluded.review_count) end,
            closed       = case when $3 then excluded.closed else p.closed end,
            last_seen    = case when $3 then now() else p.last_seen end,
            image_url    = coalesce(p.image_url, excluded.image_url),
            amenities    = coalesce(p.amenities, excluded.amenities),
            extra        = coalesce(p.extra, excluded.extra)
     returning (xmax = 0) as inserted`, [JSON.stringify(places), foundBy, !places[0]!.seenAt]);
  return rows.filter((r) => r.inserted).length;
}
