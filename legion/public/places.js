import { $, act, api, bar, button, chevron, chip, el, fill, flag, icon, morph, number, openDialog, pager, panel, people, percent, plural, resizing, ring, segments, span, stat, strip, svg, tip, title } from './dom.js';

const REFRESH_MS = 10_000;
const PAGE = 8;
const SIZES = [[0, 'Every town'], [1000, 'Over 1,000'], [5000, 'Over 5,000'], [20_000, 'Over 20,000'], [100_000, 'Over 100,000']];
export const sizeName = (n) => SIZES.find(([size]) => size === n)?.[1] ?? `Over ${number(n)}`;

let root;
let status;
let countries = null;
let coverage = null;
let loadedAt = 0;
let timer;
const view = { q: '', filter: 'all', page: 0, open: null, townQ: '', townPage: 0, foundPage: 0 };
let towns = null;
let found = null;

/** Every country in collecting order, shared with the schedule. */
export async function loadCountries(maxAge = REFRESH_MS) {
  if (!countries || Date.now() - loadedAt > maxAge) {
    loadedAt = Date.now();
    countries = await api('/api/countries');
  }
  return countries;
}

const finished = (c) => c.searches > 0 && c.done + c.failed >= c.searches;
const FILTERS = {
  all: ['All', () => true], started: ['Started', (c) => c.done > 0 && !finished(c)], waiting: ['Waiting', (c) => !c.skipped && !c.done],
  done: ['Complete', finished], skipped: ['Skipped', (c) => c.skipped],
};

function prioritize(d, body, name) {
  const undo = { ...body, on: d.prioritized };
  return button([morph(d.prioritized ? 'check' : 'up'), d.prioritized ? 'Prioritized' : 'Prioritize'], () => act({ ...body, on: !d.prioritized }, d.prioritized ? `${name} is back in its usual place` : `${name} is next`, undo),
    { className: `go${d.prioritized ? ' on' : ''}`, 'aria-pressed': d.prioritized, 'aria-label': d.prioritized ? `Stop prioritizing ${d.name}` : `Prioritize ${d.name}` });
}

function progress(d) {
  return el('div', { className: 'progress' }, el('div', { className: 'track' }, bar(`${d.name} progress`, d.done, d.searches), el('span', {}, percent(d.done, d.searches))),
    el('span', { className: 'sub' }, d.searches ? `${number(d.done)} of ${number(d.searches)} searches${d.places ? `, ${plural(d.places, 'place')}` : ''}` : 'Nothing to search at this town size'));
}

function townRow(t, showCountry) {
  const complete = t.searches > 0 && t.done >= t.searches;
  const when = t.active ? chip('on', 'Searching now') : complete ? chip('good', 'Complete') : !t.included ? chip('', 'Too small') : t.done ? chip('', 'Started') : null;
  return el('li', { className: 'line town', data: { key: `town-${t.id}`, tip: [t.name, `${number(t.searches - t.done)} searches left`, t.within && `Collected together with ${t.within}`, !t.included && 'Left out by your town size, unless you prioritize it'].filter(Boolean).join('\n') } },
    el('div', { className: 'title' }, showCountry ? flag(t.country) : el('span', { className: 'tile pin' }, icon('places')), el('div', { className: 'who' }, el('strong', {}, t.name), el('span', { className: 'sub' }, [showCountry && t.country, people(t.people)].filter(Boolean).join(', ')))),
    progress(t), el('span', { className: 'when' }, when), complete ? el('span', {}) : prioritize(t, { action: 'prioritize-town', id: t.id }, t.within ?? t.name));
}

const townList = (data, page, go, showCountry) => [
  el('ul', { className: 'towns' }, data.towns.map((t) => townRow(t, showCountry))),
  pager(page, data.total, data.pageSize, go, 'town')];

