/** What Google tells about a place, in the order that suits its kind. */
import { api, avatar, bar, clock, el, icon, number, openDialog, percent, plural, strip, title } from './dom.js';

/** What people look for first at each kind of place, matched against Google's own labels. */
const KINDS = [
  [/hospital|clinic|doctor|medical|dentist|pharmac|veterinar|laborator/i, ['wheelchair', 'appointment', 'walk-in', 'home', 'emergency', 'parking', 'restroom', 'delivery']],
  [/hotel|lodging|guest house|resort/i, ['wi-fi', 'pool', 'breakfast', 'parking', 'air', 'wheelchair', 'restaurant']],
  [/supermarket|store|shop|mart|baker|mall/i, ['delivery', 'pickup', 'in-store', 'credit', 'debit', 'parking', 'wheelchair']],
  [/restaurant|cafe|coffee|food/i, ['dine-in', 'takeout', 'delivery', 'outdoor', 'reserv', 'wi-fi', 'parking', 'wheelchair']],
  [/gym|fitness|sport/i, ['parking', 'locker', 'shower', 'wheelchair', 'restroom', 'wi-fi']],
  [/bank|atm/i, ['drive-through', 'wheelchair', 'parking']],
];
const rank = (kind, label) => { const wanted = KINDS.find(([test]) => test.test(kind))?.[1] ?? ['wheelchair', 'parking', 'credit']; const n = wanted.findIndex((w) => label.toLowerCase().includes(w)); return n < 0 ? 99 : n; };

/** A photo from Google, or the initials when there is none. The browser asks for it only when it comes into view. */
export function photo(url, name, width, height) {
  if (!url) return avatar(name);
  const node = el('img', { className: 'photo', alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', width, height, src: url, onerror: () => node.replaceWith(avatar(name)) });
  return node;
}
/** The features that matter most at this kind of place. */
export const features = (p) => { const kind = p.categories?.join(' ') ?? p.category ?? ''; return Object.values(p.amenities ?? {}).flat().sort((a, b) => rank(kind, a) - rank(kind, b)); };
export const hoursToday = (p) => p.hours?.[todayName()]?.join(', ') ?? null;
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const todayName = () => DAYS[(new Date().getDay() + 6) % 7];
const week = (hours) => el('dl', { className: 'week-hours' }, DAYS.map((d) => el('div', { className: d === todayName() ? 'now' : '' }, el('dt', {}, title(d)), el('dd', {}, hours[d]?.join(', ') ?? 'Not given'))));
const section = (name, body) => el('section', { className: 'detail' }, el('h3', {}, name), body);

export async function showPlace(id) {
  const p = await api(`/api/place?id=${encodeURIComponent(id)}`);
  const kind = [...p.categories, ...p.foundUnder].join(' ');
  const labels = Object.entries(p.amenities ?? {}).flatMap(([group, all]) => all.map((label) => ({ group, label }))).sort((a, b) => rank(kind, a.label) - rank(kind, b.label));
  const busy = p.extra?.busy?.[todayName()];
  const facts = [['Phone', p.phone], ['Website', p.website?.replace(/^https?:\/\//, '')], ['Rating', p.rating && `${p.rating.toFixed(1)}${p.reviews ? ` from ${plural(p.reviews, 'review')}` : ''}`], ['Price', p.extra?.price], ['Open today', hoursToday(p)], ['Address', p.address], ['Google profile', p.extra?.unclaimed && 'Not claimed by its owner'], ['Found by', `${p.soldier ?? 'Unknown'}, ${new Date(p.at).toLocaleDateString([], { day: 'numeric', month: 'short' })} at ${clock(p.at)}`]].filter(([, v]) => v);
  openDialog({
    icon: 'places', title: p.name, sub: [p.categories[0], p.city].filter(Boolean).join(' in '), wide: true, cancel: 'Close',
    body: [p.closed && strip(p.closed === 'permanently' ? 'Google says this place has closed for good.' : 'Google says this place is closed for now.'),
      (p.extra?.photos ?? [p.image]).filter(Boolean).length > 0 && el('div', { className: 'gallery' }, (p.extra?.photos ?? [p.image]).map((u) => photo(u, p.name, 160, 120)), p.extra?.photoCount > 1 && el('span', { className: 'sub' }, `${number(p.extra.photoCount)} photos on Google`)),
      p.extra?.quote && el('blockquote', {}, p.extra.quote),
      el('dl', { className: 'facts' }, facts.map(([name, value]) => el('div', {}, el('dt', { className: 'sub' }, name), el('dd', {}, value)))),
      labels.length > 0 && section('What it offers', el('div', { className: 'labels' }, labels.map(({ group, label }) => el('span', { className: 'label-chip', data: { tip: `${label}\n${group}` } }, icon('check'), label)))),
      p.extra?.services && section('Services', el('div', { className: 'labels' }, p.extra.services.map((s) => el('span', { className: 'label-chip' }, title(s))))),
      busy && section('Usually busy today', el('div', { className: 'columns small' }, busy.map((n, h) => { const c = el('i', {}); c.style.height = `${n}%`; return el('div', { data: { tip: `${h}:00\n${n}% of its busiest` } }, el('span', {}, c), el('small', {}, h % 6 ? '' : `${h}:00`)); }))),
      Object.keys(p.hours ?? {}).length > 1 && section('Opening hours', week(p.hours)),
      Object.entries(p.extra?.otherHours ?? {}).map(([name, hours]) => section(`${title(name)} hours`, week(hours))),
      !labels.length && !p.hours && !p.extra && strip('Google shows nothing more about this place in its search results.')],
    action: el('a', { className: 'button primary', href: `https://www.google.com/maps/place/?q=place_id:${encodeURIComponent(p.id)}`, target: '_blank', rel: 'noopener noreferrer' }, icon('places'), 'Open on Google Maps'),
  });
}

/** How much Google tells about a category: one bar for each kind of detail. */
export function coverage(f, kind) {
  if (!f.total) return el('p', { className: 'sub' }, 'Shown here as soon as the first places are in.');
  const basics = [['Opening hours', f.hours], ['Phone number', f.phone], ['Photo', f.photo], ['Website', f.website], ['Rating', f.rating], ['Services', f.services], ['Price', f.price], ['Busy hours', f.busy], ['Profile not claimed', f.unclaimed]].filter(([, n]) => n);
  const labels = [...f.labels].sort((a, b) => rank(kind, a.label) - rank(kind, b.label) || b.places - a.places).slice(0, 12 - basics.length);
  return el('ul', { className: 'levels two-columns' }, [...basics, ...labels.map((l) => [l.label, l.places])].map(([name, n]) => el('li', { data: { tip: `${name}\nKnown for ${number(n)} of ${plural(f.total, 'place')}` } }, el('span', {}, name), el('strong', {}, percent(n, f.total)), bar(name, n, f.total))));
}
