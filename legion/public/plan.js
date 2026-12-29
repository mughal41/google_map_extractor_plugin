/** Plans: what soldiers do first and when they work. See one, choose one, make one, and give it to soldiers. */
import { $, act, api, avatar, button, chip, el, flag, icon, list, morph, number, openDialog, panel, plural, span, stepper, strip, title, workerState } from './dom.js';
import { picker, tick } from './controls.js';
import { loadCountries } from './places.js';
import { chosenHours, hoursEffect, hoursFields, hoursForm, hoursText } from './schedule.js';

const STANDARD = { id: null, name: 'Standard plan', cluster: null, categories: [], focus: null, schedule: null, ready: true };
const PICTURES = { health: 'heart', everyday: 'bag', travel: 'globe', night: 'clock' };
const picture = (plan) => (plan.id ? PICTURES[plan.id] ?? 'calendar' : 'star');
const every = (s) => [STANDARD, ...s.plans];
export const planOf = (w, s) => s.plans.find((p) => p.id === w.plan) ?? STANDARD;
export const planText = (w, s) => planOf(w, s).name;

const clusterOf = (plan, s) => (plan.categories?.length ? undefined : s.clusters.find((c) => c.id === plan.cluster));
/** The categories a plan puts first: its own choice, or those of its cluster. None means all in order. */
const firstOf = (plan, s) => (plan.categories?.length ? plan.categories : clusterOf(plan, s)?.categories ?? []);
const word = (c) => (/^atms?$/i.test(c.query) ? title(c.query) : c.query);
/** The first few names, and how many more. */
const some = (all, n = 3) => (all.length > n + 1 ? `${all.slice(0, n).join(', ')} and ${all.length - n} more` : list(all));
const queries = (s, test) => s.categories.filter(test).map(word);
const firstWords = (plan, s) => queries(s, (c) => firstOf(plan, s).includes(c.id));
/** Categories the plan puts first that nobody collects yet. */
const missing = (plan, s) => s.categories.filter((c) => firstOf(plan, s).includes(c.id) && !c.enabled);

function what(plan, s) {
  const cluster = clusterOf(plan, s);
  if (!firstOf(plan, s).length) return `Everything that is switched on: ${some(queries(s, (c) => c.enabled))}`;
  return cluster ? `${cluster.name} first: ${some(firstWords(plan, s))}. Then the rest.` : `${title(some(firstWords(plan, s)))} first. Then the rest.`;
}
const where = (plan, now) => (plan.focus ? `${plan.focus} first, then country by country` : `Country by country${now ? `, now ${now}` : ''}`);
const when = (plan, s) => (plan.schedule ? hoursText(plan.schedule) : `${hoursText(s.schedule)}, like the fleet`);
const short = (plan, s) => [firstOf(plan, s).length ? some(firstWords(plan, s), 2) : 'Everything', plan.focus && `in ${plan.focus}`, plan.schedule && hoursText(plan.schedule)].filter(Boolean).join(', ').replace(/^./, (x) => x.toUpperCase());
/** The whole plan in a sentence or two, for its card. */
const summary = (plan, s) => [firstOf(plan, s).length ? `${title(some(firstWords(plan, s), 2))} first, then the rest` : 'Every category, one after the other', plan.focus ? `Starts in ${plan.focus}` : !plan.id && 'Country by country', plan.schedule && `Works ${hoursText(plan.schedule)}`].filter(Boolean).join('. ');

const line = (name, label, text) => el('li', { data: { key: label } }, icon(name), el('div', { className: 'who' }, el('span', { className: 'sub' }, label), el('strong', {}, text)));
const story = (plan, s, now) => [line('layers', 'What', what(plan, s)), line('places', 'Where', where(plan, now)), line('clock', 'When', when(plan, s))];

/** The searches a plan leads to, asked from the same code that hands them out. */
const preview = (plan, on = []) => {
  const query = new URLSearchParams({ focus: plan.focus ?? '', cluster: plan.cluster ?? '' });
  on.forEach((c) => query.append('on', c.id));
  (plan.categories ?? []).forEach((id) => query.append('category', id));
  return api(`/api/coverage?${query}`);
};

