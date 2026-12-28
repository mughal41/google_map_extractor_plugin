/**
 * Reads places out of Google Maps' own search response.
 *
 * The format is undocumented: deeply nested arrays where a field is known only
 * by its position. All positions live in this file, every read is guarded, and
 * the worker raises PARSER_DRIFT when cards are on screen but nothing parses.
 */
import { placeSchema, type Place } from '../protocol.ts';

const at = (value: unknown, ...path: number[]): unknown =>
  path.reduce<unknown>((node, key) => (Array.isArray(node) ? node[key] : undefined), value);

const text = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  // Google mixes narrow and no-break spaces into times and addresses.
  const clean = value.replace(/[\s\u00a0\u2009\u202f]+/g, ' ').trim();
  return clean || null;
};
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export function decodeResponse(body: string): unknown {
  let raw = body.trim();
  if (raw.startsWith('{')) {
    const envelope = JSON.parse(raw.replace(/\/\*""\*\/$/, '')) as { d?: unknown };
    if (typeof envelope.d !== 'string') throw new Error('Unexpected search envelope');
    raw = envelope.d;
  }
  return JSON.parse(raw.replace(/^\)\]\}'\s*/, ''));
}

const isPlaceNode = (node: unknown): boolean =>
  typeof at(node, 11) === 'string' && /^ChI/.test(String(at(node, 78)));

function placeNodes(root: unknown): unknown[] {
  const results = list(at(root, 64)).map((entry) => at(entry, 1)).filter(isPlaceNode);
  if (results.length) return results;
  // A search with a single hit is laid out differently, so look everywhere.
  const found: unknown[] = [];
  const visit = (node: unknown) => {
    if (!Array.isArray(node)) return;
    if (isPlaceNode(node)) found.push(node);
    else node.forEach(visit);
  };
  visit(root);
  return found;
}

function parseHours(days: unknown): Place['hours'] {
  const hours: Record<string, string[]> = {};
  for (const day of list(days)) {
    const name = text(at(day, 0));
    const ranges = list(at(day, 3)).map((range) => text(at(range, 0))).filter((r) => r !== null);
    if (name && ranges.length) hours[name.toLowerCase()] = ranges;
  }
  return Object.keys(hours).length ? hours : null;
}

function parseAmenities(node: unknown): Place['amenities'] {
  const groups: Record<string, string[]> = {};
  for (const group of list(at(node, 100, 1))) {
    const name = text(at(group, 1));
    // The flag is 1 when the place offers it and 0 when it says it does not.
    const labels = list(at(group, 2)).filter((item) => at(item, 2, 0) === 1)
      .map((item) => text(at(item, 1))).filter((l) => l !== null);
    if (name && labels.length) groups[name] = labels;
  }
  return Object.keys(groups).length ? groups : null;
}

const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

/**
 * Services and service hours were read from recorded replies. The places of price and busy hours are the ones Google uses on
 * a place's own page and were not seen in a search reply yet, so anything of another shape is ignored.
 */
