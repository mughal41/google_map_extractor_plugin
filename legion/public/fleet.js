import { $, act, ago, api, avatar, bar, button, chip, disk, el, fill, icon, LEVELS, list, memory, morph, number, openDialog, pager, panel, percent, plural, segments, span, stat, state, stream, strip, swap, tip, toast, tone, workerState } from './dom.js';
import { picker, slider, tick } from './controls.js';
import { showSoldier } from './data.js';
import { copyButton, enlist, repair } from './link.js';
import { hoursText } from './schedule.js';
import { choosePlan, planText, soldierPlan } from './plan.js';

const PAGE = 12;
let latest;
let root;
const view = { layout: localStorage.getItem('legion-layout') ?? 'cards', filter: 'all', place: '', page: 0, picked: new Set() };

/** The full technical text stays in the tooltip. */
const plain = (message) => message.replace(/: (Unreadable response|Unexpected token).*$/s, ': Google\'s reply could not be read, so it will be tried again');
const usersOf = (e, s) => list(s.workers.filter((w) => w.egress === e.key).map((w) => w.name));
const placeOf = (w) => { const code = w.host?.network?.country; try { return code ? new Intl.DisplayNames(['en'], { type: 'region' }).of(code) : 'Unknown'; } catch { return code; } };
const ipOf = (w, s) => w.host?.network?.ip ?? s.egress.find((e) => e.key === w.egress)?.address ?? 'IP not known yet';
const comrades = (w, s) => s.workers.filter((x) => x.egress === w.egress && x !== w).map((x) => x.name);
const sameIp = (w, s) => (comrades(w, s).length ? `Same IP as ${list(comrades(w, s))}` : 'An IP of its own');
const VERDICTS = { good: ['good', 'Good'], new: ['', 'New'], spare: ['', 'Spare'], lacking: ['warning', 'Lacking'], burdened: ['critical', 'Overburdened'], resting: ['', 'Resting'] };
const verdict = (w) => chip(...VERDICTS[w.advice.verdict]);
const status3 = (w, s) => (!w.online ? 'offline' : w.paused || s.paused ? 'paused' : w.state === 'searching' || w.state === 'cooling_down' ? 'duty' : 'resting');
const FILTERS = { all: 'All', duty: 'On duty', resting: 'Resting', paused: 'Paused', offline: 'Offline' };
const TONES = { duty: 'on', resting: '', paused: 'warning', offline: 'critical' };
const isNew = (w) => Date.now() - Date.parse(w.createdAt) < 24 * 3600_000 && w.link;

const pause = (w) => act({ action: 'worker', name: w.name, paused: !w.paused }, `${w.name} ${w.paused ? 'is back on duty' : 'will pause after its search'}`, { action: 'worker', name: w.name, paused: w.paused });
const restart = (w) => act({ action: 'worker-restart', name: w.name }, `${w.name} restarts after its current search`);
const pauseButton = (w, extra = {}) => button([morph(w.paused ? 'play' : 'pause'), w.paused ? 'Resume' : 'Pause'], () => pause(w), { 'aria-label': `${w.paused ? 'Resume' : 'Pause'} ${w.name}`, ...extra });

const help = (w, s) => [w.name, workerState(w, s.paused)[1], `It ${w.advice.title}. ${w.advice.detail}`, `${ipOf(w, s)}. ${sameIp(w, s)}`, w.job && `${w.job.query} in ${w.job.town}`, w.online && w.host && `Memory ${memory(w.host)}%, swap ${swap(w.host)}%, disk ${disk(w.host)}%`,
  w.next && `${w.rank}. ${number(w.next.at - w.searches)} more searches to ${w.next.rank}`].filter(Boolean).join('\n');

/** The ring around a soldier fills up towards the next rank. */
const portrait = (w, s) => {
  const ring = el('span', { className: `portrait${status3(w, s) === 'duty' ? ' live' : ''}` }, avatar(w.name));
  ring.style.setProperty('--p', `${w.next ? Math.max(4, (w.searches / w.next.at) * 100) : 100}%`);
  return ring;
};

