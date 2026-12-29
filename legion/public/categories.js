import { $, act, api, avatar, bar, button, chip, el, fill, icon, list, number, openDialog, percent, plural, span, stat, strip, tip, title, toggle } from './dom.js';
import { clusters, suggestions } from './clusters.js';
import { coverage } from './details.js';
import { isDragging, pickUp } from './motion.js';
import { firstBy, giveFirst } from './plan.js';
import { chooseTownSize, sizeName } from './places.js';

let status;
const left = (c) => Math.max(0, c.searches - c.done - c.failed);
const country = (s) => (s.current?.kind === 'town' ? s.current.country : s.current?.name) ?? null;

export const head = (s) => ({ title: 'Categories', sub: `${s.categories.filter((c) => c.enabled).length} of ${s.categories.length} are collected by the whole fleet. Drag a card to change its order.`, action: { icon: 'plus', label: 'Add a category', help: 'Add a category\nAnything you would type into Google Maps', run: () => edit(null) } });

function edit(c) {
  const name = country(status);
  const query = el('input', { id: 'category-query', value: c?.query ?? '', placeholder: 'gyms', maxLength: 60, autocomplete: 'off' });
  let tier = c?.tier ?? 1;
  const groups = status.groups.map((g) => button(g.name, () => { tier = g.tier; mark(); }, { className: 'choice low', role: 'radio' }));
  const mark = () => groups.forEach((node, i) => node.setAttribute('aria-checked', status.groups[i].tier === tier));
  mark();
  const error = el('p', { className: 'error', role: 'alert' });
  const per = status.categories[0]?.searches ?? 0;
  const details = el('div', {}, el('p', { className: 'sub' }, 'Loading…'));
  if (c) api(`/api/features?category=${encodeURIComponent(c.id)}`).then((f) => details.replaceChildren(coverage(f, c.query)));
  const form = el('form', { id: 'category-form', noValidate: true },
    el('div', { className: 'field' }, el('label', { htmlFor: 'category-query' }, 'What to search on Google Maps'), query, el('p', { className: 'sub' }, 'Write it as you would type it there: a plural in English works best, such as gyms or car washes.')),
    el('fieldset', {}, el('legend', {}, 'Group'), el('div', { className: 'choices', role: 'radiogroup', 'aria-label': 'Group' }, groups)),
    strip(c ? (c.done ? `${plural(c.places, 'place')} found so far stay. A new wording is used from the next search on.` : 'Nothing has been searched yet, so you can change it freely.')
      : `Adds about ${number(per)} searches worldwide${name ? `, ${number(status.categories[0]?.here?.searches ?? 0)} of them in ${name}` : ''}. Towns that are already done are visited again for this category only.`), c && el('div', { className: 'field' }, el('span', { className: 'label' }, 'What Google tells about them'), details), error);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const text = query.value.trim();
    if (text.length < 2) { error.textContent = 'Write what to search for, such as gyms.'; query.focus(); return; }
    const same = status.categories.find((x) => x.id !== c?.id && x.query.toLowerCase() === text.toLowerCase());
    if (same) { error.textContent = `"${same.query}" is already in ${status.groups.find((g) => g.tier === same.tier).name}.`; return; }
    if (await act(c ? { action: 'category-update', id: c.id, query: text, tier } : { action: 'category-add', query: text, tier }, c ? 'Saved' : `${text} is on the list`, (r) => (c ? { action: 'category-update', id: c.id, query: c.query, tier: c.tier, before: following(c, status) } : { action: 'category-remove', id: r.id }))) $('dialog').close();
  };
  openDialog({
    wide: Boolean(c), icon: c ? 'edit' : 'plus', title: c ? `Edit ${title(c.query)}` : 'Add a category', sub: c ? `${plural(c.places, 'place')} collected, ${plural(left(c), 'search', 'searches')} left` : 'Soldiers start on it as soon as its turn comes', body: form,
    ...(c && !c.done ? { cancel: 'Remove it', onCancel: async () => { if (await act({ action: 'category-remove', id: c.id }, `${c.query} was removed`, (r) => ({ action: 'category-restore', row: r.row }))) $('dialog').close(); } } : {}),
    action: el('button', { type: 'submit', className: 'primary', form: 'category-form' }, c ? 'Save changes' : 'Add category'),
  });
}

