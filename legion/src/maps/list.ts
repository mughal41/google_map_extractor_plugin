/**
 * Reads places from the list of results on screen, as a visitor sees it. Used when Google's data reply cannot be read.
 * It shows less: no opening hours, one category, and a phone number or website only for some.
 */
import type { Locator } from 'playwright';
import { placeSchema, type Place } from '../protocol.ts';
import { facts, listedCategory } from './visible.ts';

/** One result: its link and the words on it, row by row. */
export interface Card { href: string; name: string | null; rows: string[][]; labels: string[]; image: string | null; website: string | null }

/** Runs in the page, so it may use nothing from outside. */
export const readCards = (feed: Locator): Promise<Card[]> => feed.evaluate((root) =>
  [...root.querySelectorAll<HTMLAnchorElement>('a[href*="/maps/place/"]')].map((link) => {
    const card = link.closest('[role="article"]') ?? link.parentElement ?? link;
    const words = (row: Element) => [...row.querySelectorAll('span')]
      .filter((s) => !s.children.length && s.getAttribute('aria-hidden') !== 'true' && !s.closest('[role="img"]'))
      .map((s) => (s.textContent ?? '').replace(/\s+/g, ' ').replace(/^[ ·⋅]+|[ ·⋅]+$/g, '')).filter(Boolean);
    return {
      href: link.href, name: link.getAttribute('aria-label'),
      rows: [...card.querySelectorAll('.W4Efsd')].filter((row) => !row.querySelector('.W4Efsd')).map(words).filter((row) => row.length),
      labels: [...card.querySelectorAll('[role="img"][aria-label]')].map((e) => (e.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim()),
      image: card.querySelector('img[src*="googleusercontent.com"], img[src*="ggpht.com"]')?.getAttribute('src') ?? null,
      website: card.querySelector<HTMLAnchorElement>('a[data-value="Website"]')?.href ?? null,
    };
  }));

const STATUS = /^(open|opens|closed|closes|temporarily closed|permanently closed)\b/i;
const STARS = /^(\d(?:[.,]\d)?) stars?(?: ([\d,.\s]+) reviews?)?/i;
const PHONE_ONLY = /^(?:\+|\(?0|\(\d{3}\) )[\d ().-]{6,}\d(?: ext\. \d+)?$/;

export function placeFromCard(card: Card): Place | null {
  const url = decodeURIComponent(card.href);
  const position = /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/.exec(url);
  const cid = /0x[0-9a-f]+:(0x[0-9a-f]+)/i.exec(url)?.[1];
  const stars = card.labels.map((l) => STARS.exec(l)).find(Boolean);
  const words = card.rows.flat();
  const status = card.rows.find((row) => STATUS.test(row[0]!))?.join(' ') ?? '';
  const phone = words.find((w) => PHONE_ONLY.test(w)) ?? null;
  // The row with the kind of place and its street: the first that is not about ratings or opening times.
  const about = (card.rows.find((row) => !STATUS.test(row[0]!) && !/^\d[.,]\d$|^No reviews$|\b(reviews?|stars?)\b/i.test(row[0]!)) ?? [])
    .filter((w) => w !== phone && !/^([$€£₨₹]{1,4}|(\$|€|£|Rs)\s?[\d,]+.*)$/.test(w));
  const { price, amenities, isHotel } = facts(card.labels);
  const type = listedCategory(about[0] ?? '') ?? (isHotel ? 'Hotel' : null);
  const street = about.length > 1 ? about.at(-1)! : null;
  const website = card.website && /^https?:\/\//i.test(card.website) && !/^https?:\/\/(www\.)?google\.[a-z.]+\/(aclk|maps)/i.test(card.website) ? card.website : null;
  const parsed = placeSchema.safeParse({
    placeId: /!19s(ChI[\w-]+)/.exec(url)?.[1], cid: cid ? BigInt(cid).toString() : null, name: card.name?.trim(), categories: type ? [type] : [],
    address: street, street, city: null, postalCode: null, countryCode: null,
    lat: Number(position?.[1] ?? NaN), lng: Number(position?.[2] ?? NaN), phone, website,
    rating: stars ? Number(stars[1]!.replace(',', '.')) : null, reviewCount: stars?.[2] ? Number(stars[2].replace(/\D/g, '')) : null,
    hours: null, timezone: null, imageUrl: card.image, amenities,
    closed: /permanently closed/i.test(status) ? 'permanently' : /temporarily closed/i.test(status) ? 'temporarily' : null,
    brief: true, extra: price ? { price } : null,
  });
  return parsed.success ? parsed.data : null;
}