function card(w, s) {
  const kind = status3(w, s);
  return el('li', { className: 'card soldier', data: { key: w.name, tip: help(w, s) } },
    isNew(w) && el('span', { className: 'corner' }, 'New'),
    el('div', { className: 'soldier-top' }, chip(TONES[kind], FILTERS[kind]), button(icon('more'), () => details(w.name), { className: 'bare', 'aria-label': `More about ${w.name}` })),
    portrait(w, s), el('h2', {}, w.name), el('p', { className: 'sub' }, `${w.rank}, ${w.advice.title}`), el('p', { className: 'sub ip' }, el('strong', {}, ipOf(w, s)), el('br', {}), sameIp(w, s)),
    el('dl', {}, el('div', {}, el('dt', { className: 'sub' }, 'Location'), el('dd', {}, placeOf(w))), el('div', {}, el('dt', { className: 'sub' }, 'Today'), el('dd', {}, plural(w.searchesToday, 'search', 'searches'))), el('div', { className: 'whole' }, el('dt', { className: 'sub' }, 'Plan'), el('dd', {}, planText(w, s)))),
    el('div', { className: 'pair' }, button([icon('calendar'), 'Plan'], () => soldierPlan(w.name), { 'aria-label': `Plan for ${w.name}` }), pauseButton(w)),
    button([icon('trash'), 'Remove'], () => dismiss(w.name), { className: 'quiet dismiss', 'aria-label': `Remove ${w.name}` }));
}

function table(shown, s) {
  const all = shown.length > 0 && shown.every((w) => view.picked.has(w.name));
  const check = (label, checked, change) => tick(label, checked, (on) => { change(on); draw(); });
  return el('div', { className: 'scroll' }, el('table', { className: 'soldiers' },
    el('thead', {}, el('tr', {}, el('th', {}, check('Select all', all, (on) => shown.forEach((w) => (on ? view.picked.add(w.name) : view.picked.delete(w.name))))), ['Soldier', 'Doing', 'Public IP', 'Plan', 'Status', 'Health', 'Memory', 'Today', ''].map((h) => el('th', {}, h || el('span', { className: 'hidden' }, 'Actions'))))),
    el('tbody', {}, shown.map((w) => el('tr', { className: view.picked.has(w.name) ? 'picked' : '', data: { key: w.name, tip: help(w, s) } },
      el('td', {}, check(`Select ${w.name}`, view.picked.has(w.name), (on) => (on ? view.picked.add(w.name) : view.picked.delete(w.name)))),
      el('td', {}, el('div', { className: 'title' }, avatar(w.name), el('div', { className: 'who' }, el('strong', {}, w.name), el('span', { className: 'sub' }, w.rank)))),
      el('td', {}, w.job ? `${w.job.query} in ${w.job.town}` : workerState(w, s.paused)[1]), el('td', {}, el('div', { className: 'who' }, el('strong', {}, ipOf(w, s)), el('span', { className: 'sub' }, comrades(w, s).length ? sameIp(w, s) : placeOf(w)))), el('td', {}, button([icon('calendar'), planText(w, s)], () => soldierPlan(w.name), { className: 'plan-button', 'aria-label': `Plan for ${w.name}: ${planText(w, s)}` })), el('td', {}, chip(TONES[status3(w, s)], FILTERS[status3(w, s)])), el('td', {}, verdict(w)),
      el('td', {}, w.online && w.host ? el('div', { className: 'track' }, bar(`${w.name} memory`, memory(w.host), 100, tone(memory(w.host), LEVELS.memory)), el('span', {}, `${memory(w.host)}%`)) : 'Unknown'),
      el('td', {}, number(w.searchesToday)), el('td', {}, button(icon('more'), () => details(w.name), { className: 'bare', 'aria-label': `More about ${w.name}` })))))));
}