function card(c, s) {
  const complete = c.enabled && c.searches > 0 && !left(c);
  const name = country(s);
  const days = s.capacity ? left(c) / s.capacity : null;
  const soldiers = firstBy(s, { category: c.id });
  return el('li', { className: `cat${c.enabled ? '' : ' off'}`, data: { key: c.id, tip: [title(c.query), `${plural(c.places, 'place')} collected so far`, `${number(c.done)} searches done, ${number(left(c))} left`, name && c.here && `${name}: ${number(c.here.done)} of ${number(c.here.searches)}`, c.enabled ? days !== null && days > 0 && `Alone it would take ${span(days)}` : 'Switched off. Its places are kept.'].filter(Boolean).join('\n') },
    onpointerdown: (event) => pickUp(event, event.currentTarget, [...document.querySelectorAll('.board .cats')], (list, before) =>
      act({ action: 'category-update', id: c.id, tier: Number(list.dataset.tier), before: before?.dataset.key ?? null }, `${c.query} moved`, { action: 'category-update', id: c.id, tier: c.tier, before: following(c, s) })) },
  complete && el('span', { className: 'corner' }, 'Done'),
  el('div', { className: 'cat-top' }, el('strong', {}, title(c.query)), toggle(`Collect ${c.query}`, c.enabled, (enabled) => act({ action: 'category-update', id: c.id, enabled }, enabled ? `${c.query} will be collected` : `${c.query} is off. Its places are kept.`, { action: 'category-update', id: c.id, enabled: !enabled }))),
  bar(`${c.query} progress`, c.here && c.enabled ? c.here.done : c.done, c.here && c.enabled ? c.here.searches : c.searches),
  el('div', { className: 'cat-foot sub' }, el('span', {}, !c.enabled && !c.places ? 'Off' : [plural(c.places, 'place'), c.here && c.enabled && percent(c.here.done, c.here.searches)].filter(Boolean).join(', ')),
    el('span', { className: 'cat-tools' }, button(soldiers.length ? [avatar(soldiers[0]), soldiers.length > 1 ? `+${soldiers.length - 1} first` : 'first'] : 'Give to…', () => giveFirst({ category: c.id }), { className: 'link give', 'aria-label': `Give ${c.query} to soldiers`, data: { tip: soldiers.length ? `${list(soldiers)} ${soldiers.length > 1 ? 'do' : 'does'} this first\nClick to change` : 'Give to…\nChosen soldiers do this first' } }), button(icon('edit'), () => edit(c), { className: 'bare', 'aria-label': `Edit ${c.query}` }))));
}
const following = (c, s) => { const group = s.categories.filter((x) => x.tier === c.tier); return group[group.indexOf(c) + 1]?.id ?? null; };

export function render(root, s) {
  status = s;
  if (isDragging()) return;
  const on = s.categories.filter((c) => c.enabled);
  const busiest = [...s.categories].sort((a, b) => b.places - a.places)[0];
  fill(root,
    el('div', { className: 'stats' },
      stat('layers', 'Collected categories', `${on.length} of ${s.categories.length}`, 'switched on', { main: true, help: 'Switch any of them on or off. Nothing already collected is lost.' }),
      stat('search', 'Searches left', number(on.reduce((n, c) => n + left(c), 0)), 'in all countries', { help: 'For the categories that are on' }),
      stat('places', 'Most found', busiest?.places ? title(busiest.query) : 'Nothing yet', busiest?.places ? plural(busiest.places, 'place') : 'collection has not started'),
      stat('sliders', 'Town size', sizeName(s.minPopulation), s.minPopulation ? 'people' : 'nothing left out', { extra: button('Change', () => chooseTownSize(s), { className: 'link' }) })),
    suggestions(s),
    clusters(s),
    el('div', { className: 'board' }, s.groups.map((g, i) => {
      const mine = s.categories.filter((c) => c.tier === g.tier);
      return el('section', { className: 'card column', data: { key: `group-${g.tier}` } }, el('div', { className: 'card-head' }, el('div', {}, el('h2', {}, g.name), el('p', { className: 'sub' }, ['First in each town', 'Then these', 'Then these', 'Last in each town'][i])), chip(mine.some((c) => c.enabled) ? 'on' : '', `${mine.filter((c) => c.enabled).length} on`)),
        el('ul', { className: 'cats', data: { tier: g.tier } }, mine.map((c) => card(c, s))));
    })));
}
