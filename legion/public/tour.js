import { $, button, el, fill, icon, openDialog, plural } from './dom.js';

const DONE = 'legion-tour';
const SEEN = 'legion-seen';
/** After this long away, Legion offers to show itself again. */
const FORGOTTEN_DAYS = 14;

const inPage = (page, selector) => () => $(page).querySelector(selector);
const card = (page, name) => () => [...$(page).querySelectorAll('section.card')].find((c) => c.querySelector('h2')?.textContent === name);
const action = () => $('page-action').firstElementChild;

/** What to point at on each page, and what to say about it. A step whose part is not on the page is left out. */
const TOUR = {
  overview: { name: 'Overview', steps: [
    [() => $('fleet-card'), 'Start and stop', 'The whole fleet stops or starts here, from any page. Searches that are running finish first, so nothing is lost.'],
    [inPage('overview', '.stats'), 'Today in four numbers', 'What is being collected and how far it is. Hold the mouse over anything in Legion to learn more about it.'],
    [inPage('overview', '.deck'), 'Suggestions', 'Legion tells you what would help, and one button does it.'],
    [card('overview', 'Searches today'), 'The daily limit', 'Each public IP may do a set number of searches a day, so that Google does not block it. It refills at midnight and the fleet goes on by itself.'],
    [card('overview', 'Countries'), 'What comes next', 'Countries are collected one after another. You never have to start the next one.'] ] },
  places: { name: 'Places', steps: [
    [inPage('places', '#place-search'), 'Find a country or town', 'Type any name. Every country and town in the world is already here, so there is nothing to add.'],
    [inPage('places', '.country'), 'A country', 'Choose its name to see its towns. The bar shows how much is searched.'],
    [inPage('places', '.country .go'), 'Prioritize', 'Moves this country to the front. Works for a single town too, and can be undone.'],
    [() => $('places').querySelector('.town-map')?.closest('.card'), 'Where the fleet goes on', 'A map of the town being searched. Dots are places found, shaded areas are searched. After a stop or a new day, the fleet goes on with the area marked Next.'],
    [action, 'Town size', 'Leaves out small towns, to finish countries sooner.'] ] },
  categories: { name: 'Categories', steps: [
    [inPage('categories', '.ideas'), 'Ideas from your own data', 'What to collect next, worked out from the places found so far.'],
    [inPage('categories', '.clusters'), 'Clusters', 'A cluster groups categories, such as everything about health. Its switch turns all of them on or off for the whole fleet. Give to… lets chosen soldiers do it first.'],
    [inPage('categories', '.board'), 'What is searched, and when', 'In each town, all switched-on categories are searched from left to right, top to bottom. Then the next town starts. Drag a card to change that order. The server button on a card gives it to chosen soldiers.'],
    [action, 'Add a category', 'Type anything you would type into Google Maps, such as car washes.'] ] },
  schedule: { name: 'Schedule', steps: [
    [card('schedule', 'Plans'), 'Plans', 'A plan says what is collected first, where and when. Some are ready-made. Choose soldiers sets who follows it, and New plan makes your own.'],
    [card('schedule', 'Next searches'), 'What is searched next', 'The fleet finishes every switched-on category in one town, then goes to the next town.'],
    [card('schedule', 'Country timeline'), 'What comes when', 'When each country should start and finish. It is worked out again whenever a soldier, limit or category changes.'],
    [card('schedule', 'Soldiers today'), 'Who works when', 'Plan shows what one soldier does and lets you change it. Working hours sets the hours of the fleet, for example only at night.'] ] },
  data: { name: 'Data', steps: [
    [inPage('data', '.toolbar'), 'Choose what to see', 'One day or all of them, one soldier, one category or cluster, or only places with a feature. The whole page follows.'],
    [card('data', 'By soldier'), 'Who found what', 'Choose a soldier to see only its places. CSV saves just its part.'],
    [inPage('data', '.place-table'), 'The places', 'Choose a name for photos, opening hours and everything else Google tells.'],
    [action, 'Export CSV', 'Saves what you chose as a file for Excel or Google Sheets.'] ] },
  fleet: { name: 'Soldiers', steps: [
    [action, 'Enlist a VPS', 'Adds a server in four steps. You run one command on it, and Legion checks and installs the rest.'],
    [inPage('fleet', '.toolbar'), 'Cards or rows', 'Show who is on duty, paused or offline, and switch between cards and a table.'],
    [card('fleet', 'Fleet advice'), 'Advice', 'Which VPS is doing well, has too much to do, or lacks memory or an IP of its own, and what to do about it.'],
    [card('fleet', 'Daily limits'), 'Limits', 'Searches a day for each public IP. Soldiers behind the same IP share one limit.'] ] },
  alerts: { name: 'Alerts', steps: [
    [card('alerts', 'Open now'), 'Problems', 'Anything wrong shows here and closes by itself once it is solved.'],
    [card('alerts', 'What Legion watches'), 'What is watched', 'CAPTCHAs, memory, disk and silent servers, and what Legion does about each without you.'],
    [action, 'Alerts on your phone', 'Sends problems to your phone, so you need not keep this page open.'] ] },
};