function bulk(s) {
  const chosen = s.workers.filter((w) => view.picked.has(w.name));
  if (view.layout !== 'rows' || !chosen.length) return null;
  const each = async (run) => { for (const w of chosen) await run(w); view.picked.clear(); draw(); };
  return el('div', { className: 'bulk', data: { key: 'bulk' } }, el('strong', {}, `${chosen.length} selected`), el('div', {},
    button([icon('calendar'), 'Give a plan'], () => choosePlan(chosen.map((w) => w.name)), { className: 'primary' }),
    button([morph('play'), 'Resume'], () => each((w) => w.paused && act({ action: 'worker', name: w.name, paused: false }, `${w.name} is back on duty`, { action: 'worker', name: w.name, paused: true }))),
    button([morph('pause'), 'Pause'], () => each((w) => !w.paused && act({ action: 'worker', name: w.name, paused: true }, `${w.name} will pause after its search`, { action: 'worker', name: w.name, paused: false }))),
    button([icon('refresh'), 'Restart'], () => each((w) => w.online && restart(w))),
    button('Clear', () => { view.picked.clear(); draw(); }, { className: 'quiet' })));
}

const meter = (label, value, levels, exists = true) => el('div', { className: 'meter' }, el('span', {}, label), el('strong', {}, exists ? `${value}%` : 'None'), bar(label, exists ? value : 0, 100, tone(value, levels)));
const meters = (h) => el('div', { className: 'meters' }, meter('Memory', memory(h), LEVELS.memory), meter('Swap', swap(h), LEVELS.swap, h.swapTotalMb > 0), meter('Disk', disk(h), LEVELS.disk));
const facts = (rows) => el('dl', { className: 'facts' }, rows.filter(Boolean).map(([name, value]) => el('div', {}, el('dt', { className: 'sub' }, name), el('dd', {}, value))));

/** What removing takes off the VPS, what it leaves, and what to do when the VPS does not answer. */
function dismiss(name) {
  let state = 'ask';
  let problem = '';
  let byHand = '';
  const w = latest.workers.find((x) => x.name === name);
  if (!w) return;
  const line = (picture, title, text) => el('li', { data: { key: title } }, el('span', { className: 'tile' }, icon(picture)), el('div', { className: 'who wrap' }, el('strong', {}, title), el('span', { className: 'sub' }, text)));
  const parts = w.link?.container ? 'The container legion-worker, with everything in it' : 'Its service, its program and browser, its settings and its user, all called legion';
  const run = async (anyway) => {
    state = 'busy'; show();
    const answer = await act({ action: 'worker-remove', name, anyway });
    if (answer && answer.removed) {
      $('dialog').close();
      return toast(answer.cleaned ? `${name} left the fleet, and its VPS is clean` : `${name} left the fleet`);
    }
    byHand = answer?.byHand ?? '';
    problem = answer ? answer.problem : 'The General could not do it. Try again.';
    state = 'failed'; show();
  };
  const show = () => openDialog({
    icon: 'trash', title: `Remove ${name}`, sub: w.link ? 'Takes it out of the fleet and cleans its VPS' : 'Takes it out of the fleet',
    body: state === 'failed' ? [strip(el('strong', {}, `${name} was not removed. `), problem), el('p', {}, 'The VPS has to be on, so that Legion can clean it. Turn it on and try again.'),
      el('p', { className: 'sub' }, 'If you no longer have this VPS, remove the soldier anyway. If you still have it, first run this there, as the user the General logged in with. It deletes only Legion:'), byHand && el('pre', {}, byHand), byHand && copyButton(byHand),
      button('Remove anyway', () => run(true))]
      : [el('ul', { className: 'rows' },
        w.link ? line('trash', 'Deleted from the VPS', `${parts}. The General also gives up its access`) : line('info', 'Left on its machine', 'The General did not set it up, so stop its service there yourself'),
        w.link && line('shield', 'Not touched', w.link.container ? 'Your other containers, projects and files, and LXC itself' : 'Your other projects, files and containers'),
        line('data', 'Kept', `The ${plural(w.added, 'place')} it found. Its unfinished search goes to another soldier`)),
      strip('This cannot be undone, but you can enlist the VPS again at any time.')],
    cancel: 'Keep it',
    action: button(state === 'busy' ? (w.link ? 'Cleaning the VPS…' : 'Removing…') : state === 'failed' ? 'Try again' : w.link ? 'Remove and clean up' : `Remove ${name}`, () => run(false), { className: `danger${state === 'busy' ? ' working' : ''}`, disabled: state === 'busy' }),
  });
  show();
}

