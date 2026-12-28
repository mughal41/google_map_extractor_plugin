/** Mixes of categories that belong together for you, such as everything one errand needs. */
import { $, act, api, avatar, bar, button, el, icon, morph, number, openDialog, panel, percent, list, plural, span, strip, title, toggle } from './dom.js';
import { showCategory } from './data.js';
import { firstBy, giveFirst } from './plan.js';

/** Ready-made clusters, one click away. The first three come with a new Legion. */
const IDEAS = [
  ['Everyday mix', ['banks', 'atms', 'supermarkets', 'gyms', 'bakeries', 'hotels']], ['Health', ['hospitals', 'clinics', 'pharmacies', 'medical_laboratories', 'dentists']],
  ['Travel', ['hotels', 'restaurants', 'gas_stations', 'bus_stations', 'train_stations', 'atms']], ['Food and drink', ['restaurants', 'cafes', 'bakeries', 'supermarkets']],
  ['Home repairs', ['plumbers', 'electricians', 'hardware_stores', 'furniture_stores']], ['Shopping', ['supermarkets', 'clothing_stores', 'electronics_stores', 'furniture_stores']],
  ['Beauty and fitness', ['beauty_salons', 'barber_shops', 'gyms']], ['Public services', ['police_stations', 'fire_stations', 'post_offices', 'hospitals', 'schools']],
  ['Car owners', ['gas_stations', 'car_repair']], ['Days out', ['parks', 'cinemas', 'restaurants', 'cafes', 'hotels']], ['Moving house', ['real_estate_agencies', 'lawyers', 'banks', 'schools', 'furniture_stores']],
];
const sum = (rows, key) => rows.reduce((n, c) => n + c[key], 0);

export function editCluster(k, s) {
  const form = { name: k?.name ?? '', chosen: new Set(k?.categories ?? []), error: '' };
  const show = () => openDialog({
    icon: 'layers', title: k ? `Edit ${k.name}` : 'New cluster', sub: 'Mix any categories. They keep their place on the board.', wide: true,
    body: [el('div', { className: 'field' }, el('label', { htmlFor: 'cluster-name' }, 'Name'), el('input', { id: 'cluster-name', value: form.name, placeholder: 'Everyday mix', maxLength: 40, autocomplete: 'off', oninput: (e) => { form.name = e.target.value; } })),
      !k && ready(s).length > 0 && el('div', { className: 'labels', role: 'group', 'aria-label': 'Ideas' }, el('span', { className: 'sub' }, 'Start from'), ready(s).map(([name, ids]) => button(name, () => { form.name = name; form.chosen = new Set(ids.filter((id) => s.categories.some((c) => c.id === id))); $('cluster-name').value = name; show(); }, { className: 'label-chip' }))),
      s.groups.map((g) => el('fieldset', { data: { key: `g${g.tier}` } }, el('legend', {}, g.name), el('div', { className: 'labels' }, s.categories.filter((c) => c.tier === g.tier).map((c) => button([morph(form.chosen.has(c.id) ? 'check' : 'plus'), title(c.query)],
        () => { if (!form.chosen.delete(c.id)) form.chosen.add(c.id); show(); }, { className: 'label-chip', 'aria-pressed': form.chosen.has(c.id), data: { key: c.id } }))))),
      strip(form.error || (form.chosen.size ? `${plural(form.chosen.size, 'category', 'categories')} chosen. A place that fits several counts once.` : 'Choose at least one category.'))],
    ...(k ? { cancel: 'Remove it', onCancel: async () => { if (await act({ action: 'cluster-remove', id: k.id }, `${k.name} was removed. Its places stay.`, (r) => ({ action: 'cluster-save', id: r.id, name: r.name, categories: r.categories }))) $('dialog').close(); } } : {}),
    action: button(k ? 'Save changes' : 'Create cluster', async () => {
      const name = form.name.trim();
      if (!name || !form.chosen.size) { form.error = name ? 'Choose at least one category.' : 'Give the cluster a name.'; show(); $('cluster-name').focus(); return; }
      const done = await act({ action: 'cluster-save', ...(k ? { id: k.id } : {}), name, categories: [...form.chosen] }, k ? 'Cluster saved' : `${name} is ready`, (r) => (k ? { action: 'cluster-save', id: k.id, name: k.name, categories: k.categories } : { action: 'cluster-remove', id: r.id }));
      if (done) $('dialog').close();
    }, { className: 'primary' }),
  });
  show();
}