function route(heading, found, countries) {
  const coming = found?.coming.slice(0, 3) ?? [];
  const after = countries.find((c) => !c.skipped && c.done + c.failed < c.searches && c.name !== coming[0]?.country);
  const row = (key, image, name, text) => el('li', { data: { key } }, image, el('div', { className: 'who' }, el('strong', {}, name), el('span', { className: 'sub' }, text)));
  return el('section', { className: 'route', data: { key: 'route' } }, el('h3', {}, heading),
    !found ? el('p', { className: 'sub' }, 'Asking the General…') : !coming.length ? el('p', { className: 'sub' }, 'Nothing is left to search.')
      : el('ol', {}, coming.map((c, i) => row(`${c.town}${c.category}`, flag(c.country), `${title(c.category)} in ${c.town}`, `${i ? 'Then' : 'Next'}, ${plural(c.left, 'search', 'searches')} left`)),
        after && row('after', flag(after.name), after.name, `Once ${coming[0].country} is complete${after.startsIn && coming[0].country !== after.name && after.startsIn > 1 ? `, in about ${span(after.startsIn)}` : ''}`)));
}

const speed = (w, s) => {
  const egress = s.egress.find((e) => e.key === w.egress);
  const others = s.workers.filter((x) => x.egress === w.egress && x.name !== w.name).map((x) => x.name);
  return `Up to ${number(egress?.limit ?? 0)} searches a day${others.length ? `, shared with ${list(others)}` : ''}`;
};

/** Tells what a soldier's plan is, what it does now and what follows. */
export async function soldierPlan(name) {
  const [s, countries] = await Promise.all([api('/api/status'), loadCountries()]);
  const w = s.workers.find((x) => x.name === name);
  const plan = planOf(w, s);
  const found = await preview(plan);
  const now = w.job ? `Searching ${w.job.query} in ${w.job.town}` : workerState(w, s.paused)[1];
  openDialog({
    icon: 'calendar', title: `${name}'s plan`, sub: 'What it does, and what comes next', wide: true, cancel: 'Close',
    body: [
      el('div', { className: 'plan-now dots', data: { key: 'now' } }, el('span', { className: 'tile' }, icon(picture(plan))), el('div', { className: 'who' }, el('span', {}, 'Current plan'), el('strong', {}, plan.name)),
        el('div', { className: 'who' }, el('span', {}, 'Right now'), el('strong', {}, now), el('span', {}, `${plural(w.searchesToday, 'search', 'searches')} today`))),
      el('div', { className: 'plan-sides' }, el('ul', { className: 'plan-story' }, story(plan, s, found.coming[0]?.country), line('bolt', 'Speed', speed(w, s))), route('Next searches', found, countries))],
    action: button([icon('edit'), 'Change plan'], () => choosePlan([name]), { className: 'primary' }),
  });
}