function details(name) {
  const s = latest;
  const w = s.workers.find((x) => x.name === name);
  if (!w) return;
  const egress = s.egress.find((e) => e.key === w.egress);
  openDialog({
    icon: 'fleet', title: w.name, sub: `${w.rank}, ${workerState(w, s.paused)[1].toLowerCase()}`,
    body: [strip(el('strong', {}, `${w.name} ${w.advice.title}. `), `${w.advice.detail} ${w.advice.todo}`), w.online && w.host ? meters(w.host) : strip(`Last seen ${ago(w.lastSeen, s.now)}`),
        facts([['Found', plural(w.added, 'new place')], ['Searches', number(w.searches)], ['Public IP', `${ipOf(w, s)}, ${placeOf(w)}`], ['Shares that IP with', list(comrades(w, s)) || 'Nobody'],
          ['Daily limit', egress ? `${number(egress.used)} of ${number(egress.limit)} used` : 'None'], ['Plan', planText(w, s)], ['Hours', hoursText(w.schedule ?? s.schedule)], ['Memory cleaned', ago(w.host?.lastCleanupAt, s.now)],
          w.link && ['Lives', w.link.container ? 'In its own container' : 'Straight on the VPS'],
          ['Link', w.link ? `${w.link.user}@${w.link.address}, ${w.tunnel?.up ? 'tunnel open' : w.tunnel?.error ?? 'connecting'}` : 'Set up by hand']]),
        button([icon('data'), 'See everything it collected'], () => { $('dialog').close(); showSoldier(w.name); }),
        el('div', { className: 'pair' }, button([icon('refresh'), 'Restart'], () => restart(w), { disabled: !w.online || w.restarting }), button([icon('tool'), 'Repair or update'], () => repair(w), { disabled: !w.link }))],
    cancel: 'Remove from fleet', onCancel: () => dismiss(name),
    action: button([icon('calendar'), 'See its plan'], () => soldierPlan(w.name), { className: 'primary' }),
  });
}

const remaining = (s) => (s.current ? s.current.searches - s.current.done : 0);

function changeLimit(e) {
  const s = latest;
  const value = el('output', { className: 'big' });
  const effect = el('span', { id: 'limit-advice' });
  const input = slider('limit', 'Searches a day', { min: 10, max: e.max, step: 10, value: e.limit }, () => show());
  const presets = [[200, 'Careful', 'shield'], [300, 'Faster', 'bolt'], [e.max, 'Maximum', 'up']].map(([n, name, picture]) => ({ n, node: button([icon(picture), el('span', {}, name), el('span', { className: 'sub' }, number(n))], () => { input.value = n; show(); }, { className: 'choice' }) }));
  const show = () => {
    const n = Number(input.value);
    value.textContent = `${number(n)} searches a day`;
    for (const p of presets) p.node.setAttribute('aria-pressed', p.n === n);
    const days = remaining(s) / Math.max(1, s.capacity - e.limit + n);
    effect.textContent = `${n <= 250 ? 'A sensible place to start.' : n <= 375 ? 'Higher chance of a CAPTCHA.' : 'Risky. Only for an IP that has been fine for weeks.'}${s.current ? ` ${s.current.name} would finish in ${span(days)}.` : ''}`;
  };
  show();
  const dialog = openDialog({
    icon: 'sliders', title: 'Daily limit', sub: `${e.address ?? e.key}, used by ${usersOf(e, s)}`,
    body: [el('div', { className: 'choices three' }, presets.map((p) => p.node)), el('div', { className: 'field' }, value, input), strip(effect),
      el('p', { className: 'sub' }, 'Google does not publish a safe number, so these are cautious guesses. Legion adds 10% after each week without a block and halves the limit after one.')],
    action: button('Save limit', async () => { if (await act({ action: 'limit', egress: e.key, limit: Number(input.value) }, 'Limit saved', { action: 'limit', egress: e.key, limit: e.limit })) dialog.close(); }, { className: 'primary' }),
  });
}