/** Everyday tasks: where to go, what to point at, and whether its button can be pressed for you. */
const TASKS = [
  ['places', 'up', 'Collect a country first', 'places', inPage('places', '.country .go'), 'Find the country, then choose Prioritize next to it.', false],
  ['plan', 'calendar', 'See or change what a VPS does', 'fleet', () => [...$('fleet').querySelectorAll('button')].find((b) => b.getAttribute('aria-label')?.startsWith('Plan for')), 'Shows its plan and next searches. Change plan offers ready-made ones, or make your own.', true],
  ['schedule', 'clock', 'Change when the fleet works', 'schedule', () => $('fleet-hours'), 'Choose day and night, or set days and hours.', true],
  ['categories', 'plus', 'Collect a new kind of place', 'categories', action, 'Type it as you would on Google Maps.', true],
  ['data', 'download', 'Save places as CSV', 'data', action, 'Choose a day, a soldier or a category, then download.', true],
  ['fleet', 'fleet', 'Add another VPS', 'fleet', action, 'Legion shows the one command to run on it.', true],
  ['limits', 'shield', 'Change a daily limit', 'fleet', card('fleet', 'Daily limits'), 'Choose the limit next to an IP. 200 is a careful start.', false],
  ['backup', 'data', 'Back up everything', null, () => $('settings'), 'Settings also holds the password.', true],
  ['alerts', 'phone', 'Get alerts on my phone', 'alerts', action, 'Needs the free ntfy app.', true],
  ['pause', 'pause', 'Stop everything', null, () => $('fleet-card'), 'This button stops the whole fleet, and starts it again.', false],
];

const layer = el('dialog', { id: 'tour', 'aria-labelledby': 'tour-title' });
const hole = el('div', { className: 'spot' });
const box = el('div', { className: 'tour-card' });
layer.append(hole, box);
document.body.append(layer);

let steps = [];
let at = 0;
let target = null;
let timer;
/** Counts moves, so that a slow page change cannot overtake a newer one. */
let turn = 0;

const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });
async function wait(find) {
  for (let i = 0; i < 20; i += 1) {
    const node = find();
    if (node?.getClientRects().length) return node;
    await pause(100);
  }
  return null;
}

/** Puts the light on the target and the words where there is room for them. */
function place() {
  if (!layer.open || !target) return;
  if (!target.isConnected) target = steps[at].find() ?? target;
  const r = target.getBoundingClientRect();
  const gap = 8;
  const top = Math.max(6, r.top - gap);
  const bottom = Math.min(innerHeight - 6, r.bottom + gap);
  const left = Math.max(6, r.left - gap);
  const right = Math.min(innerWidth - 6, r.right + gap);
  Object.assign(hole.style, { top: `${top}px`, left: `${left}px`, width: `${Math.max(0, right - left)}px`, height: `${Math.max(0, bottom - top)}px` });
  const { offsetWidth: w, offsetHeight: h } = box;
  const keep = (n, most) => Math.max(12, Math.min(n, most - 12));
  let x = keep(left, innerWidth - w);
  let y;
  if (bottom + 14 + h < innerHeight) y = bottom + 14;
  else if (top - 14 - h > 0) y = top - 14 - h;
  else {
    y = keep(top, innerHeight - h);
    if (right + 14 + w < innerWidth) x = right + 14;
    else if (left - 14 - w > 0) x = left - 14 - w;
    else { x = keep(right - w - 14, innerWidth - w); y = innerHeight - h - 12; }
  }
  box.style.translate = `${Math.round(x)}px ${Math.round(y)}px`;
}

async function go(n, direction = 1) {
  const mine = ++turn;
  const step = steps[n];
  if (!step) { stop(); return; }
  if (step.page && location.hash.slice(1) !== step.page) location.hash = step.page;
  const node = await wait(step.find);
  if (mine !== turn || !layer.open) return;
  if (!node) { if (steps[n + direction]) go(n + direction, direction); else stop(); return; }
  at = n;
  target = node;
  const tall = node.getBoundingClientRect().height > innerHeight * .55;
  node.scrollIntoView({ block: tall || innerWidth < 700 ? 'start' : 'center', behavior: 'instant' });
  if (tall || innerWidth < 700) scrollBy({ top: -20, behavior: 'instant' });
  const last = n === steps.length - 1;
  fill(box, el('div', { className: 'tour-head' }, el('span', { className: 'sub' }, step.chapter ?? 'How to'), button(icon('close'), stop, { className: 'round', 'aria-label': 'End the tour' })),
    el('h2', { id: 'tour-title' }, step.title), el('p', { 'aria-live': 'polite' }, step.text),
    steps.length > 1 && el('div', { className: 'tour-bar', role: 'progressbar', 'aria-label': 'Tour', 'aria-valuemin': 1, 'aria-valuemax': steps.length, 'aria-valuenow': n + 1 }, el('i', {})),
    el('div', { className: 'tour-foot' }, el('span', { className: 'sub' }, steps.length > 1 ? `${n + 1} of ${steps.length}` : ''),
      n > 0 && button('Back', () => go(at - 1, -1), { data: { key: 'back' } }),
      step.press ? button('Open it', () => { const press = target; stop(); press.click(); }, { className: 'primary', data: { key: 'next' } }) : button(last ? 'Done' : 'Next', () => go(at + 1), { className: 'primary', data: { key: 'next' } })));
  const filled = box.querySelector('.tour-bar i');
  if (filled) filled.style.width = `${((n + 1) / steps.length) * 100}%`;
  place();
  box.querySelector('.primary').focus({ preventScroll: true });
}

