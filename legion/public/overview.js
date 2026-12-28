import { act, ago, avatar, bar, button, chip, clock, el, fill, flag, icon, LEVELS, memory, number, panel, percent, plural, ring, share, span, spark, state, stat, stream, svg, tip, title, tone, workerState } from './dom.js';
import { setUpPhone } from './fleet.js';
import { settings } from './settings.js';
import { openExport } from './data.js';
import { enlist } from './link.js';

const HELP = { phone: setUpPhone, vps: enlist, backup: settings };

export function head(s) {
  const hour = new Date().getHours();
  const doing = s.paused ? (s.paused === 'Paused by you' ? 'You paused the fleet' : `The fleet stopped: ${s.paused}`) : s.current ? `Collecting ${s.current.name}` : 'Everything chosen has been collected';
  return {
    title: hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening',
    sub: `${doing}. ${plural(s.places.today, 'new place')} today.`,
    action: { icon: 'download', label: 'Export CSV', run: openExport },
  };
}

/** Places collected over the last day. The pointer or arrow keys read out one hour. */
function growth(s) {
  const W = 700; const H = 200;
  let after = s.places.total - s.hourly.reduce((n, h) => n + h.added, 0);
  const points = s.hourly.map((h) => ({ ...h, total: (after += h.added) }));
  const top = Math.max(1, points.at(-1).total);
  const step = 10 ** Math.floor(Math.log10(top)) / 2;
  const max = Math.max(4, Math.ceil(top / step) * step);
  const x = (i) => (i / (points.length - 1)) * W;
  const y = (v) => H - (v / max) * H;
  const line = points.map((p, i) => `${x(i).toFixed(1)},${y(p.total).toFixed(1)}`).join(' ');
  const note = el('div', { className: 'tip', hidden: true });
  const mark = el('i', { className: 'mark', hidden: true });
  const plot = el('div', { className: 'plot', tabIndex: 0, role: 'img', 'aria-label': `${plural(top, 'place')} collected, ${number(s.places.today)} of them today` },
    svg('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none' },
      svg('defs', {}, svg('linearGradient', { id: 'area', x1: 0, y1: 0, x2: 0, y2: 1 }, svg('stop', { offset: 0, class: 'area-top' }), svg('stop', { offset: 1, class: 'area-end' }))),
      ...[0, .25, .5, .75, 1].map((f) => svg('line', { x1: 0, x2: W, y1: H * f, y2: H * f, class: 'grid' })),
      svg('polygon', { points: `0,${H} ${line} ${W},${H}`, fill: 'url(#area)' }), svg('polyline', { points: line, class: 'line-chart' })), mark, note);
  let at = points.length - 1;
  const show = (i) => {
    at = Math.max(0, Math.min(points.length - 1, i));
    const p = points[at];
    const left = (at / (points.length - 1)) * 100;
    mark.style.left = `${left}%`;
    mark.style.top = `${(y(p.total) / H) * 100}%`;
    note.replaceChildren(el('strong', {}, clock(p.hour)), el('span', {}, `${number(p.total)} in total`), el('span', {}, `${number(p.added)} new, ${plural(p.searches, 'search', 'searches')}`));
    note.style.left = `${Math.min(80, Math.max(12, left))}%`;
    mark.hidden = note.hidden = false;
  };
  const hide = () => { mark.hidden = note.hidden = true; };
  plot.onpointermove = (e) => { const r = plot.getBoundingClientRect(); show(Math.round(((e.clientX - r.left) / r.width) * (points.length - 1))); };
  plot.onpointerleave = plot.onblur = hide;
  plot.onfocus = () => show(at);
  plot.onkeydown = (e) => { if (e.key === 'ArrowLeft') show(at - 1); if (e.key === 'ArrowRight') show(at + 1); };
  const ticks = points.filter((_, i) => i % 4 === 0 || i === points.length - 1);
  return el('div', { className: 'chart', data: { sig: JSON.stringify(s.hourly) } },
    el('div', { className: 'y-axis sub' }, [1, .75, .5, .25, 0].map((f) => el('span', {}, number(Math.round(max * f))))),
    el('div', {}, plot, el('div', { className: 'x-axis sub' }, ticks.map((p, i) => el('span', {}, i === ticks.length - 1 ? 'Now' : new Date(p.hour).toLocaleTimeString([], { hour: 'numeric' }))))));
}

/** Suggestions lie on top of each other, the most useful one in front. */
function suggestions(s) {
  const hidden = new Set(JSON.parse(localStorage.getItem('legion-hidden') ?? '[]'));
  const waiting = s.suggestions.filter((x) => !hidden.has(x.id));
  if (!waiting.length) return null;
  return el('div', { className: 'deck', data: { key: 'deck' } }, waiting.map((t, i) => {
    const node = el('section', { className: 'card suggest', data: { key: t.id }, 'aria-hidden': i ? 'true' : 'false', inert: i > 0 }, el('span', { className: 'tile solid' }, icon('bulb')),
      el('div', {}, el('strong', {}, t.text), el('p', { className: 'sub' }, t.detail)), waiting.length > 1 && el('span', { className: 'sub' }, `${i + 1} of ${waiting.length}`),
      button('Not now', () => { localStorage.setItem('legion-hidden', JSON.stringify([...hidden, t.id])); dispatchEvent(new Event('legion-render')); }, { className: 'quiet' }),
      button(t.button, t.action ? () => act(t.action, t.action.action === 'limit' ? 'Limit raised' : 'Done', t.action.action === 'limit' ? { ...t.action, limit: s.egress.find((e) => e.key === t.action.egress).limit } : undefined) : () => (HELP[t.id] ? HELP[t.id](s) : (location.hash = 'fleet')), { className: 'primary' }));
    node.style.setProperty('--i', i);
    return node;
  }));
}