function countryRow(c) {
  const open = view.open === c.name;
  const complete = finished(c);
  const when = c.skipped ? chip('', 'Skipped') : complete ? chip('good', 'Complete') : c.active ? chip('on', status.paused ? 'Paused' : 'Collecting now')
    : !c.searches ? null : c.startsIn === null ? chip('', 'Waiting') : c.startsIn === 0 ? chip('on', 'Next') : chip('', `In ${span(c.startsIn)}`);
  return el('li', { className: `country-item${open ? ' open' : ''}${c.skipped ? ' skipped' : ''}`, data: { key: c.name } },
    el('div', { className: 'line country', ...tip(c.name, `${number(Math.max(0, c.searches - c.done - c.failed))} searches left`, c.days === null || complete ? '' : `Takes ${span(c.days)} at today's limits`, c.failed && `${number(c.failed)} failed, tried again a day later`) },
      el('div', { className: 'title' }, el('button', { type: 'button', className: 'expand', 'aria-expanded': open, onclick: () => toggle(c.name) }, chevron(), flag(c.name),
        el('div', { className: 'who' }, el('strong', {}, c.name), el('span', { className: 'sub' }, `${plural(c.towns, 'town')}, ${people(c.people)}`)))),
      progress(c), el('span', { className: 'when' }, when), complete ? el('span', {}) : prioritize(c, { action: 'prioritize-country', name: c.name }, c.name)),
    open && el('div', { className: 'body' }, el('div', { className: 'town-tools' },
      el('label', { className: 'search' }, icon('search'), el('input', { type: 'text', placeholder: `Find a town in ${c.name}`, 'aria-label': `Find a town in ${c.name}`, value: view.townQ, oninput: (e) => later(() => { view.townQ = e.target.value; view.townPage = 0; return loadTowns(); }) })),
      button(c.skipped ? 'Collect this country' : 'Skip this country', () => act({ action: 'skip-country', name: c.name, on: !c.skipped }, c.skipped ? `${c.name} will be collected` : `${c.name} will be skipped`, { action: 'skip-country', name: c.name, on: c.skipped }), { className: 'quiet' })),
    towns ? townList(towns, view.townPage, (n) => { view.townPage = n; loadTowns(); }, false) : el('p', { className: 'sub pad' }, 'Loading towns…')));
}

const later = (run) => { clearTimeout(timer); timer = setTimeout(run, 250); };
/** A street map of the town being searched. On it every place found is a dot, and searched areas are tinted. */
function townMap({ map, dots }, room) {
  const has = new Set(map.map((t) => `${t.z}/${t.x}/${t.y}`));
  const all = map.map((t) => { const size = 1 / 2 ** (t.z - 11); return { ...t, x: t.x * size, y: t.y * size, size, split: has.has(`${t.z + 1}/${t.x * 2}/${t.y * 2}`) }; });
  const left = Math.min(...all.map((t) => t.x)); const top = Math.min(...all.map((t) => t.y));
  const wide = Math.max(...all.map((t) => t.x + t.size)) - left; const high = Math.max(...all.map((t) => t.y + t.size)) - top;
  // The searches use the same grid as web maps, so the street map's own squares fit exactly. The zoom keeps its names readable.
  const zoom = Math.max(4, Math.min(14, Math.round(11 + Math.log2(room / wide / 256))));
  const unit = 2 ** (11 - zoom);
  const streets = [];
  for (let x = Math.floor(left / unit); x * unit < left + wide; x += 1) {
    for (let y = Math.floor(top / unit); y * unit < top + high; y += 1) {
      const img = el('img', { alt: '', src: `https://tile.openstreetmap.org/${zoom}/${x}/${y}.png`, data: { key: `${zoom}/${x}/${y}` }, onerror: () => { img.hidden = true; } });
      Object.assign(img.style, { left: `${((x * unit - left) / wide) * 100}%`, top: `${((y * unit - top) / high) * 100}%`, width: `${(unit / wide) * 100}%`, height: `${(unit / high) * 100}%` });
      streets.push(img);
    }
  }
  const next = all.find((t) => t.status === 'pending');
  const words = { done: 'Searched', leased: 'Being searched now', pending: 'Not searched yet', failed: 'Failed, tried again a day later' };
  const px = wide / room;
  const label = next && svg('text', { x: next.x - left + next.size / 2, y: next.y - top + next.size / 2, class: 'next-label', 'font-size': px * 11, 'stroke-width': px * 3 });
  if (label) label.textContent = 'Next';
  const node = el('div', { className: 'town-map', data: { key: `map-${left}-${top}-${zoom}` } }, streets,
    svg('svg', { viewBox: `0 0 ${wide} ${high}`, role: 'img', 'aria-label': `Map: ${map.filter((t) => t.status === 'done').length} of ${map.length} areas searched, ${plural(dots.length, 'place')} found` },
      // A crowded area is drawn as its four parts.
      ...all.filter((t) => !t.split).map((t) => {
        const rect = svg('rect', { x: t.x - left, y: t.y - top, width: t.size, height: t.size, 'stroke-width': px, 'data-status': t === next ? 'next' : t.status });
        rect.dataset.tip = [t === next ? 'Searched next' : words[t.status], t.by && `${t.by} saw ${plural(t.found, 'place')} here`, t.z > 11 && 'A crowded part of the city, so it gets a closer look'].filter(Boolean).join('\n');
        return rect;
      }),
      ...dots.map((d) => svg('circle', { cx: (d.x - left).toFixed(4), cy: (d.y - top).toFixed(4), r: px * 2.4, 'stroke-width': px * .8 })),
      ...(next ? [svg('rect', { x: next.x - left, y: next.y - top, width: next.size, height: next.size, class: 'outline', 'stroke-width': px * 2 }), label] : [])),
    el('a', { className: 'credit', href: 'https://www.openstreetmap.org/copyright', target: '_blank', rel: 'noreferrer' }, '© OpenStreetMap'));
  node.style.aspectRatio = `${wide} / ${high}`;
  return node;
}

