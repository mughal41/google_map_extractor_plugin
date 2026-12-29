import { $, api, avatar, bar, button, chip, clock, el, fill, icon, number, openDialog, pager, panel, percent, plural, stat, strip, tip, title } from './dom.js';
import { features as featuresOf, hoursToday, photo, showPlace } from './details.js';
import { dayKey, dayName, dayPicker, picker } from './controls.js';

const REFRESH_MS = 10_000;
let root;
let status;
let days = null;
let data = null;
let features = null;
let loadedAt = 0;
let asked = 0;
let timer;
const view = { day: undefined, worker: '', category: '', feature: '', q: '', page: 0 };

const today = () => dayKey(new Date(status.now));
const query = (extra = {}) => new URLSearchParams(Object.entries({ day: view.day, worker: view.worker, category: view.category, feature: view.feature, q: view.q.trim(), ...extra }).filter(([, v]) => v));
const countOf = (day) => days.find((d) => d.day === day);
const when = () => (view.day ? (view.day === today() ? 'today' : `on ${dayName(view.day, { day: 'numeric', month: 'long' })}`) : 'so far');

async function load() {
  const mine = ++asked;
  loadedAt = Date.now();
  days = await api('/api/days');
  // Start with the last day that has something to show.
  if (view.day === undefined) view.day = countOf(today()) || !days.length ? today() : days[0].day;
  api(`/api/features?${new URLSearchParams({ category: view.category })}`).then((f) => { if (mine === asked) { features = f; draw(); } });
  const next = await api(`/api/data?${query({ page: view.page })}`);
  if (mine === asked) { data = next; draw(); dispatchEvent(new Event('legion-head')); }
}
const change = (part) => { Object.assign(view, { page: 0 }, part); load(); };

/** Shows one soldier's work, from its card. */
export function showSoldier(name) { Object.assign(view, { worker: name, day: null, page: 0, q: '', category: '', feature: '' }); location.hash = 'data'; if (root) load(); }

/** Shows one category or cluster, over all days. */
export function showCategory(id) { Object.assign(view, { worker: '', day: null, page: 0, q: '', category: id, feature: '' }); location.hash = 'data'; if (root) load(); }

const categoryOptions = () => [['', 'All categories'], ...status.clusters.map((k) => [`cluster:${k.id}`, k.name, `Cluster, ${plural(k.places, 'place')}`]), ...status.categories.filter((c) => c.places).map((c) => [c.id, title(c.query), plural(c.places, 'place')])];

export async function openExport() {
  days ??= await api('/api/days');
  const form = { what: 'export', day: view.day ?? null, worker: view.worker, category: view.category, feature: view.feature };
  let count = null;
  const address = () => `/${form.what}.csv?${new URLSearchParams(Object.entries({ day: form.day, worker: form.worker, category: form.what === 'export' ? form.category : '', feature: form.what === 'export' ? form.feature : '' }).filter(([, v]) => v))}`;
  const show = () => openDialog({
    icon: 'download', title: 'Export to CSV', sub: 'Opens in Excel, Google Sheets or any database',
    body: [
      el('div', { className: 'choices two-up' }, [['export', 'Places', 'places', 'Name, phone, address, hours and more'], ['searches', 'Search log', 'search', 'What each soldier searched, and when']].map(([id, name, picture, detail]) =>
        button([icon(picture), el('span', {}, name), el('span', { className: 'sub' }, detail)], () => { form.what = id; show(); recount(); }, { className: 'choice', 'aria-pressed': form.what === id }))),
      el('div', { className: 'pair' },
        el('div', { className: 'field' }, el('span', { className: 'label' }, 'Day'), dayPicker('export-day', form.day, today(), new Map(days.map((d) => [d.day, d.added])), (day) => { form.day = day; show(); recount(); })),
        el('div', { className: 'field' }, el('span', { className: 'label' }, 'Soldier'), picker('export-soldier', 'Soldier', [['', 'The whole fleet'], ...status.workers.map((w) => [w.name, w.name])], form.worker, (name) => { form.worker = name; show(); recount(); }))),
      form.what === 'export' && el('div', { className: 'field', data: { key: 'category' } }, el('span', { className: 'label' }, 'Category'), picker('export-category', 'Category', categoryOptions(), form.category, (id) => { form.category = id; show(); recount(); })),
      form.feature && form.what === 'export' && strip(`Only places with "${form.feature}", as chosen on this page. `, button('Take all', () => { form.feature = ''; show(); recount(); }, { className: 'link' })),
      strip(el('span', { role: 'status' }, count === null ? 'Counting…' : count ? `The file will have ${plural(count, form.what === 'export' ? 'place' : 'search', form.what === 'export' ? 'places' : 'searches')}.` : 'There is nothing in this selection.'))],
    action: count ? el('a', { className: 'button primary', href: address(), download: '', onclick: () => setTimeout(() => $('dialog').close(), 0) }, icon('download'), 'Download') : button([icon('download'), 'Download'], () => {}, { className: 'primary', disabled: true }),
  });
  let turn = 0;
  const recount = async () => {
    const mine = ++turn;
    count = null;
    show();
    const d = await api(`/api/data?${new URLSearchParams(Object.entries({ day: form.day, worker: form.worker, category: form.what === 'export' ? form.category : '', feature: form.what === 'export' ? form.feature : '' }).filter(([, v]) => v))}`);
    if (mine !== turn || !$('dialog').open) return;
    count = form.what === 'export' ? d.total : d.soldiers.filter((s) => !form.worker || s.name === form.worker).reduce((n, s) => n + s.searches, 0);
    show();
  };
  recount();
}

