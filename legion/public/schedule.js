import { $, act, api, avatar, button, el, fill, flag, icon, number, openDialog, panel, plural, segments, span, stat, strip, title } from './dom.js';
import { picker } from './controls.js';
import { planAhead } from './fleet.js';
import { loadCountries } from './places.js';
import { makePlan, planText, plansPanel, soldierPlan } from './plan.js';

const DAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];
const SPANS = [[14, '2 weeks'], [91, '3 months'], [365, '1 year'], [1825, '5 years']];
const SECONDS_PER_SEARCH = 75;
let root;
let status;
let countries = [];
let coming = [];
let range = null;

export const hour = (h) => new Date(2000, 0, 1, h % 24).toLocaleTimeString([], { hour: 'numeric' });
export const hoursText = (s) => {
  if (!s) return 'Day and night';
  const days = s.days.length === 7 ? 'every day' : DAYS.filter(([d]) => s.days.includes(d)).map(([, name]) => name).join(', ');
  return `${s.to - s.from === 24 ? 'All day' : `${hour(s.from)} to ${hour(s.to)}`}, ${days}`;
};
const length = (s) => (s ? (s.to > s.from ? s.to - s.from : 24 - s.from + s.to) : 24);

/** Day and night or set hours, with days and times. Changes `form` and calls `show`. */
export function hoursFields(form, show, usual, usualText, usualIcon = 'bolt') {
  const pick = (label, from, value, change) => el('div', { className: 'field' }, el('span', { className: 'label' }, label), picker(`duty-${label}`, label, Array.from({ length: 24 }, (_, i) => [i + from, (i + from) % 24 ? hour(i + from) : 'Midnight']), value, (n) => { change(n); show(); }));
  return [
    el('div', { className: 'choices two-up', data: { key: 'mode' } },
      button([icon(usualIcon), el('span', {}, usual), el('span', { className: 'sub' }, usualText)], () => { form.mode = 'default'; show(); }, { className: 'choice', 'aria-pressed': form.mode === 'default' }),
      button([icon('clock'), el('span', {}, 'Set hours'), el('span', { className: 'sub' }, 'Choose days and times')], () => { form.mode = 'custom'; show(); }, { className: 'choice', 'aria-pressed': form.mode === 'custom' })),
    form.mode === 'custom' && el('div', { className: 'hours', data: { key: 'hours' } },
      el('div', { className: 'choices week', role: 'group', 'aria-label': 'Days' }, DAYS.map(([d, name]) => button(name, () => { form.days = form.days.includes(d) ? form.days.filter((x) => x !== d) : [...form.days, d]; show(); }, { className: 'choice low', 'aria-pressed': form.days.includes(d) }))),
      el('div', { className: 'pair' }, pick('From', 0, form.from, (n) => { form.from = n; }), pick('Until', 1, form.to, (n) => { form.to = n; })))];
}
export const hoursForm = (own) => ({ mode: own ? 'custom' : 'default', days: [...(own?.days ?? [0, 1, 2, 3, 4, 5, 6])], from: own?.from ?? 22, to: own?.to ?? 6 });
export const chosenHours = (form) => (form.mode === 'custom' ? { days: form.days, from: form.from, to: form.to } : null);
/** What these hours allow, in words. */
export function hoursEffect(hours, limit, zone) {
  if (!hours) return `Works until the daily limit of ${number(limit)} is reached.`;
  if (!hours.days.length) return 'Choose at least one day.';
  const most = Math.min(limit, Math.floor((length(hours) * 3600) / SECONDS_PER_SEARCH));
  return `Up to ${number(most)} searches ${hours.days.length === 7 ? 'every day' : `on ${plural(hours.days.length, 'day')} a week`}, ${zone.replaceAll('_', ' ')} time.${hours.to <= hours.from ? ' Ends the next morning.' : ''}`;
}

/** Hours for every soldier without hours of its own. */
export async function fleetHours() {
  const s = await api('/api/status');
  const form = hoursForm(s.schedule);
  const show = () => {
    const hours = chosenHours(form);
    openDialog({
      icon: 'clock', title: 'Working hours', sub: 'When the fleet may search. It rests outside these hours, and goes on by itself.',
      body: [...hoursFields(form, show, 'Day and night', 'Stops only at the daily limit'), strip(hoursEffect(hours, 200, s.timeZone))],
      action: button('Save', async () => { if (await act({ action: 'fleet-schedule', schedule: hours }, 'Working hours saved', { action: 'fleet-schedule', schedule: s.schedule })) $('dialog').close(); }, { className: 'primary', disabled: Boolean(hours) && !hours.days.length }),
    });
  };
  show();
}

export const head = (s) => ({ title: 'Schedule', sub: `Who works when, and what comes next. Times are ${s.timeZone.replaceAll('_', ' ')}.`, action: { icon: 'calendar', label: 'New plan', help: 'New plan\nChoose what is collected first, where and when, and give it to soldiers', run: () => makePlan() } });