/** Pick a ready-made or own plan for these soldiers, with its effect beside it. */
export async function choosePlan(names, picked) {
  const [s, countries] = await Promise.all([api('/api/status'), loadCountries()]);
  const soldiers = s.workers.filter((w) => names.includes(w.name));
  const shared = soldiers.every((w) => w.plan === soldiers[0].plan) ? planOf(soldiers[0], s) : null;
  const who = names.length > 1 ? `${names.length} soldiers` : names[0];
  const view = { plan: every(s).find((p) => p.id === picked) ?? shared ?? STANDARD, on: true, found: null };
  let asked = 0;
  const load = async () => {
    const mine = ++asked;
    view.found = null;
    show();
    const found = await preview(view.plan, view.on ? missing(view.plan, s) : []);
    if (mine === asked && $('dialog').open) { view.found = found; show(); }
  };
  const option = (p) => el('li', { data: { key: p.id ?? 'standard' } }, button([el('span', { className: 'tile' }, icon(picture(p))), el('span', { className: 'who' }, el('strong', {}, p.name), el('span', { className: 'sub' }, short(p, s))), p === shared && chip('on', 'Current')], () => { view.plan = p; load(); }, { className: 'plan-option', 'aria-pressed': p === view.plan }));
  const own = s.plans.filter((p) => !p.ready);
  const show = () => {
    const off = missing(view.plan, s);
    const empty = off.length > 0 && !view.on && off.length === firstOf(view.plan, s).length;
    openDialog({
      icon: 'calendar', title: `Choose a plan for ${who}`, sub: 'Pick one to see what it would do. Nothing changes until you give it.', wide: 'more',
      body: el('div', { className: 'plan-pick' },
        el('div', { className: 'plan-options' }, el('h3', {}, 'Ready-made'), el('ul', {}, [STANDARD, ...s.plans.filter((p) => p.ready)].map(option)),
          el('h3', {}, 'Your own'), own.length > 0 && el('ul', {}, own.map(option)),
          button([icon('plus'), 'Make your own plan'], () => makePlan(names), { className: 'plan-new' })),
        el('div', { className: 'plan-effect', data: { key: 'effect' } }, el('div', { className: 'title' }, el('strong', { className: 'big' }, view.plan.name), view.plan.id && button([icon('edit'), 'Edit'], () => makePlan(names, view.plan), { className: 'link' })),
          el('ul', { className: 'plan-story' }, story(view.plan, s, view.found?.coming[0]?.country)),
          off.length > 0 && el('div', { className: 'plan-on', data: { key: 'on' } }, tick('Switch them on too', view.on, (on) => { view.on = on; load(); }),
            el('span', {}, el('strong', {}, `Also switch on ${list(off.map((c) => c.query))}`), el('span', { className: 'sub' }, ' Nobody collects these yet. The whole fleet will.'))),
          empty && strip('Nothing in this plan is collected yet, so switch it on.'),
          route(`What ${who} would do next`, view.found, countries))),
      cancel: 'Back', onCancel: () => (names.length === 1 ? soldierPlan(names[0]) : $('dialog').close()),
      action: button(view.plan === shared ? `${who} ${names.length > 1 ? 'have' : 'has'} this plan` : `Give ${who} this plan`, async () => { if (await give(s, soldiers.map((w) => [w, view.plan.id]), view.plan.name, view.on ? off : [])) { if (names.length === 1) soldierPlan(names[0]); else $('dialog').close(); } },
        { className: 'primary', disabled: view.plan === shared || empty || !view.found }),
    });
  };
  await load();
}

/** `gives` are pairs of a soldier and the id of its new plan. */
function give(s, gives, name, on = []) {
  const ids = on.map((c) => c.id);
  const names = gives.map(([w]) => w.name);
  return act({ action: 'plan-give', gives: gives.map(([w, plan]) => ({ name: w.name, plan })), on: ids }, `${some(names)} ${names.length > 1 ? 'have' : 'has'} a new plan: ${name}`,
    { action: 'plan-give', gives: gives.map(([w]) => ({ name: w.name, plan: w.plan })), off: ids });
}

const without = (name, s) => { const taken = new Set(every(s).map((p) => p.name.toLowerCase())); for (let i = 1; ; i += 1) { const x = i > 1 ? `${name} ${i}` : name; if (!taken.has(x.toLowerCase())) return x; } };
const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

/** Soldiers that do this cluster, or this category, before anything else. */
export const firstBy = (s, { cluster, category }) => s.workers.filter((w) => { const p = planOf(w, s); return cluster ? clusterOf(p, s)?.id === cluster : firstOf(p, s).includes(category); }).map((w) => w.name);

/** From the Categories page: hand a cluster or one category to soldiers. Uses the plan that says just that, or makes it. */
export async function giveFirst({ cluster = null, category = null }) {
  const s = await api('/api/status');
  const categories = category ? [category] : [];
  const plan = s.plans.find((p) => !p.focus && !p.schedule && (category ? same(p.categories ?? [], categories) : clusterOf(p, s)?.id === cluster));
  const name = category ? title(s.categories.find((c) => c.id === category).query) : s.clusters.find((k) => k.id === cluster).name;
  givePlan(plan?.id, plan ? null : { name: without(`${name} first`, s), cluster, categories, focus: null, schedule: null });
}