/** What `found_by` says for places taken over from the old extractor. */
const IMPORT = 'Import';
const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0);

function hours(rows) {
  const max = Math.max(1, ...rows.map((h) => h.added));
  return el('div', { className: 'columns', role: 'img', 'aria-label': 'New places in each hour' }, rows.map((h) => {
    const column = el('i', {});
    column.style.height = `${h.added ? Math.max(3, (h.added / max) * 100) : 0}%`;
    const name = new Date(2000, 0, 1, h.hour).toLocaleTimeString([], { hour: 'numeric' });
    return el('div', { data: { tip: `${name}\n${plural(h.added, 'new place')}\n${plural(h.searches, 'search', 'searches')}` } }, el('span', {}, column), el('small', {}, h.hour % 4 ? '' : name));
  }));
}

function recentDays() {
  const rows = days.slice(0, 7);
  const max = Math.max(1, ...rows.map((d) => d.added));
  return el('ul', { className: 'levels' }, rows.map((d) => el('li', { data: { tip: `${dayName(d.day)}\n${plural(d.searches, 'search', 'searches')} by ${plural(d.soldiers, 'soldier')}` } }, button(dayName(d.day, { weekday: 'short', day: 'numeric', month: 'short' }), () => change({ day: d.day }), { className: 'link' }), el('strong', {}, number(d.added)), bar(d.day, d.added, max))));
}

const advice = (name) => status.workers.find((w) => w.name === name)?.advice;

function soldiers() {
  const best = Math.max(1, ...data.soldiers.map((s) => s.added));
  if (!data.soldiers.length) return el('p', { className: 'sub pad' }, `No soldier finished a search ${when()}.`);
  return el('div', { className: 'scroll' }, el('table', {}, el('thead', {}, el('tr', {}, ['Soldier', 'New places', 'Searches', 'New per search', 'Found again', 'With phone', 'Failed', view.day ? 'Worked' : 'Since', ''].map((h) => el('th', {}, h || el('span', { className: 'hidden' }, 'Export'))))),
    el('tbody', {}, data.soldiers.map((s) => el('tr', { className: s.name && s.name === view.worker ? 'picked' : '', data: { key: s.name ?? '?', tip: [s.name ?? 'Unknown', `${plural(s.added, 'new place')} from ${plural(s.searches, 'search', 'searches')}`, advice(s.name) && `It ${advice(s.name).title}. ${advice(s.name).detail}`].filter(Boolean).join('\n') } },
      el('td', {}, el('button', { type: 'button', className: 'expand', 'aria-pressed': s.name === view.worker, onclick: () => change({ worker: s.name === view.worker ? '' : s.name }) }, avatar(s.name ?? '?'), el('strong', {}, s.name ?? 'Unknown'))),
      el('td', {}, el('div', { className: 'track' }, bar(`${s.name} new places`, s.added, best), el('span', {}, number(s.added)))), el('td', {}, number(s.searches)), el('td', {}, number(Math.round(s.added / s.searches))), el('td', {}, number(s.found - s.added)),
      el('td', {}, percent(s.phone, s.added)), el('td', {}, s.failed ? chip('warning', number(s.failed)) : '0'), el('td', {}, view.day ? `${clock(s.first)} to ${clock(s.last)}` : new Date(s.first).toLocaleDateString([], { day: 'numeric', month: 'short' })),
      el('td', {}, el('a', { className: 'button', href: `/export.csv?${new URLSearchParams(Object.entries({ day: view.day, worker: s.name }).filter(([, v]) => v))}`, download: '', 'aria-label': `Download the places ${s.name} found`, ...tip('Download as CSV', `Places ${s.name} found ${when()}`) }, icon('download'), 'CSV')))))));
}