function begin(list) {
  $('dialog').close();
  steps = list;
  target = null;
  hole.classList.toggle('calm', calm());
  hole.removeAttribute('style');
  if (!layer.open) layer.showModal();
  clearInterval(timer);
  // The page behind keeps loading and refreshing, which moves things.
  timer = setInterval(place, 250);
  go(0);
}

function stop() {
  turn += 1;
  clearInterval(timer);
  layer.close();
}
layer.addEventListener('close', () => { clearInterval(timer); turn += 1; localStorage.setItem(DONE, '1'); });
layer.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowRight' && steps[at + 1]) go(at + 1);
  else if (e.key === 'ArrowLeft' && at > 0) go(at - 1, -1);
});
addEventListener('resize', place);
addEventListener('scroll', place, { passive: true });

const chapter = (page) => TOUR[page].steps.map(([find, title, text]) => ({ page, find, title, text, chapter: TOUR[page].name }));
export const tourPage = (page) => begin(chapter(page));
export const tourAll = () => begin(Object.keys(TOUR).flatMap(chapter));

/** The help button: the page you are on, the whole tour, or one task. */
export function help(page) {
  openDialog({
    icon: 'help', title: 'Help', sub: 'Nothing changes while you look around', cancel: 'Close',
    body: [
      el('div', { className: 'choices two-up' },
        button([icon('bulb'), el('span', {}, `Explain ${TOUR[page].name}`), el('span', { className: 'sub' }, `${plural(TOUR[page].steps.length, 'step')}, this page only`)], () => tourPage(page), { className: 'choice' }),
        button([icon('star'), el('span', {}, 'Full tour'), el('span', { className: 'sub' }, 'Every page, about 3 minutes')], tourAll, { className: 'choice' })),
      el('div', {}, el('h3', { className: 'label' }, 'How do I…'), el('ul', { className: 'tasks' }, TASKS.map(([key, picture, name, to, find, text, press]) => el('li', { data: { key } },
        button([icon(picture), el('span', {}, name), icon('right')], () => begin([{ page: to, find, title: name, text, press }]))))))],
  });
}

/** Offers the tour on the first visit, and again after a long time away. */
export function greet(status) {
  const before = JSON.parse(localStorage.getItem(SEEN) ?? 'null');
  const days = before ? Math.floor((Date.now() - before.at) / 86_400_000) : 0;
  const back = days >= FORGOTTEN_DAYS;
  remember(status, true);
  if ($('dialog').open || (localStorage.getItem(DONE) && !back)) return;
  const added = back ? status.places.total - before.places : 0;
  const later = () => { localStorage.setItem(DONE, '1'); $('dialog').close(); };
  openDialog({
    icon: 'logo', title: back ? 'Welcome back' : 'Welcome to Legion',
    sub: back ? `You were last here ${plural(days, 'day')} ago${added > 0 ? `, and ${plural(added, 'place')} came in since` : ''}` : 'It collects places from Google Maps, by itself, day after day',
    body: [el('ol', { className: 'story' }, [['layers', 'You choose what', 'Categories such as hospitals or banks, and which country goes first'], ['fleet', 'The soldiers search', 'Each VPS searches slowly, within a safe daily limit, and never the same area twice'], ['data', 'You get the data', 'See it by day or by soldier, and save it as CSV']].map(([picture, name, text]) => el('li', {}, el('span', { className: 'tile' }, icon(picture)), el('div', { className: 'who' }, el('strong', {}, name), el('span', { className: 'sub' }, text))))),
      el('p', { className: 'sub' }, 'The question mark at the top brings the tour back at any time.')],
    cancel: 'Not now', onCancel: later, action: button(back ? 'Refresh my memory' : 'Show me around', tourAll, { className: 'primary', autofocus: true }),
  });
  $('dialog').addEventListener('close', () => localStorage.setItem(DONE, '1'), { once: true });
}

let saved = 0;
/** Notes the visit, at most once a minute. */
export function remember(status, now = false) {
  if (!now && Date.now() - saved < 60_000) return;
  saved = Date.now();
  localStorage.setItem(SEEN, JSON.stringify({ at: saved, places: status.places.total }));
}