/** Tick the soldiers that should have this plan. A `draft` is saved together with them. */
async function givePlan(id, draft = null) {
  const s = await api('/api/status');
  const plan = draft ?? every(s).find((p) => p.id === id);
  const before = new Set(s.workers.filter((w) => planOf(w, s) === plan).map((w) => w.name));
  const chosen = new Set(before);
  const show = () => {
    const changed = s.workers.filter((w) => chosen.has(w.name) !== before.has(w.name));
    const off = changed.some((w) => chosen.has(w.name)) ? missing(plan, s) : [];
    const flip = (w) => { if (!id && !draft && before.has(w.name)) return; chosen.has(w.name) ? chosen.delete(w.name) : chosen.add(w.name); show(); };
    openDialog({
      icon: picture(plan), title: draft || firstOf(plan, s).length ? `Who does ${plan.name.replace(/ first$/, '')} first?` : `Who follows "${plan.name}"?`, sub: draft || firstOf(plan, s).length ? 'They do this first, then help with the rest. It replaces the plan they have now.' : id ? 'Soldiers you untick go back to the standard plan' : 'Tick soldiers to bring them back to the standard plan', wide: true,
      body: [el('ul', { className: 'plan-list' }, s.workers.map((w) => el('li', { className: chosen.has(w.name) ? 'on' : '', data: { key: w.name }, onclick: (e) => { if (!e.target.closest('button')) flip(w); } },
        tick(w.name, chosen.has(w.name), () => flip(w)), avatar(w.name), el('div', { className: 'who' }, el('strong', {}, w.name), el('span', { className: 'sub' }, before.has(w.name) ? 'Follows it now' : `Now: ${planText(w, s)}`))))),
      off.length > 0 && strip(`This also switches on ${list(off.map((c) => c.query))} for the whole fleet, because nobody collects ${off.length > 1 ? 'them' : 'it'} yet.`)],
      action: button('Save', async () => {
        const mine = draft ? (await act({ action: 'plan-save', ...draft }))?.id : id;
        if (draft && !mine) return;
        if (await give(s, changed.map((w) => [w, chosen.has(w.name) ? mine : null]), mine && changed.some((w) => chosen.has(w.name)) ? plan.name : STANDARD.name, off)) $('dialog').close(); }, { className: 'primary', disabled: !changed.length }),
    });
  };
  show();
}

const OWN = 'own';
const STEPS = ['What and where', 'When', 'Name and check'];