const date = (days) => new Date(Date.now() + days * 86_400_000).toLocaleDateString([], range > 300 ? { month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' });

function campaign() {
  const rows = countries.filter((c) => !c.skipped && c.done + c.failed < c.searches).slice(0, 8);
  if (!rows.length || rows[0].days === null) return el('p', { className: 'sub pad' }, rows.length ? 'No soldier can work now, so there are no dates yet. Start or resume one.' : 'Everything chosen has been collected.');
  range ??= SPANS.find(([days]) => days >= rows[Math.min(1, rows.length - 1)].startsIn + rows[Math.min(1, rows.length - 1)].days)?.[0] ?? 1825;
  return el('div', { className: 'gantt' }, el('div', { className: 'gantt-head sub' }, el('span', {}), el('div', {}, [0, .2, .4, .6, .8].map((f) => el('span', {}, f ? date(range * f) : 'Today')))),
    rows.map((c, i) => {
      const from = Math.min(100, (c.startsIn / range) * 100);
      const to = Math.min(100, ((c.startsIn + c.days) / range) * 100);
      const block = el('i', { className: `block${i ? '' : ' first'}${to >= 100 ? ' cut' : ''}` }, to - from > 16 ? span(c.days) : '');
      block.style.left = `${from}%`;
      block.style.width = `${Math.max(1.2, to - from)}%`;
      return el('div', { className: 'gantt-row', data: { key: c.name, tip: [c.name, i ? `Starts around ${date(c.startsIn)}` : 'Running now', `Finished around ${date(c.startsIn + c.days)}`, `${number(c.searches - c.done - c.failed)} searches left`].join('\n') } },
        el('div', { className: 'title' }, flag(c.name), el('strong', {}, c.name)), el('div', { className: 'lane' }, from < 100 ? block : el('span', { className: 'later sub' }, `Starts ${date(c.startsIn)}`)));
    }));
}

/** The order in plain sight, for soldiers without a plan of their own. */
function upcoming() {
  const on = status.categories.filter((c) => c.enabled).length;
  return panel('Next searches', `On the standard plan, the fleet finishes ${on === 1 ? 'the switched-on category' : `all ${on} switched-on categories`} in one town, then goes to the next town.`,
    el('ol', { className: 'upcoming' }, coming.map((n, i) => el('li', { data: { key: `${n.town}${n.category}` } }, el('span', { className: `tile${i ? '' : ' solid'}` }, i + 1),
      el('div', { className: 'who' }, el('strong', {}, title(n.category)), el('span', { className: 'sub' }, `${n.town.split(',')[0]}, ${plural(n.left, 'search', 'searches')} left`))))));
}

function duty(w) {
  const s = w.schedule ?? status.schedule;
  const today = !s || s.days.includes(status.day);
  const yesterday = s && s.to <= s.from && s.days.includes((status.day + 6) % 7);
  const pieces = !s ? [[0, 24]] : s.to > s.from ? (today ? [[s.from, s.to]] : []) : [yesterday && [0, s.to], today && [s.from, 24]].filter(Boolean);
  const line = el('i', { className: 'now-line' });
  line.style.left = `${(status.hour / 24) * 100}%`;
  return el('div', { className: 'gantt-row', data: { key: w.name, tip: [w.name, hoursText(s), w.schedule ? 'Has its own hours' : 'Follows the fleet', planText(w, status)].join('\n') } },
    el('div', { className: 'title' }, avatar(w.name), el('div', { className: 'who' }, el('strong', {}, w.name), el('span', { className: 'sub' }, planText(w, status)))),
    el('div', { className: 'lane' }, pieces.map(([a, b]) => { const block = el('i', { className: `block${w.open && !w.paused ? ' first' : ''}` }, b - a > 5 ? (b - a === 24 ? 'Day and night' : `${hour(a)} to ${hour(b)}`) : ''); block.style.left = `${(a / 24) * 100}%`; block.style.width = `${((b - a) / 24) * 100}%`; return block; }), !pieces.length && el('span', { className: 'later sub' }, 'Off duty today'), line),
    button('Plan', () => soldierPlan(w.name), { 'aria-label': `Plan for ${w.name}` }));
}

function draw() {
  const s = status;
  const onDuty = s.workers.filter((w) => w.online && w.open && !w.paused).length;
  const current = countries.find((c) => !c.skipped && c.done + c.failed < c.searches);
  fill(root,
    el('div', { className: 'stats' },
      stat('clock', 'On duty now', `${onDuty} of ${s.workers.length}`, hoursText(s.schedule), { main: true, help: 'Soldiers that are online, not paused, and within their hours' }),
      stat('bolt', 'Speed', number(s.capacity), 'searches a day on average', { help: 'Counts duty hours, days off and the limit of each IP' }),
      stat('target', 'Now', current?.name ?? 'Finished', current?.days != null ? `done in ${span(current.days)}` : 'no date yet'),
      stat('globe', 'Then', s.next.find((n) => n.name !== current?.name)?.name ?? 'Nothing', 'Prioritize another to change this')),
    plansPanel(s),
    coming.length > 0 && upcoming(),
    panel('Country timeline', 'When each country starts and finishes, at today\'s limits and hours', el('div', {}, campaign()),
      el('div', { className: 'head-tools' }, button([icon('bolt'), 'Plan ahead'], () => planAhead(status), { id: 'plan-ahead', data: { tip: 'Plan ahead\nSee how much sooner countries finish with more VPSs' } }), segments('Time range', SPANS, range, (n) => { range = n; draw(); }))),
    panel('Soldiers today', 'Who works when. The line marks the time now.', el('div', { className: 'gantt duty' }, el('div', { className: 'gantt-head sub' }, el('span', {}), el('div', {}, [0, 4, 8, 12, 16, 20].map((h) => el('span', {}, hour(h)))), el('span', {})), s.workers.map(duty)),
      button([icon('clock'), `Working hours: ${hoursText(s.schedule).toLowerCase()}`], fleetHours, { id: 'fleet-hours' })));
}

export function render(container, s) {
  root = container;
  status = s;
  Promise.all([loadCountries(), api('/api/coverage')]).then(([all, next]) => { countries = all; coming = next.coming; draw(); });
}