const legend = () => el('div', { className: 'legend sub' }, el('span', { data: { status: 'dot' } }, 'Found'), el('span', { data: { status: 'done' } }, 'Searched'), el('span', { data: { status: 'pending' } }, 'To search'));
function largeMap() {
  const [first] = coverage.coming;
  openDialog({ icon: 'places', wide: true, title: `${title(first.category)} in ${first.town}`, sub: `${plural(coverage.dots.length, 'place')} found here so far. Hold the mouse over an area to see who searched it.`, cancel: 'Close', body: [townMap(coverage, Math.min(652, innerWidth - 72)), legend()] });
}

/** How wide a square of the map is there, in km. */
const width = ({ z, y }) => 40_075 / 2 ** z * (1 / Math.cosh(Math.PI * (1 - (2 * (y + .5)) / 2 ** z)));

function nextUp() {
  const [first, ...rest] = coverage.coming;
  const whole = coverage.map.find((t) => t.z === 11);
  const done = coverage.map.length - first.left;
  const town = first.town.split(',')[0];
  return panel(`${title(first.category)} in ${town}`, `${number(done)} of ${number(coverage.map.length)} areas searched, ${plural(coverage.dots.length, 'place')} found here`, el('div', { className: 'stack' }, bar(`${first.category} in ${town}`, done, coverage.map.length), townMap(coverage, 300), legend(),
    el('p', { className: 'sub' }, coverage.map.some((t) => t.z > 11 && t.status === 'pending') ? 'The small squares were too crowded for one search, because Google shows 120 places at most. They get a closer look next.' : `The fleet searches one square at a time${whole ? `, each about ${Math.round(width(whole))} km wide` : ''}, and never the same one twice.`),
    rest.length > 0 && el('div', {}, el('strong', {}, 'Then'), el('ol', { className: 'then' }, rest.map((n, i) => el('li', { data: { key: `${n.town}${n.category}` } }, el('span', { className: 'tile pin' }, i + 1), el('div', { className: 'who' }, el('strong', {}, title(n.category)), el('span', { className: 'sub' }, n.town)), el('span', { className: 'sub' }, `${number(n.left)} left`)))))), button([icon('search'), 'Enlarge'], largeMap, { className: 'quiet' }));
}

/** A slower, older answer must not replace a newer one. */
let asked = 0;
async function loadTowns() {
  const mine = ++asked;
  const data = view.open && await api(`/api/towns?${new URLSearchParams({ country: view.open, q: view.townQ, page: view.townPage })}`);
  if (mine === asked) { towns = data; draw(); }
}
let askedFound = 0;
async function loadFound() {
  const mine = ++askedFound;
  const data = view.q.trim().length > 1 ? await api(`/api/towns?${new URLSearchParams({ q: view.q, page: view.foundPage })}`) : null;
  if (mine === askedFound) { found = data; draw(); }
}
function toggle(name) {
  Object.assign(view, { open: view.open === name ? null : name, townQ: '', townPage: 0 });
  towns = null;
  draw();
  loadTowns();
}

export function find(text) { Object.assign(view, { q: text, page: 0, foundPage: 0, filter: 'all', open: null }); loadFound(); }

