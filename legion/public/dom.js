import { FLAGS } from './flags.js';

export const $ = (id) => document.getElementById(id);

export const number = (n) => Number(n).toLocaleString();
export const plural = (n, one, many = `${one}s`) => `${number(n)} ${n === 1 ? one : many}`;
export const share = (used, total) => (used && total ? Math.round((used / total) * 100) : 0);
export const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
export const title = (text) => (/^atms?$/i.test(text) ? text.toUpperCase().replace('S', 's') : text.charAt(0).toUpperCase() + text.slice(1));
export const list = (names) => new Intl.ListFormat('en').format(names);

export function people(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)}M people`;
  return n ? plural(n, 'person', 'people') : 'population unknown';
}

export function ago(iso, now = Date.now()) {
  if (!iso) return 'never';
  const s = Math.max(0, (new Date(now) - new Date(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
}

export function span(days) {
  if (days < 1) return 'less than a day';
  if (days < 14) return plural(Math.ceil(days), 'day');
  if (days < 60) return plural(Math.round(days / 7), 'week');
  return days < 700 ? plural(Math.round(days / 30), 'month') : `${number(Math.round(days / 365))} years`;
}

/** 0% and 100% are shown only when they are exactly true. */
export function percent(done, total) {
  if (!done || !total) return '0%';
  const p = (done / total) * 100;
  if (p >= 100) return '100%';
  return p < 0.1 ? 'under 0.1%' : `${p < 10 ? Math.min(p, 9.9).toFixed(1) : Math.floor(p)}%`;
}

/** Builds elements from text nodes only, because place names come from the internet. */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined) continue;
    if (key === 'data') Object.assign(node.dataset, value);
    else if (key in node && key !== 'list' && key !== 'form') node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.flat(3).filter((c) => c !== null && c !== undefined && c !== false).map((c) => (c instanceof Node ? c : String(c))));
  return node;
}

const HANDLERS = ['onclick', 'onchange', 'oninput', 'onsubmit', 'onkeydown', 'onpointerdown'];
const keyOf = (node) => node.dataset?.key;

/** Makes `old` look like `next` and keeps the nodes, so focus, hover and transitions survive a refresh. */
function patch(old, next) {
  if (old.nodeType !== 1) { if (old.data !== next.data) old.data = next.data; return; }
  // A part with its own moving pieces is kept until its data changes.
  if (next.dataset.sig) { if (old.dataset.sig !== next.dataset.sig) old.replaceWith(next); return; }
  for (const { name } of [...old.attributes]) if (name !== 'style' && !next.hasAttribute(name)) old.removeAttribute(name);
  for (const { name, value } of next.attributes) if (name !== 'style' && old.getAttribute(name) !== value) old.setAttribute(name, value);
  if (old.style.cssText !== next.style.cssText) old.style.cssText = next.style.cssText;
  for (const name of HANDLERS) if (old[name] !== next[name]) old[name] = next[name];
  if (old.nodeName === 'INPUT' && document.activeElement !== old) old.value = next.value;
  patchChildren(old, [...next.childNodes]);
}

function patchChildren(old, nodes) {
  const keyed = new Map([...old.childNodes].filter(keyOf).map((n) => [keyOf(n), n]));
  let at = old.firstChild;
  for (const node of nodes) {
    const found = keyOf(node) ? keyed.get(keyOf(node)) : at && !keyOf(at) ? at : null;
    if (found && found.nodeName === node.nodeName && found.nodeType === node.nodeType) {
      if (found === at) at = at.nextSibling; else old.insertBefore(found, at);
      patch(found, node);
    } else old.insertBefore(node, at);
  }
  // An open dropdown sits last and belongs to nobody here.
  while (at) { const gone = at; at = at.nextSibling; if (keyOf(gone) !== 'float') gone.remove(); }
}

/** Shows these nodes in a container, changing only what differs. */
export function fill(container, ...nodes) {
  patchChildren(container, nodes.flat(3).filter(Boolean).map((n) => (n instanceof Node ? n : document.createTextNode(String(n)))));
}

const ICONS = {
  help: 'M8 8.500a4 4 0 1 1 6 3.500c-1.300.8-2 1.600-2 3M12 19h.01',
  overview: 'M4 4h7v9H4zM13 4h7v5h-7zM13 11h7v9h-7zM4 15h7v5H4z',
  places: 'M12 21s7-6.1 7-11.400A7 7 0 0 0 5 9.600C5 14.900 12 21 12 21zM12 12a2.400 2.400 0 1 0 0-4.800 2.400 2.400 0 0 0 0 4.800z',
  fleet: 'M5 4h14a1 1 0 0 1 1 1v5H4V5a1 1 0 0 1 1-1zM4 14h16v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1zM8 7.200h.01M8 17h.01',
  alerts: 'M6 16V11a6 6 0 0 1 12 0v5l1.500 2h-15zM10 21h4',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18',
  bolt: 'M13 3 5 14h6l-1 7 8-11h-6z', phone: 'M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM11 18h2',
  chip: 'M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4',
  shield: 'M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6zM9 12l2 2 4-4', plus: 'M12 5v14M5 12h14', close: 'M6 6l12 12M18 6 6 18', check: 'M5 12.500 10 17l9-10',
  sliders: 'M5 4v9M5 17v3M12 4v3M12 11v9M19 4v11M19 19v1M3 15h4M10 9h4M17 17h4', info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 8h.01',
  data: 'M12 9.500c4 0 7-1.200 7-2.700S16 4 12 4 5 5.300 5 6.800s3 2.700 7 2.700zM5 6.800v10.400C5 18.700 8 20 12 20s7-1.300 7-2.800V6.800M5 12c0 1.500 3 2.700 7 2.700s7-1.200 7-2.700',
  star: 'M12 3l2.600 5.600 6.100.700-4.500 4.200 1.200 6L12 16.500 6.600 19.500l1.200-6L3.300 9.300l6.100-.700z', layers: 'M12 4 3 9l9 5 9-5zM4 13.500l8 4.500 8-4.500',
  calendar: 'M5 6h14v14H5zM5 10h14M9 3v5M15 3v5', grid: 'M5 5h5v5H5zM14 5h5v5h-5zM5 14h5v5H5zM14 14h5v5h-5z', rows: 'M4 7h16M4 12h16M4 17h16', more: 'M6 12h.01M12 12h.01M18 12h.01',
  edit: 'M5 19l1-4L16 5l3 3L9 18zM14 7l3 3', trash: 'M5 7h14M9 7V4h6v3M7 7l1 13h8l1-13', chevron: 'M7 10l5 5 5-5', left: 'M14 7l-5 5 5 5', right: 'M10 7l5 5-5 5', clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  terminal: 'M4 5h16v14H4zM7.500 9l3 3-3 3M12.500 15h4', target: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', grip: 'M9 7h.01M15 7h.01M9 12h.01M15 12h.01M9 17h.01M15 17h.01', copy: 'M9 9h10v11H9zM15 9V4H5v11h4',
  heart: 'M12 20C5 15 3 12 3 8.800A4.600 4.600 0 0 1 12 7a4.600 4.600 0 0 1 9 1.800C21 12 19 15 12 20z', cup: 'M5 8h12v5a5 5 0 0 1-5 5h-2a5 5 0 0 1-5-5zM17 9h1.500a2.500 2.500 0 0 1 0 5H17M4 21h14',
  tool: 'M14.500 6.500a4 4 0 0 0 5 5L11 20a2.500 2.500 0 0 1-3.500-3.500L16 8M14.500 6.500 17 4', bag: 'M5 8h14l1 12H4zM9 8V7a3 3 0 0 1 6 0v1',
  up: 'M12 19V5M6 11l6-6 6 6', download: 'M12 4v11M7 11l5 5 5-5M5 20h14', bulb: 'M9 18h6M10 21h4M8 14a6 6 0 1 1 8 0c-.7.700-1 1.300-1 2H9c0-.7-.3-1.300-1-2z', refresh: 'M20 11a8 8 0 1 0-2 6M20 5v6h-6', pause: 'M9 5v14M15 5v14', play: 'M8 5l11 7-11 7z',
};
const SVG = 'http://www.w3.org/2000/svg';
export function svg(tag, attributes, ...children) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attributes)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}
export const icon = (name) => svg('svg', { viewBox: '0 0 24 24', class: 'icon', 'aria-hidden': 'true' }, svg('path', { d: ICONS[name] }));

/** Icons drawn with three lines each, so that any of them can bend into any other. */
const SHAPES = {
  plus: 'M12 5L12 19M5 12L19 12M12 12L12 12', close: 'M6 6L18 18M18 6L6 18M12 12L12 12', check: 'M5 12.5L10 17.5M10 17.5L19 7M10 17.5L10 17.5', up: 'M12 19L12 5M6 11L12 5M18 11L12 5',
  pause: 'M9 5L9 19M15 5L15 19M15 12L15 12', play: 'M8 5L8 19M8 5L19 12M8 19L19 12', wait: 'M7 12L7 12M12 12L12 12M17 12L17 12', run: 'M5 12L19 12M13 6L19 12M13 18L19 12', alert: 'M12 5L12 14M12 18.5L12 18.5M12 14L12 14',
};
export const morph = (name) => svg('svg', { viewBox: '0 0 24 24', class: 'icon morph', 'aria-hidden': 'true' }, svg('path', { d: SHAPES[name] }));
export const chevron = () => svg('svg', { viewBox: '0 0 24 24', class: 'icon chev', 'aria-hidden': 'true' }, svg('path', { d: ICONS.chevron }));
/** A line of help that appears on hover or focus. The first line is its title. */
export const tip = (...lines) => ({ data: { tip: lines.filter(Boolean).join('\n') } });

export const button = (label, onclick, props = {}) => el('button', { type: 'button', onclick, ...props }, label);
export const state = (tone, text) => el('span', { className: 'state', data: { tone } }, text);
export const chip = (tone, text) => el('span', { className: 'chip', data: { tone } }, text);
export const avatar = (name) => el('span', { className: 'avatar', 'aria-hidden': 'true' }, name.split(/[\s,-]+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join(''));

/** A country's flag, or its initials if there is no picture. */
export const flag = (name) => (FLAGS[name] ? el('img', { className: 'flag', alt: '', width: 36, height: 27, loading: 'lazy', src: `/flags/${FLAGS[name]}.svg?2` }) : avatar(name));

export function bar(label, value, max, tone = '') {
  const inner = el('i', { data: { tone } });
  const node = el('div', { className: 'bar', role: 'progressbar', 'aria-label': label, 'aria-valuemin': 0 }, inner);
  setBar(node, value, max);
  return node;
}
export function setBar(node, value, max) {
  const width = max ? Math.min(100, (value / max) * 100) : 0;
  // A little progress should be visible, not lost in the rounded end.
  node.firstChild.style.width = value && width < 1.5 ? '6px' : `${width}%`;
  node.setAttribute('aria-valuemax', max || 1);
  node.setAttribute('aria-valuenow', Math.min(value, max || 1));
}

/** A ring that shows one share, with its number in the middle. */
export function ring(label, used, total, caption) {
  const value = total ? Math.min(100, (used / total) * 100) : 0;
  const text = percent(used, total);
  const length = 2 * Math.PI * 42;
  const arc = svg('circle', { cx: 50, cy: 50, r: 42, class: 'arc', 'stroke-dasharray': `${(value / 100) * length} ${length}`, transform: 'rotate(-90 50 50)' });
  if (!value) arc.setAttribute('visibility', 'hidden');
  return el('div', { className: 'ring', role: 'img', 'aria-label': `${label}: ${text}` },
    svg('svg', { viewBox: '0 0 100 100' }, svg('circle', { cx: 50, cy: 50, r: 42, class: 'rail' }), arc),
    el('div', {}, el('strong', {}, text), el('span', { className: 'sub' }, caption)));
}

export function spark(values) {
  const max = Math.max(1, ...values);
  const points = values.map((v, i) => `${(i / Math.max(1, values.length - 1)) * 100},${28 - (v / max) * 24}`);
  return svg('svg', { viewBox: '0 0 100 30', class: 'spark', preserveAspectRatio: 'none', 'aria-hidden': 'true' },
    svg('polygon', { points: `0,30 ${points.join(' ')} 100,30` }), svg('polyline', { points: points.join(' ') }));
}

export const stat = (name, label, value, detail, { extra, main = false, help } = {}) => el('div', { className: `card stat${main ? ' main dots' : ''}`, ...(help ? tip(label, help) : {}) },
  el('div', { className: 'stat-top' }, el('span', { className: 'tile' }, icon(name)), el('span', {}, label)),
  el('div', { className: 'stat-value' }, value), el('div', { className: 'stat-foot' }, el('span', { className: 'sub' }, detail), extra));

export const panel = (title, sub, body, extra) => el('section', { className: 'card' },
  el('div', { className: 'card-head' }, el('div', {}, el('h2', {}, title), sub && el('p', { className: 'sub' }, sub)), extra), body);

export const toggle = (label, on, change, props = {}) => el('button', { type: 'button', className: 'switch', role: 'switch', 'aria-checked': on, 'aria-label': label, onclick: () => change(!on), ...props }, el('i', {}));
/** A few choices side by side, one of them chosen. */
export const segments = (label, options, chosen, choose) => el('div', { className: 'segments', role: 'group', 'aria-label': label }, options.map(([value, text, count]) =>
  el('button', { type: 'button', 'aria-pressed': value === chosen, 'aria-label': typeof text === 'string' ? undefined : String(value), onclick: () => choose(value) }, text, count !== undefined && el('span', { className: 'n' }, number(count)))));
export function pager(page, total, size, go, noun) {
  const pages = Math.max(1, Math.ceil(total / size));
  const around = [...new Set([0, page - 1, page, page + 1, pages - 1])].filter((n) => n >= 0 && n < pages).sort((a, b) => a - b);
  const items = around.flatMap((n, i) => (i && n - around[i - 1] > 1 ? [null, n] : [n]));
  return el('div', { className: 'pager' }, el('span', { className: 'sub' }, total ? `${number(page * size + 1)} to ${number(Math.min(total, (page + 1) * size))} of ${plural(total, noun, noun === 'country' ? 'countries' : undefined)}` : `No ${noun} matches`),
    el('div', { className: 'pages' }, button(icon('left'), () => go(page - 1), { disabled: page === 0, 'aria-label': 'Previous page' }),
      items.map((n) => (n === null ? el('span', { className: 'gap' }, '…') : button(number(n + 1), () => go(n), { className: n === page ? 'now' : '', 'aria-label': `Page ${n + 1}`, 'aria-current': n === page ? 'page' : 'false' }))),
      button(icon('right'), () => go(page + 1), { disabled: page >= pages - 1, 'aria-label': 'Next page' })));
}

/** Notices stack in the corner and leave by themselves. Pointing at them spreads the stack and stops the clock. */
export function toast(message, action, tone = 'good') {
  const box = $('notices');
  const seconds = action || tone === 'bad' ? 8 : 5;
  const line = el('i', { className: 'countdown' });
  line.style.animationDuration = `${seconds}s`;
  const node = el('div', { className: 'notice', data: { tone } }, el('span', { className: 'tile' }, morph(tone === 'bad' ? 'alert' : 'check')), el('span', { className: 'notice-text' }, title(message)),
    action && button(action.label, () => { close(); action.run(); }, { className: 'undo' }), button(icon('close'), () => close(), { className: 'bare', 'aria-label': 'Dismiss' }), line);
  let left = seconds;
  const timer = setInterval(() => { if (!box.matches(':hover, :focus-within') && (left -= .25) <= 0) close(); }, 250);
  const order = () => [...box.children].filter((n) => !n.classList.contains('gone')).reverse().forEach((n, i) => { n.style.setProperty('--i', i); n.inert = i > 2; });
  function close() { clearInterval(timer); node.classList.add('gone'); order(); setTimeout(() => node.remove(), 300); }
  box.append(node);
  // Above an open dialog too.
  if (box.popover !== undefined) { if (box.matches(':popover-open')) box.hidePopover(); box.showPopover(); }
  order();
}

/** Changes what is inside and lets the height follow smoothly. */
export function resizing(node, change) {
  const before = node.offsetHeight;
  change();
  const after = node.offsetHeight;
  if (Math.abs(before - after) < 2 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  node.getAnimations().forEach((a) => a.id === 'resize' && a.cancel());
  node.animate([{ height: `${before}px`, overflow: 'clip' }, { height: `${after}px`, overflow: 'clip' }], { duration: 280, easing: 'cubic-bezier(.16, 1, .3, 1)', id: 'resize' });
}

/** Lines that scroll past like a train of thought: the newest is clear, older ones fade. */
export function stream(lines, label) {
  const inner = el('div', { className: 'lines' }, lines.slice(-40).map((line) => el('p', {}, line)));
  const node = el('div', { className: 'stream', role: 'log', 'aria-label': label }, inner);
  requestAnimationFrame(() => document.querySelectorAll('.stream').forEach((s) => s.scrollTo({ top: s.scrollHeight, behavior: 'smooth' })));
  return node;
}

export async function api(path, body) {
  const response = await fetch(path, body && {
    method: 'POST', headers: { 'x-legion': '1', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  // The password was set or changed elsewhere, or the 30 days are over.
  if (response.status === 401) location.reload();
  if (!response.ok) throw new Error(data.error);
  return data;
}

/** Sends a command, says what happened, and lets the pages catch up. `undo` is the opposite command, or makes it from the answer. Returns false when it failed. */
export async function act(body, message, undo) {
  try {
    const answer = await api('/api/control', body);
    const back = typeof undo === 'function' ? undo(answer) : undo;
    if (message) toast(message, back && { label: 'Undo', run: () => act(back, 'Undone') });
    return answer;
  } catch (error) {
    toast(error.message, null, 'bad');
    return false;
  } finally {
    dispatchEvent(new Event('legion-changed'));
  }
}

/** Every pop-up has the same parts: icon, title, one line of help, the form, and its two buttons side by side. Calling it again updates it. */
/** The steps of a longer dialog, and where you are. */
export const stepper = (names, at) => el('ol', { className: 'stepper' }, names.map((name, i) => el('li', { 'aria-current': i === at ? 'step' : 'false', className: i < at ? 'past' : '' }, el('span', {}, i < at ? morph('check') : String(i + 1)), name)));

export function openDialog({ icon: name, title, sub, body, cancel = 'Cancel', onCancel, action, wide = false }) {
  const dialog = $('dialog');
  const show = () => {
    dialog.classList.toggle('wide', Boolean(wide));
    dialog.classList.toggle('wider', wide === 'more');
    fill(dialog,
      el('div', { className: 'dialog-head' }, name === 'logo' ? el('img', { className: 'logo', src: '/logo.svg', alt: '' }) : el('span', { className: 'tile solid' }, icon(name)),
        el('div', {}, el('h2', { id: 'dialog-title' }, title), sub && el('p', { className: 'sub' }, sub)),
        button(icon('close'), () => dialog.close(), { className: 'round', 'aria-label': 'Close' })),
      el('div', { className: 'dialog-body', data: { key: title } }, body),
      el('div', { className: 'dialog-foot', data: { key: `foot-${title}` } }, button(cancel, onCancel ?? (() => dialog.close())), action));
  };
  if (dialog.open) resizing(dialog, show);
  else { dialog.replaceChildren(); show(); dialog.showModal(); }
  return dialog;
}
export const strip = (...text) => el('p', { className: 'strip' }, icon('info'), el('span', {}, text));

/** What a worker is doing, in words. */
export function workerState(w, fleetPaused) {
  if (!w.lastSeen) return ['idle', 'Waiting for its first connection'];
  if (!w.online) return ['critical', 'Offline'];
  if (w.restarting || w.state === 'restarting') return ['warning', 'Restarting'];
  if (w.paused) return ['warning', w.job ? 'Pausing after this search' : 'Paused'];
  if (fleetPaused) return ['warning', w.job ? 'Pausing after this search' : 'Fleet is paused'];
  if (w.state === 'fleet_paused' || w.state === 'paused') return ['good', 'Starting'];
  return {
    searching: ['good', 'Searching'],
    cooling_down: ['good', 'Waiting its turn'],
    off_hours: ['idle', `Off duty until ${w.stateUntil ? clock(w.stateUntil) : 'its next shift'}`],
    limit_reached: ['idle', `Done for today, back at ${w.stateUntil ? clock(w.stateUntil) : 'midnight'}`],
    blocked: ['critical', 'Resting after a CAPTCHA'],
    low_memory: ['critical', 'Out of memory, holding searches'],
    no_jobs: ['idle', 'Nothing left to do'],
  }[w.state] ?? ['idle', 'Connected'];
}

export const memory = (h) => Math.max(share(h?.memoryUsedMb, h?.memoryTotalMb), share(h?.serviceUsedMb, h?.serviceLimitMb));
export const swap = (h) => share(h?.swapUsedMb, h?.swapTotalMb);
export const disk = (h) => share(h?.diskUsedMb, h?.diskTotalMb);
export const LEVELS = { memory: [80, 90], swap: [50, 80], disk: [85, 95] };

export const tone = (value, [warning, critical]) => (value >= critical ? 'critical' : value >= warning ? 'warning' : '');
