/** Our own dropdown, calendar, slider and tick box, so that nothing looks like the browser's. */
import { button, el, icon, morph, number } from './dom.js';

let open = null;
const closeFloat = (refocus = false) => {
  if (!open) return;
  const { node, anchorId, stop } = open;
  open = null;
  stop.abort();
  node.remove();
  const anchor = document.getElementById(anchorId);
  anchor?.setAttribute('aria-expanded', 'false');
  if (refocus) anchor?.focus();
};

/** Shows `node` under the button with this id, above everything, until something else is touched. */
function float(anchor, node) {
  closeFloat();
  const stop = new AbortController();
  // The key tells fill() to leave it alone when the page refreshes.
  node.dataset.key = 'float';
  node.popover = 'manual';
  node.classList.add('float');
  (anchor.closest('dialog') ?? document.body).append(node);
  node.showPopover();
  open = { node, anchorId: anchor.id, stop };
  anchor.setAttribute('aria-expanded', 'true');
  const at = anchor.getBoundingClientRect();
  node.style.minWidth = `${Math.max(at.width, 180)}px`;
  const above = at.bottom + node.offsetHeight + 8 > innerHeight && at.top > node.offsetHeight + 8;
  node.style.left = `${Math.max(8, Math.min(at.left, innerWidth - node.offsetWidth - 8))}px`;
  node.style.top = `${above ? at.top - node.offsetHeight - 6 : Math.min(at.bottom + 6, Math.max(8, innerHeight - node.offsetHeight - 8))}px`;
  const { signal } = stop;
  document.addEventListener('pointerdown', (e) => { if (!node.contains(e.target) && e.target.closest?.('button')?.id !== anchor.id) closeFloat(); }, { signal, capture: true });
  document.addEventListener('scroll', (e) => { if (!node.contains(e.target)) closeFloat(); }, { signal, capture: true });
  node.addEventListener('focusout', (e) => { if (e.relatedTarget && !node.contains(e.relatedTarget) && e.relatedTarget.id !== anchor.id) closeFloat(); }, { signal });
  addEventListener('hashchange', () => closeFloat(), { signal });
  addEventListener('resize', () => closeFloat(), { signal });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFloat(true); } }, { signal, capture: true });
}
const isOpen = (id) => open?.anchorId === id;

/** A dropdown. `options` are [value, text, detail]. Long lists get a search field. */
export function picker(id, label, options, value, choose) {
  const now = options.find(([v]) => v === value) ?? options[0];
  return button([el('span', {}, now?.[1] ?? ''), icon('chevron')], (event) => {
    const anchor = event.currentTarget;
    if (isOpen(id)) { closeFloat(true); return; }
    const listId = `${id}-list`;
    const list = el('ul', { id: listId, role: 'listbox', 'aria-label': label });
    let shown = [];
    let active = 0;
    const mark = (n, scroll = true) => {
      active = Math.max(0, Math.min(shown.length - 1, n));
      [...list.children].forEach((li, i) => li.classList.toggle('active', i === active));
      const li = list.children[active];
      keys.setAttribute('aria-activedescendant', li?.id ?? '');
      if (scroll) li?.scrollIntoView({ block: 'nearest' });
    };
    const pick = (option) => { if (!option) return; closeFloat(true); if (option[0] !== value) choose(option[0]); };
    const show = (text) => {
      shown = options.filter(([, name]) => name.toLowerCase().includes(text));
      list.replaceChildren(...shown.map((option, i) => el('li', { id: `${listId}-${i}`, role: 'option', 'aria-selected': option[0] === value, onclick: () => pick(option), onpointermove: () => { if (active !== i) mark(i, false); } },
        el('span', {}, option[1], option[2] && el('small', {}, option[2])), option[0] === value && icon('check'))), ...(shown.length ? [] : [el('li', { className: 'none' }, 'Nothing matches')]));
      mark(text ? 0 : Math.max(0, shown.findIndex(([v]) => v === value)));
    };
    const search = options.length > 8 && el('input', { type: 'text', placeholder: 'Type to search', 'aria-label': `Search ${label.toLowerCase()}`, autocomplete: 'off', oninput: (e) => show(e.target.value.trim().toLowerCase()) });
    const node = el('div', { className: 'menu' }, search && el('label', { className: 'search' }, icon('search'), search), list);
    const keys = search || list;
    keys.setAttribute('role', search ? 'combobox' : 'listbox');
    keys.setAttribute('aria-controls', listId);
    if (search) search.setAttribute('aria-expanded', 'true'); else list.tabIndex = 0;
    // Focus stays in the search field. Losing it would close the list before the click counts.
    list.addEventListener('mousedown', (e) => e.preventDefault());
    node.addEventListener('keydown', (e) => {
      const step = { ArrowDown: active + 1, ArrowUp: active - 1, Home: search ? undefined : 0, End: search ? undefined : shown.length - 1, PageDown: active + 8, PageUp: active - 8 }[e.key];
      if (step !== undefined) { e.preventDefault(); mark(step); }
      else if (e.key === 'Enter' || (e.key === ' ' && !search)) { e.preventDefault(); pick(shown[active]); }
      else if (e.key === 'Tab') closeFloat(true);
      else if (!search && e.key.length === 1) { const n = shown.findIndex(([, name]) => name.toLowerCase().startsWith(e.key.toLowerCase())); if (n >= 0) mark(n); }
    });
    show('');
    float(anchor, node);
    mark(active);
    keys.focus();
  }, { id, className: 'picker', 'aria-haspopup': 'listbox', 'aria-expanded': isOpen(id), 'aria-label': `${label}: ${now?.[1] ?? 'none'}` });
}