/** Three steps to a plan of your own. With `names` it is given to those soldiers at the end. With `old` that plan is changed. */
export async function makePlan(names = [], old = null) {
  const [s, countries] = await Promise.all([api('/api/status'), loadCountries()]);
  const form = { step: 0, cluster: old?.categories?.length ? OWN : clusterOf(old ?? {}, s)?.id ?? '', categories: new Set(old?.categories ?? []), focus: old?.focus ?? '', name: old?.name ?? '', typed: Boolean(old), found: null, error: '', ...hoursForm(old?.schedule) };
  const draft = () => ({ ...old, name: form.name.trim(), cluster: form.cluster === OWN ? null : form.cluster || null, categories: form.cluster === OWN ? s.categories.filter((c) => form.categories.has(c.id)).map((c) => c.id) : [], focus: form.focus || null, schedule: chosenHours(form) });
  const suggest = () => {
    const kind = clusterOf(draft(), s)?.name ?? (firstOf(draft(), s).length ? title(some(firstWords(draft(), s), 1)) : null);
    const base = [kind, form.focus && `${kind ? 'in ' : ''}${form.focus}`].filter(Boolean).join(' ') || 'Everything';
    const wanted = `${base}${form.mode === 'custom' ? `, ${form.to <= form.from ? 'nights' : 'set hours'}` : ''}`;
    const taken = new Set(every(s).filter((p) => p !== old).map((p) => p.name.toLowerCase()));
    for (let i = 1; ; i += 1) { const name = i > 1 ? `${wanted} ${i}` : wanted; if (!taken.has(name.toLowerCase())) return name; }
  };
  const users = old ? s.workers.filter((w) => w.plan === old.id).map((w) => w.name) : [];
  const back = () => (names.length ? choosePlan(names, old?.id) : $('dialog').close());
  const go = async (step) => {
    form.step = step;
    form.error = '';
    if (step === 2) { if (!form.typed) form.name = suggest(); form.found = null; show(); form.found = await preview(draft(), missing(draft(), s)); if (form.step !== 2 || !$('dialog').open) return; }
    show();
  };
  const kind = (id, name, image, text) => button([icon(image), el('span', {}, name), el('span', { className: 'sub' }, text)], () => { form.cluster = id; show(); }, { className: 'choice', 'aria-pressed': form.cluster === id, data: { key: `kind-${id}` } });

  const views = [
    () => ({
      sub: 'What should be collected first?',
      body: [el('div', {}, el('span', { className: 'label' }, 'Kind of place'), el('div', { className: 'choices plan-mixes' }, kind('', 'Everything', 'star', some(queries(s, (c) => c.enabled), 2)),
        s.clusters.map((c) => kind(c.id, c.name, PICTURES[c.id] ?? 'layers', some(queries(s, (x) => c.categories.includes(x.id)), 2))), kind(OWN, 'Choose categories', 'sliders', 'Any of them'))),
      form.cluster === OWN && el('div', { className: 'plan-own', data: { key: 'own' } }, s.groups.map((g) => el('fieldset', { data: { key: `g${g.tier}` } }, el('legend', {}, g.name), el('div', { className: 'labels' }, s.categories.filter((c) => c.tier === g.tier).map((c) => button([morph(form.categories.has(c.id) ? 'check' : 'plus'), title(c.query)],
        () => { if (!form.categories.delete(c.id)) form.categories.add(c.id); show(); }, { className: 'label-chip', 'aria-pressed': form.categories.has(c.id), data: { key: c.id } })))))),
      el('div', { className: 'field', data: { key: 'country' } }, el('span', { className: 'label' }, 'Country'), picker('plan-country', 'Country', [['', 'Country by country, in the order on Places'], ...countries.filter((c) => !c.skipped).map((c) => [c.name, `${c.name} first`])], form.focus, (name) => { form.focus = name; show(); })),
      strip(form.cluster === OWN && !form.categories.size ? 'Choose at least one category.' : `${what(draft(), s)}${/[.]$/.test(what(draft(), s)) ? '' : '.'} ${where(draft())}.`)],
      cancel: names.length ? 'Back' : 'Cancel', onCancel: back, action: button('Next', () => go(1), { className: 'primary', disabled: form.cluster === OWN && !form.categories.size }),
    }),
    () => {
      const hours = chosenHours(form);
      return { sub: 'When may its soldiers search?', body: [...hoursFields(form, show, 'Same as the fleet', hoursText(s.schedule), 'fleet'), strip(hoursEffect(hours ?? s.schedule, 200, s.timeZone))],
        cancel: 'Back', onCancel: () => go(0), action: button('Next', () => go(2), { className: 'primary', disabled: Boolean(hours) && !hours.days.length }) };
    },
    () => {
      const off = missing(draft(), s);
      return {
        sub: old && users.length ? `Changes what ${some(users)} ${users.length > 1 ? 'do' : 'does'}` : 'Give it a name, so you can use it again',
        body: [el('div', { className: 'field' }, el('label', { htmlFor: 'plan-name' }, 'Name'), el('input', { id: 'plan-name', type: 'text', maxLength: 60, autocomplete: 'off', value: form.name, oninput: (e) => { form.name = e.target.value; form.typed = true; } })),
          el('div', { className: 'plan-sides' }, el('ul', { className: 'plan-story' }, story(draft(), s, form.found?.coming[0]?.country)), route('It would do this next', form.found, countries)),
          off.length > 0 && strip(`Nobody collects ${list(off.map((c) => c.query))} yet. ${names.length || users.length ? 'Saving switches them on for the whole fleet.' : 'They are switched on when you give the plan to a soldier.'}`),
          form.error && strip(form.error)],
        cancel: 'Back', onCancel: () => go(1),
        action: button(old ? 'Save changes' : names.length ? `Save and give to ${names.length > 1 ? `${names.length} soldiers` : names[0]}` : 'Save plan', save, { className: 'primary', disabled: !form.found }),
      };
    },
  ];

  async function save() {
    const plan = draft();
    if (!plan.name) { form.error = 'Give the plan a name.'; show(); return; }
    const fields = ({ name, cluster, categories, focus, schedule }) => ({ name, cluster, categories: categories ?? [], focus, schedule });
    if (every(s).some((p) => p.id !== (old?.id ?? '') && p.name.toLowerCase() === plan.name.toLowerCase())) { form.error = `Another plan is called "${plan.name}". Choose another name.`; show(); return; }
    const off = missing(plan, s);
    if (old) {
      if (!await act({ action: 'plan-save', id: old.id, ...fields(plan) }, `${plan.name} is saved`, { action: 'plan-save', id: old.id, ...fields(old) })) return;
      if (users.length && off.length) await act({ action: 'categories-enable', on: off.map((c) => c.id), off: [] }, `${title(list(off.map((c) => c.query)))} will be collected`, { action: 'categories-enable', on: [], off: off.map((c) => c.id) });
      back();
      return;
    }
    const saved = await act({ action: 'plan-save', ...fields(plan) }, names.length ? null : `${plan.name} is saved`, (r) => ({ action: 'plan-remove', id: r.id }));
    if (!saved) return;
    if (!names.length) { givePlan(saved.id); return; }
    if (await give(s, s.workers.filter((w) => names.includes(w.name)).map((w) => [w, saved.id]), plan.name, off)) { if (names.length === 1) soldierPlan(names[0]); else $('dialog').close(); }
  }

  function show() {
    const view = views[form.step]();
    openDialog({ icon: 'calendar', title: old ? `Edit ${old.name}` : 'Make your own plan', wide: true, ...view, body: [stepper(STEPS, form.step), el('div', { className: 'step-body', data: { key: `plan-${form.step}` } }, view.body)] });
  }
  show();
}