/** Who does a cluster or category before anything else, and the button to change that. */
export const duty = (names, on, name, run) => el('div', { className: 'plan-foot duty-foot', data: { key: 'duty' } },
  names.length ? el('span', { className: 'plan-soldiers' }, names.slice(0, 3).map((n) => avatar(n)), el('span', { className: 'sub' }, `${names.length > 2 ? `${names.length} soldiers` : list(names)} first`)) : el('span', { className: 'sub' }, on ? 'Everyone, in turn' : 'Nobody, it is off'),
  button([icon('fleet'), 'Give to…'], run, { 'aria-label': `Give ${name} to soldiers`, data: { tip: `Give ${name} to soldiers\nThey do it first, in every country` } }));

function card(k, s) {
  const mine = s.categories.filter((c) => k.categories.includes(c.id));
  const on = mine.filter((c) => c.enabled);
  const all = on.length === mine.length;
  const here = mine.every((c) => c.here) ? s.current?.country ?? s.current?.name : null;
  const [done, searches] = here ? [mine.reduce((n, c) => n + c.here.done, 0), mine.reduce((n, c) => n + c.here.searches, 0)] : [sum(mine, 'done'), sum(mine, 'searches')];
  const ids = mine.map((c) => c.id);
  const change = (want) => { const moved = mine.filter((c) => c.enabled !== want).map((c) => c.id); return act({ action: 'categories-enable', on: want ? ids : [], off: want ? [] : ids }, want ? `${k.name} will be collected` : `${k.name} is off. Its places are kept.`, { action: 'categories-enable', on: want ? [] : moved, off: want ? moved : [] }); };
  return el('li', { className: 'cluster', data: { key: k.id, tip: [k.name, mine.map((c) => `${title(c.query)}${c.enabled ? '' : ' (off)'}`).join(', '), `${number(sum(mine, 'done'))} searches done, ${number(sum(mine, 'searches') - sum(mine, 'done') - sum(mine, 'failed'))} left worldwide`].join('\n') } },
    el('div', { className: 'cat-top' }, el('strong', {}, k.name), toggle(`Collect all of ${k.name}`, all, change)),
    el('div', { className: 'labels' }, mine.slice(0, 5).map((c) => el('span', { className: `label-chip${c.enabled ? '' : ' off'}` }, title(c.query))), mine.length > 5 && el('span', { className: 'label-chip' }, `+${mine.length - 5}`)),
    bar(`${k.name} progress`, done, searches),
    el('div', { className: 'cat-foot sub' }, el('span', {}, `${plural(k.places, 'place')}, ${on.length} of ${mine.length} on`), el('span', {}, here ? `${percent(done, searches)} of ${here}` : percent(done, searches))),
    duty(firstBy(s, { cluster: k.id }), on.length > 0, k.name, () => giveFirst({ cluster: k.id })),
    el('div', { className: 'pair' }, button([icon('data'), 'Data'], () => showCategory(`cluster:${k.id}`), { 'aria-label': `See the places of ${k.name}` }), button([icon('edit'), 'Edit'], () => editCluster(k, s), { 'aria-label': `Edit ${k.name}` })));
}

const ready = (s) => IDEAS.map(([name, ids]) => [name, ids.filter((id) => s.categories.some((c) => c.id === id))]).filter(([name, ids]) => ids.length > 1 && !s.clusters.some((k) => k.name.toLowerCase() === name.toLowerCase()));

export const clusters = (s) => panel('Clusters', 'Mixes of categories. The switch is for the whole fleet. Give to… lets chosen soldiers do one first.', el('div', { className: 'stack' }, el('ul', { className: 'clusters' }, s.clusters.map((k) => card(k, s)),
  el('li', { className: 'enlist-slot', data: { key: '+cluster' } }, button([el('span', { className: 'tile' }, morph('plus')), el('strong', {}, 'New cluster'), el('span', { className: 'sub' }, 'Choose your own mix')], () => editCluster(null, s)))),
ready(s).length > 0 && el('div', { className: 'labels ready' }, el('span', { className: 'sub' }, 'Ready-made, add with one click'), ready(s).map(([name, ids]) => button([morph('plus'), name], () => act({ action: 'cluster-save', name, categories: ids }, `${name} is ready`, (r) => ({ action: 'cluster-remove', id: r.id })),
  { className: 'label-chip', data: { key: name, tip: `${name}\n${ids.map((id) => title(s.categories.find((c) => c.id === id).query)).join(', ')}` } })))));

let kinds = [];
let kindsAt = 0;
/** Words that say nothing about the kind of place. */
const PLAIN = /^(medical|cent(er|re)|clinics?|services?|stores?|shops?|general|private|government|doctors?|repair|stations?|the|and|of|health|care|office|consultant)$/;
const stems = (text) => text.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2 && !PLAIN.test(w)).map((w) => w.slice(0, 4));
const many = (name) => { const text = name.toLowerCase(); return /[^aeiou]y$/.test(text) ? `${text.slice(0, -1)}ies` : /(s|x|ch|sh)$/.test(text) ? `${text}es` : `${text}s`; };
const DISMISSED = 'legion-hidden-ideas';
const left = (c) => (c.here ? c.here.searches - c.here.done : c.searches - c.done);