const pad = (n) => String(n).padStart(2, '0');
export const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const dayFrom = (key) => new Date(`${key}T12:00:00`);
export const dayName = (key, options = { weekday: 'long', day: 'numeric', month: 'long' }) => dayFrom(key).toLocaleDateString([], options);

/** A calendar on which the days with data can be chosen. `days` maps a day to its number of new places. */
export function dayPicker(id, value, today, days, choose) {
  const label = value ? (value === today ? `Today, ${dayName(value, { day: 'numeric', month: 'long' })}` : dayName(value)) : 'All days';
  return button([icon('calendar'), el('span', {}, label), icon('chevron')], (event) => {
    const anchor = event.currentTarget;
    if (isOpen(id)) { closeFloat(true); return; }
    const month = dayFrom(value ?? today);
    month.setDate(1);
    const node = el('div', { className: 'calendar', role: 'dialog', 'aria-label': 'Choose a day' });
    const pick = (day) => { closeFloat(true); if (day !== value) choose(day); };
    const move = (n) => { month.setMonth(month.getMonth() + n); show(); };
    const show = () => {
      const first = (month.getDay() + 6) % 7;
      const length = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
      const cells = Array.from({ length }, (_, i) => {
        const key = `${month.getFullYear()}-${pad(month.getMonth() + 1)}-${pad(i + 1)}`;
        const places = days.get(key);
        const cell = button([String(i + 1), places !== undefined && el('i', {})], () => pick(key), { disabled: places === undefined && key !== today, 'aria-pressed': key === value, className: key === today ? 'today' : '',
          'aria-label': `${dayName(key)}${places === undefined ? '' : `, ${number(places)} new places`}`, data: places === undefined ? {} : { tip: `${dayName(key)}\n${number(places)} new places` } });
        if (!i) cell.style.gridColumnStart = first + 1;
        return cell;
      });
      node.replaceChildren(
        el('div', { className: 'calendar-head' }, button(icon('left'), () => move(-1), { className: 'bare', 'aria-label': 'Previous month' }), el('strong', { 'aria-live': 'polite' }, month.toLocaleDateString([], { month: 'long', year: 'numeric' })),
          button(icon('right'), () => move(1), { className: 'bare', 'aria-label': 'Next month', disabled: dayKey(month).slice(0, 7) >= today.slice(0, 7) })),
        el('div', { className: 'calendar-days' }, ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map((d) => el('span', { className: 'sub' }, d)), cells),
        el('div', { className: 'pair' }, button('Today', () => pick(today)), button('All days', () => pick(null))));
    };
    node.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
      const cells = [...node.querySelectorAll('.calendar-days button')];
      const n = cells.indexOf(document.activeElement);
      if (!step || n < 0) return;
      e.preventDefault();
      for (let i = n + step; cells[i]; i += Math.sign(step)) if (!cells[i].disabled) { cells[i].focus(); return; }
    });
    show();
    float(anchor, node);
    (node.querySelector('[aria-pressed=true]') ?? node.querySelector('.today') ?? node.querySelector('button')).focus();
  }, { id, className: 'picker', 'aria-haspopup': 'dialog', 'aria-expanded': isOpen(id), 'aria-label': `Day: ${label}` });
}

/** A slider with a `value` that can be read and set. */
export function slider(id, label, { min, max, step = 1, value }, change) {
  const fillPart = el('i', {});
  const thumb = el('b', {});
  const node = el('div', { id, className: 'slider', role: 'slider', tabIndex: 0, 'aria-label': label, 'aria-valuemin': min, 'aria-valuemax': max }, el('span', {}, fillPart, thumb));
  let now;
  const set = (n) => {
    now = Math.max(min, Math.min(max, Math.round(n / step) * step));
    const share = `${((now - min) / (max - min)) * 100}%`;
    fillPart.style.width = share;
    thumb.style.left = share;
    node.setAttribute('aria-valuenow', now);
  };
  const input = (n) => { const before = now; set(n); if (now !== before) change(); };
  const follow = (e) => { const r = node.firstChild.getBoundingClientRect(); input(min + ((e.clientX - r.left) / r.width) * (max - min)); };
  node.onpointerdown = (e) => { node.setPointerCapture(e.pointerId); node.classList.add('held'); follow(e); };
  node.addEventListener('pointermove', (e) => { if (node.hasPointerCapture(e.pointerId)) follow(e); });
  node.addEventListener('lostpointercapture', () => node.classList.remove('held'));
  node.onkeydown = (e) => {
    const next = { ArrowRight: now + step, ArrowUp: now + step, ArrowLeft: now - step, ArrowDown: now - step, PageUp: now + step * 10, PageDown: now - step * 10, Home: min, End: max }[e.key];
    if (next !== undefined) { e.preventDefault(); input(next); }
  };
  Object.defineProperty(node, 'value', { get: () => now, set });
  set(value);
  return node;
}

export const tick = (label, on, change) => el('button', { type: 'button', className: 'tick', role: 'checkbox', 'aria-checked': on, 'aria-label': label, onclick: () => change(!on) }, morph(on ? 'check' : 'wait'));
