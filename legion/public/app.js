import { $, act, api, button, el, fill, icon, morph, plural, state, toast } from './dom.js';
import { watchPointer } from './motion.js';
import * as alerts from './alerts.js';
import * as categories from './categories.js';
import * as data from './data.js';
import * as fleet from './fleet.js';
import * as overview from './overview.js';
import * as places from './places.js';
import * as schedule from './schedule.js';
import { settings } from './settings.js';
import { greet, help, remember } from './tour.js';

const REFRESH_MS = 5000;
const pages = { overview, places, categories, schedule, data, fleet, alerts };
const names = { overview: 'Overview', places: 'Places', categories: 'Categories', schedule: 'Schedule', data: 'Data', fleet: 'Soldiers', alerts: 'Alerts' };
const icons = { overview: 'overview', places: 'places', categories: 'layers', schedule: 'calendar', data: 'data', fleet: 'fleet', alerts: 'alerts' };
let status = null;
let greeted = false;

const current = () => { const name = location.hash.slice(1); return Object.hasOwn(pages, name) ? name : 'overview'; };
fill($('search-icon'), icon('search'));
fill($('help'), icon('help'));
fill($('settings'), icon('sliders'));
$('settings').dataset.tip = 'Settings\nPassword, backups and phone alerts';
$('settings').onclick = () => settings();
$('help').dataset.tip = 'Help\nWhat this page does, a full tour, and how to do things';
$('bell').dataset.tip = 'Alerts\nA red dot means something needs attention';
$('help').onclick = () => help(current());

function render() {
  const page = current();
  for (const name of Object.keys(pages)) $(name).hidden = name !== page;
  const open = status?.alerts.length ?? 0;
  fill($('nav'), Object.entries(names).map(([id, name]) => el('a', { href: `#${id}`, 'aria-current': id === page ? 'page' : undefined }, icon(icons[id]), el('span', {}, name),
    id === 'alerts' && open > 0 && el('span', { className: 'count' }, open))));
  fill($('bell'), icon('alerts'), open > 0 && el('i', { className: 'dot' }));
  $('search-box').hidden = page === 'places';
  if (!status) return;
  const online = status.workers.filter((w) => w.online).length;
  fill($('fleet-card'), el('div', {}, status.paused ? state('warning', 'Fleet paused') : state(online ? 'good' : 'critical', 'Fleet running'), el('p', { className: 'sub' }, `${online} of ${plural(status.workers.length, 'soldier')} online`)),
    button([morph(status.paused ? 'play' : 'pause'), status.paused ? 'Start fleet' : 'Pause fleet'], async (event) => {
      const target = event.currentTarget;
      const paused = !status.paused;
      target.disabled = true;
      await act({ action: 'fleet', paused }, paused ? 'Pausing. Searches that are running finish first.' : 'The fleet is starting', { action: 'fleet', paused: !paused });
      target.disabled = false;
    }, { className: status.paused ? 'primary' : '' }));
  document.title = open ? `(${open}) Legion` : 'Legion';
  data.remember(status);
  pages[page].render($(page), status);
  drawHead(page);
}

function drawHead(page) {
  const { title, sub, action } = pages[page].head(status);
  $('title').textContent = title;
  $('subtitle').textContent = sub;
  fill($('page-action'), action && (action.href
    ? el('a', { className: 'button primary', href: action.href, download: '' }, icon(action.icon), action.label)
    : button([icon(action.icon), action.label], () => action.run(status), { className: 'primary', data: { tip: action.help } })));
}

async function refresh() {
  try {
    status = await api('/api/status');
    $('offline').hidden = true;
  } catch (error) {
    $('offline').textContent = `The General is not answering, so these numbers may be old. Trying again every few seconds. (${error.message})`;
    $('offline').hidden = false;
    return;
  }
  render();
  if (!document.hidden && greeted) remember(status);
}

let searchTimer;
$('search').oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    if (!$('search').value.trim()) return;
    places.find($('search').value);
    $('search').value = '';
    location.hash = 'places';
  }, 450);
};
$('dialog').addEventListener('click', (event) => { if (event.target === $('dialog')) $('dialog').close(); });
addEventListener('hashchange', () => { render(); scrollTo(0, 0); });
addEventListener('legion-render', render);
addEventListener('legion-head', () => { if (status) drawHead(current()); });
addEventListener('legion-changed', refresh);
addEventListener('unhandledrejection', (event) => toast(event.reason?.message ?? 'Something went wrong', null, 'bad'));
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
watchPointer();

render();
await refresh();
if (status) { greet(status); greeted = true; }
setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