/** What to collect next, worked out from what is there. Each says why, and does it with one click. */
function ideas(s) {
  const found = [];
  const days = (n) => (s.capacity ? `about ${span(n / s.capacity)} at today's speed` : `${number(n)} searches`);
  const where = s.current?.country ?? s.current?.name ?? 'all countries';
  const seen = (stem) => kinds.filter((k) => stems(k.name).includes(stem)).reduce((n, k) => n + k.places, 0);
  // Google already returned places of a kind that is switched off.
  const off = s.categories.filter((c) => !c.enabled).map((c) => ({ c, n: Math.max(0, ...stems(c.query).map(seen)) })).filter((x) => x.n >= 10).sort((a, b) => b.n - a.n)[0];
  if (off) found.push({ id: `on-${off.c.id}`, icon: 'target', text: `Switch on ${title(off.c.query)}`, why: `Other searches already found ${number(off.n)} by chance. Collecting the rest in ${where} takes ${days(left(off.c))}.`, label: 'Switch on',
    run: () => act({ action: 'categories-enable', on: [off.c.id], off: [] }, `${off.c.query} will be collected`, { action: 'categories-enable', on: [], off: [off.c.id] }) });
  // A kind nobody has asked for yet.
  const known = new Set(s.categories.flatMap((c) => stems(c.query)));
  const fresh = kinds.find((k) => k.places >= 20 && stems(k.name).length && !stems(k.name).some((x) => known.has(x)));
  if (fresh) found.push({ id: `add-${fresh.name}`, icon: 'plus', text: `Add "${title(many(fresh.name))}"`, why: `${number(fresh.places)} places call themselves ${fresh.name.toLowerCase()}, and no category looks for them.`, label: 'Add it',
    run: () => act({ action: 'category-add', query: many(fresh.name), tier: 2 }, `${many(fresh.name)} is on the list`, (r) => ({ action: 'category-remove', id: r.id })) });
  // The cluster that needs the least to be whole.
  const rows = s.clusters.map((k) => { const mine = s.categories.filter((c) => k.categories.includes(c.id)); const missing = mine.filter((c) => !c.enabled); return { k, mine, missing, share: 1 - missing.length / mine.length }; });
  const nearly = rows.filter((r) => r.missing.length && r.share >= .3).sort((a, b) => b.share - a.share)[0];
  if (nearly) found.push({ id: `whole-${nearly.k.id}-${nearly.missing.length}`, icon: 'layers', text: `Complete ${nearly.k.name}`, why: `${nearly.mine.length - nearly.missing.length} of its ${nearly.mine.length} categories are on. The others (${nearly.missing.map((c) => title(c.query)).join(', ')}) add ${days(nearly.missing.reduce((n, c) => n + left(c), 0))} in ${where}.`, label: 'Switch them on',
    run: () => { const ids = nearly.missing.map((c) => c.id); return act({ action: 'categories-enable', on: ids, off: [] }, `${nearly.k.name} is complete`, { action: 'categories-enable', on: [], off: ids }); } });
  const late = s.categories.filter((c) => c.enabled && c.tier === 1);
  if (late.length > 12) found.push({ id: 'many-first', icon: 'sliders', text: 'Move some categories out of Essentials', why: `${late.length} are collected first, so every town takes long before the next one starts.`, label: 'Look', run: () => document.querySelector('.board').scrollIntoView({ behavior: 'smooth' }) });
  const hidden = new Set(JSON.parse(localStorage.getItem(DISMISSED) ?? '[]'));
  return found.filter((x) => !hidden.has(x.id)).slice(0, 3);
}

export function suggestions(s) {
  if (Date.now() - kindsAt > 60_000) { kindsAt = Date.now(); api('/api/kinds').then((rows) => { kinds = rows; dispatchEvent(new Event('legion-render')); }); }
  const all = ideas(s);
  if (!all.length) return null;
  return el('ul', { className: 'ideas', 'aria-label': 'Suggestions', data: { key: 'ideas' } }, all.map((x) => el('li', { className: 'card', data: { key: x.id } }, el('div', { className: 'title' }, el('span', { className: 'tile solid' }, icon(x.icon)), el('strong', {}, x.text)), el('p', { className: 'sub' }, x.why),
    el('div', { className: 'pair' }, button('Not now', () => { localStorage.setItem(DISMISSED, JSON.stringify([...JSON.parse(localStorage.getItem(DISMISSED) ?? '[]'), x.id])); dispatchEvent(new Event('legion-render')); }, { className: 'quiet' }), button(x.label, x.run, { className: 'primary' })))));
}