function parseExtra(node: unknown): Place['extra'] {
  const services = [...new Set(list(at(node, 125, 0, 0, 1)).flatMap((kind) => list(at(kind, 1, 0))).map((item) => text(at(item, 0, 0))).filter((s) => s !== null))];
  const otherHours: Record<string, Record<string, string[]>> = {};
  for (const service of list(at(node, 118))) {
    const name = text(at(service, 0));
    const hours = parseHours(at(service, 3, 0));
    if (name && hours) otherHours[name] = hours;
  }
  const price = text(at(node, 4, 2));
  const busy: Record<string, number[]> = {};
  for (const day of list(at(node, 84, 0))) {
    const name = DAYS[(num(at(day, 0)) ?? 0) - 1];
    const hours = list(at(day, 1));
    if (!name || !hours.length) continue;
    const share = Array.from({ length: 24 }, () => 0);
    for (const hour of hours) {
      const [h, n] = [num(at(hour, 0)), num(at(hour, 1))];
      if (h !== null && n !== null && h >= 0 && h < 24 && n >= 0 && n <= 100) share[Math.floor(h)] = n;
    }
    if (share.some((n) => n > 0)) busy[name] = share;
  }
  // The same photo comes in several sizes, which differ after the last "=".
  const photos = [...new Map([37, 72, 51].flatMap((i) => list(at(node, i, 0))).map((photo) => text(at(photo, 6, 0)))
    .filter((u) => u !== null && /^https:\/\/[\w-]+\.(googleusercontent|ggpht)\.com\//.test(u)).map((u) => [u!.replace(/=[^=/]*$/, ''), u!])).values()];
  const photoCount = num(at(node, 37, 1));
  const quote = text(at(node, 142, 1, 0, 1, 0, 0))?.replace(/^"|"$/g, '');
  const unclaimed = String(at(node, 49, 0)).startsWith('https://business.google.com/create');
  const extra: NonNullable<Place['extra']> = {
    ...(photos.length ? { photos: photos.slice(0, 8) } : {}), ...(photoCount ? { photoCount } : {}), ...(quote ? { quote: quote.slice(0, 400) } : {}), ...(unclaimed ? { unclaimed } : {}),
    ...(services.length ? { services: services.slice(0, 60) } : {}), ...(Object.keys(otherHours).length ? { otherHours } : {}),
    ...(price && price.length <= 60 && /[$€£₨¥₹]|\d/.test(price) ? { price } : {}), ...(Object.keys(busy).length ? { busy } : {}),
  };
  return Object.keys(extra).length ? extra : null;
}

function parseClosed(node: unknown): Place['closed'] {
  const status = JSON.stringify([at(node, 34), at(node, 88), at(node, 203)]);
  if (/permanently closed/i.test(status)) return 'permanently';
  return /temporarily closed/i.test(status) ? 'temporarily' : null;
}

/** The part after the colon in "0x3919…:0x430a…" is the CID in hex. */
function parseCid(featureId: unknown): string | null {
  const hex = /^0x[0-9a-f]+:(0x[0-9a-f]+)$/i.exec(String(featureId))?.[1];
  return hex ? BigInt(hex).toString() : null;
}

function parsePlace(node: unknown): Place | null {
  const website = text(at(node, 7, 0));
  const parsed = placeSchema.safeParse({
    placeId: at(node, 78),
    cid: parseCid(at(node, 10)),
    name: text(at(node, 11)),
    categories: list(at(node, 13)).map(text).filter((c) => c !== null),
    address: text(at(node, 39)) ?? text(at(node, 18)),
    street: text(at(node, 183, 1, 0)) ?? text(at(node, 14)),
    city: text(at(node, 183, 1, 3)),
    postalCode: text(at(node, 183, 1, 4)),
    countryCode: text(at(node, 183, 1, 6)) ?? text(at(node, 243)),
    lat: at(node, 9, 2),
    lng: at(node, 9, 3),
    phone: text(at(node, 178, 0, 1, 1, 0)) ?? text(at(node, 178, 0, 0)),
    website: website && /^https?:\/\//i.test(website) ? website : null,
    rating: num(at(node, 4, 7)),
    // Google sends 0 for places whose reviews it does not count here, although they have a rating.
    reviewCount: num(at(node, 4, 8)) || (num(at(node, 4, 7)) === null ? num(at(node, 4, 8)) : null),
    hours: parseHours(at(node, 203, 0)),
    timezone: text(at(node, 30)),
    imageUrl: text(at(node, 37, 0, 0, 6, 0)),
    amenities: parseAmenities(node),
    closed: parseClosed(node),
    extra: parseExtra(node),
  });
  return parsed.success ? parsed.data : null;
}

/** The first places as Google sent them, to look up fields that are not read yet. */
export const rawPlaces = (body: string, count: number): unknown[] => placeNodes(decodeResponse(body)).slice(0, count);

export function parseSearchResponse(body: string): Place[] {
  return placeNodes(decodeResponse(body)).map(parsePlace).filter((p) => p !== null);
}