function draw() {
  if (!root || !countries) return;
  const wanted = view.q.trim().toLowerCase();
  const named = countries.filter((c) => c.name.toLowerCase().includes(wanted));
  const shown = named.filter(FILTERS[view.filter][1]);
  view.page = Math.min(view.page, Math.max(0, Math.ceil(shown.length / PAGE) - 1));
  const now = countries.find((c) => c.active) ?? countries.find((c) => !c.skipped && !finished(c));
  const fresh = !root.firstChild;
  const list = root.querySelector('#country-list');
  const paint = () => fill(root,
    el('div', { className: 'stats' },
      stat('globe', 'World progress', percent(status.world.done, status.world.searches), `${number(status.world.done)} of ${number(status.world.searches)} searches`, { main: true, help: `At today's limits this takes ${status.capacity ? span((status.world.searches - status.world.done) / status.capacity) : 'forever: no soldier is working'}` }),
      stat('check', 'Countries complete', number(status.world.finished), `of ${number(status.world.countries)}`, { help: 'Every search in every chosen town is done' }),
      stat('places', 'Places collected', number(status.places.total), `${number(status.places.today)} added today`, { help: 'Each place counts once, however often it was found' }),
      stat('bolt', 'Speed', number(status.capacity), 'searches a day at most', { help: 'The daily limits of all IPs, or less where duty hours are short' })),
    el('div', { className: 'two' },
      el('section', { className: 'card list-card', id: 'country-list' },
        el('div', { className: 'card-head' }, el('div', {}, el('h2', {}, 'Countries'), el('p', { className: 'sub' }, 'Collected from top to bottom')),
          el('label', { className: 'search' }, icon('search'), el('input', { id: 'place-search', type: 'text', placeholder: 'Search countries and towns', 'aria-label': 'Search countries and towns', value: view.q, oninput: (e) => later(() => { Object.assign(view, { q: e.target.value, page: 0, foundPage: 0 }); draw(); loadFound(); }) }))),
        segments('Show', Object.entries(FILTERS).map(([id, [name, test]]) => [id, name, named.filter(test).length]), view.filter, (id) => { view.filter = id; view.page = 0; draw(); }),
        el('ul', { className: 'countries' }, shown.slice(view.page * PAGE, (view.page + 1) * PAGE).map(countryRow)),
        pager(view.page, shown.length, PAGE, (n) => { view.page = n; view.open = null; draw(); }, 'country'),
        found && el('div', { className: 'found' }, el('h2', {}, `Towns that match "${view.q.trim()}"`), townList(found, view.foundPage, (n) => { view.foundPage = n; loadFound(); }, true))),
      el('div', { className: 'stack side-stack' },
        now && panel(status.paused ? 'Paused at' : 'Collecting now', now.name, el('div', { className: 'donut' }, ring(`${now.name} progress`, now.done, now.searches, 'searched'),
          el('dl', {}, el('div', {}, el('dt', { className: 'sub' }, 'Left'), el('dd', {}, number(now.searches - now.done - now.failed))),
            el('div', {}, el('dt', { className: 'sub' }, 'Places'), el('dd', {}, number(now.places))), el('div', {}, el('dt', { className: 'sub' }, 'Time left'), el('dd', {}, now.days === null ? 'None' : span(now.days))))), flag(now.name)),
        coverage?.coming.length > 0 && nextUp(),
        panel('What is collected', sizeName(status.minPopulation) === 'Every town' ? 'In every town' : `In towns ${sizeName(status.minPopulation).toLowerCase()} people`, el('ul', { className: 'rows' }, status.groups.map((g) => {
          const mine = status.categories.filter((c) => c.tier === g.tier);
          const on = mine.filter((c) => c.enabled);
          return el('li', { ...tip(g.name, mine.map((c) => title(c.query)).join(', ')) }, el('div', { className: 'who' }, el('strong', {}, g.name), el('span', { className: 'sub' }, `${on.length} of ${mine.length} on`)), chip(on.length ? 'on' : '', on.length ? 'On' : 'Off'));
        })), el('a', { href: '#categories' }, 'Change')))));
  if (fresh || !list) paint(); else resizing(list, paint);
}

export function chooseTownSize(s) {
  const state = { n: s.minPopulation, effect: 'Working out what this means…' };
  const show = () => openDialog({
    icon: 'places', title: 'Town size', sub: 'Leave out small towns to finish countries sooner',
    body: [el('fieldset', {}, el('legend', {}, 'Collect towns with this many people'), el('div', { className: 'choices sizes' }, SIZES.map(([n, label]) => button(label, () => { state.n = n; show(); preview(); }, { className: 'choice', 'aria-pressed': state.n === n })))), strip(el('span', { role: 'status' }, state.effect))],
    action: button('Save changes', async () => { if (await act({ action: 'town-size', minPopulation: state.n }, 'Saved. The plan is updated.', { action: 'town-size', minPopulation: s.minPopulation })) $('dialog').close(); }, { className: 'primary' }),
  });
  const preview = async () => {
    const mine = state.n;
    const p = await api('/api/control', { action: 'town-size-preview', minPopulation: mine }).catch((e) => ({ error: e.message }));
    if (mine !== state.n || !$('dialog').open) return;
    state.effect = p.error ?? `${plural(p.towns, 'town')} and ${plural(p.searches, 'search', 'searches')} worldwide.${p.first?.days != null ? ` ${p.first.name} would finish in ${span(p.first.days)}.` : ''}`;
    show();
  };
  show();
  preview();
}

export const head = (s) => ({ title: 'Places', sub: `${plural(s.world.countries, 'country', 'countries')} and ${plural(s.world.towns, 'town')}`, action: { icon: 'sliders', label: 'Town size', help: 'Town size\nLeave out small towns to finish countries sooner', run: chooseTownSize } });

const load = async (maxAge) => { [, coverage] = await Promise.all([loadCountries(maxAge), api('/api/coverage')]); draw(); if (view.open) loadTowns(); if (found) loadFound(); };
addEventListener('legion-changed', () => { loadedAt = 0; if (root && !root.hidden) load(); });

export function render(container, s) {
  root = container;
  status = s;
  if (Date.now() - loadedAt > REFRESH_MS || !countries || !coverage) load(); else draw();
}