/** Answers "how long would it take with more VPSs?" for the countries at the front of the plan. */
export async function planAhead(s = latest) {
  const count = el('output', { className: 'big' });
  const input = slider('plan-ips', 'VPSs with their own IP', { min: 1, max: 50, value: Math.max(1, s.egress.length) }, () => show());
  const rows = el('ul', { className: 'rows plan' }, el('li', { className: 'sub' }, 'Loading the plan…'));
  openDialog({
    icon: 'bolt', title: 'Plan ahead', sub: 'See how much faster more VPSs would be', cancel: 'Close',
    body: [el('div', { className: 'field' }, count, input), rows, strip('Counts 200 searches a day for each IP. VPSs that share one IP also share its limit.')],
    action: button([icon('plus'), 'Enlist a VPS'], () => enlist(), { className: 'primary' }),
  });
  let countries = [];
  const show = () => {
    const n = Number(input.value);
    count.textContent = `${plural(n, 'VPS', 'VPSs')}, each with its own IP`;
    let total = 0;
    if (countries.length) rows.replaceChildren(...countries.map((c) => { total += c.searches - c.done - c.failed; return el('li', {}, el('strong', { className: 'who' }, c.name), el('span', { className: 'sub' }, 'finished after'), chip('on', span(total / (n * 200)))); }));
  };
  show();
  countries = (await api('/api/countries')).filter((c) => !c.skipped && c.done + c.failed < c.searches).slice(0, 5);
  show();
}

export function setUpPhone(s = latest) {
  if (s.phoneAlerts) {
    const dialog = openDialog({ icon: 'phone', title: 'Phone alerts are on', sub: 'You get a message when a problem starts or gets worse.', cancel: 'Close', body: button('Turn off', async () => { if (await act({ action: 'notify', url: null }, 'Phone alerts are off')) dialog.close(); }),
      action: button('Send a test', () => act({ action: 'notify-test' }, 'Test sent'), { className: 'primary' }) });
    return;
  }
  const topic = `legion-${[...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  const url = `https://ntfy.sh/${topic}`;
  const dialog = openDialog({ icon: 'phone', title: 'Get alerts on your phone', sub: 'Takes about a minute, with a free app.', body: [
    el('ol', { className: 'steps' },
      el('li', {}, 'Install the free app "ntfy" from your app store.'),
      el('li', {}, 'In the app, tap + and subscribe to this topic:', el('pre', {}, topic), copyButton(topic)),
      el('li', {}, 'Turn alerts on below. A test message follows at once.')),
    el('p', { className: 'sub' }, 'Messages pass through ntfy.sh, a public service, and contain VPS names and what went wrong. Anyone who knows the topic can read them, so keep it to yourself.')],
  action: button('Turn on and send a test', async () => {
    if (await act({ action: 'notify', url }) && await act({ action: 'notify-test' }, 'Test sent. Check your phone.')) dialog.close();
  }, { className: 'primary' }) });
}

const ORDER = ['burdened', 'lacking', 'resting', 'spare', 'new', 'good'];
/** How each soldier is doing, the ones that need something first. */
function report(s) {
  const run = (w) => (w.advice.action ? act(w.advice.action, `${w.advice.button}: ${w.name}`, w.advice.action.action === 'worker' ? { ...w.advice.action, paused: !w.advice.action.paused } : undefined) : w.advice.button === 'Repair' ? repair(w) : soldierPlan(w.name));
  const sorted = [...s.workers].sort((a, b) => ORDER.indexOf(a.advice.verdict) - ORDER.indexOf(b.advice.verdict));
  const bad = sorted.filter((w) => ['burdened', 'lacking'].includes(w.advice.verdict)).length;
  return panel('Fleet advice', bad ? `${plural(bad, 'soldier needs', 'soldiers need')} something` : 'Nobody needs anything now', el('ul', { className: 'advice' }, sorted.slice(0, 8).map((w) => el('li', { data: { key: w.name } }, avatar(w.name),
    el('div', { className: 'who wrap' }, el('strong', {}, `${w.name} ${w.advice.title}`), el('span', { className: 'sub' }, `${w.advice.detail} ${w.advice.todo}`)),
    w.advice.button ? button(w.advice.button, () => run(w), { 'aria-label': `${w.advice.button} ${w.name}` }) : verdict(w)))));
}