function places() {
  if (!data.places.length) return el('p', { className: 'sub pad' }, view.q || view.worker || view.category || view.feature ? 'No place fits these filters.' : `Nothing was collected ${when()}.`);
  return el('div', { className: 'scroll' }, el('table', { className: 'place-table' }, el('thead', {}, el('tr', {}, ['Place', 'Address', 'Contact', 'Rating', 'Open today', 'Features', 'Found'].map((h) => el('th', {}, h)))),
    el('tbody', {}, data.places.map((p) => {
      const all = featuresOf(p);
      return el('tr', { data: { key: p.id, tip: [p.name, p.address, all.length && all.slice(0, 6).join(', '), 'Choose the name for everything Google tells'].filter(Boolean).join('\n') } },
        el('td', {}, el('div', { className: 'title' }, photo(p.image, p.name, 52, 52), el('div', { className: 'who' }, button(p.name, () => showPlace(p.id), { className: 'link name' }), el('span', { className: 'sub' }, p.closed ? `Closed ${p.closed === 'permanently' ? 'for good' : 'for now'}` : p.category ?? 'No category')))),
        el('td', {}, el('div', { className: 'who' }, el('span', { className: 'cut' }, p.address?.split(',')[0] ?? 'Not given'), el('span', { className: 'sub' }, p.city ?? ''))),
        el('td', {}, el('div', { className: 'who' }, el('span', { className: 'nowrap' }, p.phone ?? 'No phone'), el('span', { className: 'sub' }, p.website?.replace(/^https?:\/\/(www\.)?/, '').replace(/\/.*$/, '') ?? 'No website'))),
        el('td', { className: 'nowrap' }, p.rating ? el('div', { className: 'who' }, el('strong', {}, p.rating.toFixed(1)), el('span', { className: 'sub' }, p.reviews ? plural(p.reviews, 'review') : 'count not given')) : 'None'),
        el('td', { className: 'nowrap' }, hoursToday(p)?.replace(/, /g, '\n') ?? 'Not given'),
        el('td', {}, el('div', { className: 'labels' }, all.slice(0, 1).map((l) => el('span', { className: 'label-chip' }, l.replace(' accessible', ''))), all.length > 1 && el('span', { className: 'label-chip' }, `+${all.length - 1}`), !all.length && 'None listed')),
        el('td', { className: 'nowrap' }, el('div', { className: 'who' }, el('span', {}, p.soldier === IMPORT ? 'Imported' : p.soldier ?? 'Unknown'), el('span', { className: 'sub' }, view.day ? clock(p.at) : new Date(p.at).toLocaleDateString([], { day: 'numeric', month: 'short' })))));
    }))));
}