const remove = (p) => act({ action: 'plan-remove', id: p.id }, `${p.name} was removed`, (r) => ({ action: 'plan-restore', plan: { ...r.plan }, soldiers: r.soldiers }));

/** Every plan, and who follows it. */
export const plansPanel = (s) => panel('Plans', 'What soldiers do first, and when. Every soldier follows one plan.', el('ul', { className: 'plan-cards' }, every(s).map((p) => {
  const soldiers = s.workers.filter((w) => planOf(w, s) === p).map((w) => w.name);
  const all = soldiers.length === s.workers.length;
  return el('li', { data: { key: p.id ?? 'standard' } },
    el('div', { className: 'title' }, el('span', { className: `tile${soldiers.length ? ' solid' : ''}` }, icon(picture(p))), el('div', { className: 'who' }, el('strong', {}, p.name), el('span', { className: 'sub' }, summary(p, s))),
      p.id && el('span', { className: 'plan-tools' }, button(icon('edit'), () => makePlan([], p), { className: 'bare', 'aria-label': `Edit ${p.name}` }), button(icon('trash'), () => remove(p), { className: 'bare', 'aria-label': `Remove ${p.name}` }))),
    el('div', { className: 'plan-foot' }, soldiers.length ? el('span', { className: 'plan-soldiers', data: { tip: `Following ${p.name}\n${list(soldiers)}` } }, soldiers.slice(0, 3).map((n) => avatar(n)), chip('on', all ? soldiers.length > 1 ? `All ${soldiers.length} soldiers` : soldiers[0] : `${soldiers.length} of ${s.workers.length} soldiers`)) : chip('', 'Not in use'),
      // Everyone is on the standard plan until another plan is chosen, so there is nothing to choose here then.
      (p.id || !all) && button('Choose soldiers', () => givePlan(p.id), { 'aria-label': `Choose soldiers for ${p.name}` })));
}), el('li', { className: 'enlist-slot', data: { key: '+plan' } }, button([el('span', { className: 'tile' }, icon('plus')), el('strong', {}, 'New plan'), el('span', { className: 'sub' }, 'Your own what, where and when')], () => makePlan()))));