export const head = (s) => ({
  title: 'Soldiers', sub: `${s.workers.filter((w) => w.online).length} of ${plural(s.workers.length, 'soldier')} online. Each one is a VPS that takes orders from the General.`,
  action: { icon: 'plus', label: 'Enlist a VPS', run: enlist },
});

function limits(s) {
  return panel('Daily limits', 'One for each public IP', el('ul', { className: 'limits' }, s.egress.map((e) => el('li', { ...tip(e.address ?? e.key, `Used by ${usersOf(e, s)}`, e.blockedUntil ? `Resting after a CAPTCHA until ${new Date(e.blockedUntil).toLocaleString()}`
    : e.blockedLately ? 'Blocked within the last week, so it stays low for now' : e.limit < e.max ? `Goes up 10% on ${new Date(e.raisesAt).toLocaleDateString()} if there is no block` : 'At its maximum') },
    el('div', { className: 'track-head' }, el('div', { className: 'who' }, el('strong', {}, usersOf(e, s)), el('span', { className: 'sub' }, e.address ?? 'IP not known yet')), button(`${number(e.used)} of ${number(e.limit)}`, () => changeLimit(e), { className: 'link', 'aria-label': `Change the limit of ${e.key}` })),
    bar(`${e.key} searches today`, e.used, e.limit)))));
}

function draw() {
  const s = latest;
  const m = s.master;
  const places = [...new Set(s.workers.map(placeOf))].sort();
  const here = s.workers.filter((w) => !view.place || placeOf(w) === view.place);
  const matching = here.filter((w) => view.filter === 'all' || status3(w, s) === view.filter);
  view.page = Math.min(view.page, Math.max(0, Math.ceil(matching.length / PAGE) - 1));
  const shown = matching.slice(view.page * PAGE, (view.page + 1) * PAGE);
  const used = s.egress.reduce((n, e) => n + e.used, 0);
  fill(root,
    el('div', { className: 'toolbar card' }, segments('Show', Object.entries(FILTERS).map(([id, name]) => [id, name, id === 'all' ? here.length : here.filter((w) => status3(w, s) === id).length]), view.filter, (id) => { view.filter = id; view.page = 0; draw(); }),
      el('div', {}, picker('fleet-place', 'Location', [['', 'All locations'], ...places.map((p) => [p, p])], view.place, (p) => { view.place = p; view.page = 0; draw(); }),
        segments('Layout', [['cards', icon('grid')], ['rows', icon('rows')]], view.layout, (id) => { view.layout = id; localStorage.setItem('legion-layout', id); draw(); }))),
    bulk(s),
    view.layout === 'cards'
      ? el('ul', { className: 'soldier-grid', data: { key: 'cards' } }, shown.map((w) => card(w, s)), view.page === 0 && view.filter === 'all' && el('li', { className: 'enlist-slot', data: { key: '+enlist' } }, button([el('span', { className: 'tile' }, morph('plus')), el('strong', {}, 'Enlist a VPS'), el('span', { className: 'sub' }, `Next call sign: ${s.nextCallSign}`)], enlist)))
      : el('section', { className: 'card table-card', data: { key: 'rows' } }, table(shown, s)),
    matching.length > PAGE && pager(view.page, matching.length, PAGE, (n) => { view.page = n; draw(); }, 'soldier'),
    !matching.length && view.filter !== 'all' && el('p', { className: 'sub center' }, 'No soldier is in this state.'),
    s.workers.length > 0 && report(s),
    el('div', { className: 'three' }, limits(s),
      panel('The General', 'Gives the orders and keeps the data', el('div', { className: 'stack' }, m ? meters(m) : el('p', { className: 'sub' }, 'Health is not known yet.'), facts([['Searches today', `${number(used)} of ${number(s.capacity)}`], ['Soldiers', number(s.workers.length)]]), button([icon('bolt'), 'Plan ahead'], () => planAhead()))),
      panel('Field log', 'What happened last', stream([...s.events].reverse().map((e) => `${plain(e.message)} (${ago(e.at, s.now)})`), 'Field log'))));
}

export function render(container, s) { root = container; latest = s; draw(); }