function draw() {
  if (!root || !data) return;
  const mine = data.soldiers.filter((s) => !view.worker || s.name === view.worker);
  const [added, searches, found, phone] = ['added', 'searches', 'found', 'phone'].map((k) => sum(mine, k));
  const imported = !view.worker || view.worker === IMPORT ? data.imported : { places: 0, phone: 0 };
  const at = days.findIndex((d) => d.day === view.day);
  const older = view.day ? (at < 0 ? days.find((d) => d.day < view.day) : days[at + 1]) : null;
  const newer = view.day ? days.filter((d) => d.day > view.day).at(-1) ?? (view.day < today() ? { day: today() } : null) : null;
  const most = Math.max(1, ...data.categories.map((c) => c.added));
  fill(root,
    el('div', { className: 'toolbar card' },
      el('div', { className: 'day-step' }, button(icon('left'), () => change({ day: older.day }), { disabled: !older, 'aria-label': 'Earlier day' }), dayPicker('data-day', view.day, today(), new Map(days.map((d) => [d.day, d.added])), (day) => change({ day })), button(icon('right'), () => change({ day: newer.day }), { disabled: !newer, 'aria-label': 'Later day' })),
      el('div', {}, picker('data-soldier', 'Soldier', [['', 'The whole fleet'], ...[...new Set([...status.workers.map((w) => w.name), ...data.soldiers.map((s) => s.name).filter(Boolean)])].map((n) => [n, n]), ...(data.imported.places || view.worker === IMPORT ? [[IMPORT, 'Imported', plural(data.imported.places, 'place')]] : [])], view.worker, (worker) => change({ worker })),
        picker('data-category', 'Category', categoryOptions(), view.category, (category) => change({ category, feature: '' })),
        picker('data-feature', 'Feature', [['', 'Any feature'], ...(features?.labels ?? []).map((l) => [l.label, l.label, plural(l.places, 'place')])], view.feature, (feature) => change({ feature })))),
    el('div', { className: 'stats' },
      stat('places', 'New places', number(added + imported.places), imported.places ? `${number(imported.places)} of them imported` : `${view.worker || 'the whole fleet'} ${when()}`, { main: true, help: 'Places that were not in the database before' }),
      stat('search', 'Searches', number(searches), searches ? `${number(Math.round(added / searches))} new places each` : 'none finished', { help: 'Finished searches on Google Maps' }),
      stat('refresh', 'Found again', number(found - added), 'already in the database', { help: 'Searches overlap at town borders and between categories. These places were refreshed, not added twice.' }),
      stat('phone', 'With a phone number', percent(phone + imported.phone, added + imported.places), plural(phone + imported.phone, 'place'))),
    el('div', { className: 'two' },
      view.day ? panel('Hour by hour', 'New places in each hour, whole fleet', hours(data.hourly)) : panel('Day by day', 'New places on the last days with work', recentDays()),
      panel('By category', `New places ${when()}, whole fleet`, data.categories.length ? el('ul', { className: 'levels' }, data.categories.slice(0, 5).map((c) => el('li', { data: { tip: `${title(c.query)}\n${plural(c.added, 'new place')}\n${plural(c.searches, 'search', 'searches')}` } }, el('span', {}, title(c.query)), el('strong', {}, number(c.added)), bar(c.query, c.added, most)))) : el('p', { className: 'sub' }, 'Nothing yet.'))),
    panel('By soldier', 'Choose one to see only its places', soldiers(), chip('', plural(data.soldiers.length, 'soldier'))),
    el('section', { className: 'card list-card', data: { key: 'places' } },
      el('div', { className: 'card-head' }, el('div', {}, el('h2', {}, view.worker === IMPORT ? 'Imported places' : view.worker ? `Places ${view.worker} found` : 'Places'), el('p', { className: 'sub' }, `${plural(data.total, 'place')} ${when()}, newest first. Choose one for its hours and features.`)),
        el('label', { className: 'search' }, icon('search'), el('input', { type: 'text', placeholder: 'Name, town or phone', 'aria-label': 'Search these places', value: view.q, oninput: (e) => { const q = e.target.value; clearTimeout(timer); timer = setTimeout(() => change({ q }), 300); } }))),
      places(), pager(view.page, data.total, data.pageSize, (page) => { view.page = page; load(); }, 'place')));
}

export const head = (s) => {
  const d = view.day && days ? countOf(view.day) : null;
  return { title: 'Data', sub: view.day ? `${dayName(view.day)}: ${d ? `${plural(d.added, 'new place')} from ${plural(d.searches, 'search', 'searches')}` : data?.day === view.day && data.imported.places ? `${plural(data.imported.places, 'place')} imported` : 'nothing collected yet'}` : `All days: ${plural(s.places.total, 'place')}`, action: { icon: 'download', label: 'Export CSV', run: openExport } };
};

/** The export can be opened from another page, before this one was ever shown. */
export const remember = (s) => { status = s; };

export function render(container, s) {
  root = container;
  status = s;
  const live = view.day === undefined || view.day === null || view.day === today();
  if (!data || (live && Date.now() - loadedAt > REFRESH_MS)) load(); else draw();
}