function queue(s) {
  const now = s.current && { ...s.current, now: true, country: s.current.kind === 'town' ? s.current.country : null };
  const rows = [now, ...s.next].filter(Boolean).slice(0, 5);
  return panel('Countries', 'In the order they will be collected', el('ul', { className: 'rows' }, rows.map((c) => el('li', { data: { key: c.name, tip: `${c.name}\n${number(c.searches - c.done)} searches left${c.startsIn ? `\nStarts in about ${span(c.startsIn)}` : ''}` } },
    flag(c.country ?? c.name),
    el('div', { className: 'who' }, el('strong', {}, c.name), el('span', { className: 'sub' }, `${number(c.done)} of ${plural(c.searches, 'search', 'searches')}`)),
    el('div', { className: 'track' }, bar(`${c.name} progress`, c.done, c.searches), el('span', {}, percent(c.done, c.searches))),
    chip(c.now ? 'on' : '', c.now ? (s.paused ? 'Paused' : 'Collecting') : c.prioritized ? 'Priority' : c.startsIn === null ? 'Waiting' : `In ${span(c.startsIn)}`)))),
  el('a', { href: '#places' }, 'View all'));
}

export function render(root, s) {
  const used = s.egress.reduce((n, e) => n + e.used, 0);
  const limit = s.egress.reduce((n, e) => n + e.limit, 0);
  const top = s.categories.filter((c) => c.enabled).sort((a, b) => b.places - a.places || a.position - b.position).slice(0, 5);
  const urgent = s.alerts.find((a) => a.level === 'critical' && !a.acknowledged);
  fill(root,
    urgent && el('div', { className: 'strip bad' }, icon('alerts'), el('span', {}, el('strong', {}, `${urgent.worker ? `${urgent.worker}: ` : ''}${urgent.title}. `), urgent.response), el('a', { href: '#alerts' }, 'View')),
    el('div', { className: 'stats' },
      stat('places', 'Places collected', number(s.places.total), `${number(s.places.today)} added today`, { extra: spark(s.hourly.map((h) => h.added)), main: true, help: 'Each place counts once, however often it was found' }),
      stat('globe', 'World progress', percent(s.world.done, s.world.searches), `${number(s.world.finished)} of ${plural(s.world.countries, 'country', 'countries')} complete`, { help: `${number(s.world.done)} of ${number(s.world.searches)} searches` }),
      stat('phone', 'With a phone number', `${share(s.places.phone, s.places.total)}%`, `${number(s.places.phone)} places`, { help: `${number(s.places.website)} have a website, ${number(s.places.hours)} have opening hours` }),
      stat('fleet', 'Soldiers online', `${s.workers.filter((w) => w.online).length} of ${s.workers.length}`, s.alerts.length ? plural(s.alerts.length, 'open alert') : 'No problems')),
    el('div', { className: 'two' },
      panel('Places collected', 'Total over the last 24 hours', growth(s)),
      panel('Searches today', 'Refills at midnight', el('div', { className: 'donut' }, ring('Searches used today', used, limit, 'of today\'s limit'),
        el('dl', {}, el('div', {}, el('dt', { className: 'sub' }, 'Used'), el('dd', {}, number(used))), el('div', {}, el('dt', { className: 'sub' }, 'Left'), el('dd', {}, number(Math.max(0, limit - used)))), el('div', {}, el('dt', { className: 'sub' }, 'Limit'), el('dd', {}, number(limit))))))),
    suggestions(s),
    el('div', { className: 'two' },
      queue(s),
      panel('Field log', 'What happened last', stream([...s.events].reverse().map((e) => `${e.message.replace(/: (Unreadable|Unexpected).*$/s, ': the reply could not be read, so it is tried again')} (${ago(e.at, s.now)})`), 'Field log'), el('a', { href: '#fleet' }, 'Soldiers'))),
    el('div', { className: 'two' },
      panel('Latest places', 'Newest first', el('ul', { className: 'rows' }, s.recent.slice(0, 5).map((p) => el('li', { data: { tip: [p.name, p.category, p.city, p.phone].filter(Boolean).join('\n') } }, avatar(p.name),
        el('div', { className: 'who' }, el('strong', {}, p.name), el('span', { className: 'sub' }, [p.city, p.phone].filter(Boolean).join(', '))), chip('', p.category ?? 'Place'), el('span', { className: 'sub when' }, ago(p.at, s.now)))))),
      panel('By category', 'Places so far, and searches done', el('ul', { className: 'levels' }, top.map((c) => el('li', { data: { key: c.id, tip: `${title(c.query)}\n${number(c.places)} places\n${number(c.done)} searches done, ${number(c.searches - c.done - c.failed)} left` } }, el('span', {}, title(c.query)), el('strong', {}, number(c.places)), bar(c.query, c.here?.done ?? c.done, c.here?.searches ?? c.searches)))), el('a', { href: '#categories' }, 'Edit'))));
}
