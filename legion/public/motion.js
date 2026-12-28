import { $, el, fill } from './dom.js';

const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** One shared help card for everything with data-tip, and the point from which dot fields open. */
export function watchPointer() {
  const card = $('tip');
  let timer;
  let owner = null;
  const hide = () => { clearTimeout(timer); owner = null; card.hidden = true; };
  const show = (target) => {
    const [title, ...lines] = target.dataset.tip.split('\n');
    fill(card, el('strong', {}, title), lines.map((line) => el('span', {}, line)));
    card.hidden = false;
    const t = target.getBoundingClientRect();
    const top = t.top - card.offsetHeight - 8;
    card.style.left = `${Math.max(8, Math.min(innerWidth - card.offsetWidth - 8, t.left + t.width / 2 - card.offsetWidth / 2))}px`;
    card.style.top = `${top < 8 ? Math.min(innerHeight - card.offsetHeight - 8, t.bottom + 8) : top}px`;
    // Dialogs sit above the page, and the card has to follow them there.
    const layer = target.closest('dialog') ?? document.body;
    if (card.parentNode !== layer) layer.append(card);
  };
  const consider = (target, wait) => {
    const next = target.closest?.('[data-tip]') ?? null;
    if (next === owner) return;
    hide();
    owner = next;
    if (next) timer = setTimeout(() => { if (next.isConnected) show(next); }, wait);
  };
  document.addEventListener('pointerover', (event) => {
    if (event.pointerType !== 'touch') consider(event.target, 220);
    const field = event.target.closest?.('.dots');
    if (field) { const r = field.getBoundingClientRect(); field.style.setProperty('--x', `${event.clientX - r.left}px`); field.style.setProperty('--y', `${event.clientY - r.top}px`); }
  });
  document.addEventListener('focusin', (event) => { if (event.target.matches(':focus-visible')) consider(event.target, 0); });
  document.addEventListener('focusout', hide);
  addEventListener('scroll', hide, { passive: true, capture: true });
  addEventListener('keydown', (event) => { if (event.key === 'Escape') hide(); });
}

let dragging = false;
export const isDragging = () => dragging;

/**
 * Lets a card be picked up and dropped into another place. It hangs from the pointer on a spring and tilts with its speed.
 * `lists` are the containers it may go to; `drop(list, before)` gets the new place.
 */
export function pickUp(event, card, lists, drop) {
  if (event.button !== 0 || event.target.closest('button, a, input')) return;
  const start = { x: event.clientX, y: event.clientY };
  const pointer = { ...start };
  let ghost = null;
  let frame = 0;
  let home;
  const at = { x: 0, y: 0, vx: 0, vy: 0 };
  const from = { list: card.parentNode, next: card.nextElementSibling };

  const tick = (target, done) => {
    at.vx = (at.vx + (target().x - at.x) * .16) * .72;
    at.vy = (at.vy + (target().y - at.y) * .16) * .72;
    at.x += at.vx;
    at.y += at.vy;
    ghost.style.transform = `translate(${at.x}px, ${at.y}px) rotate(${Math.max(-9, Math.min(9, at.vx * .55))}deg) scale(1.03)`;
    if (done && Math.hypot(target().x - at.x, target().y - at.y, at.vx, at.vy) < 1.2) { done(); return; }
    frame = requestAnimationFrame(() => tick(target, done));
  };
  /** Moves the gap, and lets the cards around it slide to their new places. */
  const place = (list, before) => {
    if (card.parentNode === list && card.nextElementSibling === before) return;
    const others = lists.flatMap((l) => [...l.children]).filter((c) => c !== card);
    const old = new Map(others.map((c) => [c, c.getBoundingClientRect()]));
    list.insertBefore(card, before);
    if (calm()) return;
    for (const c of others) {
      const now = c.getBoundingClientRect();
      const was = old.get(c);
      if (was.top !== now.top || was.left !== now.left) c.animate([{ transform: `translate(${was.left - now.left}px, ${was.top - now.top}px)` }, { transform: 'none' }], { duration: 320, easing: 'cubic-bezier(.34, 1.4, .64, 1)' });
    }
  };
  const move = (e) => {
    pointer.x = e.clientX;
    pointer.y = e.clientY;
    if (!ghost) {
      if (Math.hypot(pointer.x - start.x, pointer.y - start.y) < 6) return;
      dragging = true;
      home = card.getBoundingClientRect();
      ghost = card.cloneNode(true);
      ghost.classList.add('ghost');
      Object.assign(ghost.style, { left: `${home.left}px`, top: `${home.top}px`, width: `${home.width}px`, height: `${home.height}px` });
      document.body.append(ghost);
      card.classList.add('lifted');
      document.body.classList.add('dragging');
      tick(() => ({ x: pointer.x - start.x, y: pointer.y - start.y }));
    }
    const list = lists.find((l) => { const r = l.parentNode.getBoundingClientRect(); return pointer.x >= r.left && pointer.x <= r.right && pointer.y >= r.top - 30 && pointer.y <= r.bottom + 30; });
    if (!list) return;
    const before = [...list.children].filter((c) => c !== card).find((c) => { const r = c.getBoundingClientRect(); return pointer.y < r.top + r.height / 2; }) ?? null;
    place(list, before);
  };
  const end = (cancelled) => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', up);
    removeEventListener('pointercancel', cancel);
    removeEventListener('keydown', key);
    if (!ghost) return;
    cancelAnimationFrame(frame);
    if (cancelled) place(from.list, from.next);
    const finish = async () => {
      ghost.remove();
      card.classList.remove('lifted');
      document.body.classList.remove('dragging');
      const moved = card.parentNode !== from.list || card.nextElementSibling !== from.next;
      if (moved && !cancelled) await drop(card.parentNode, card.nextElementSibling);
      dragging = false;
    };
    const goal = card.getBoundingClientRect();
    if (calm()) finish(); else tick(() => ({ x: goal.left - home.left, y: goal.top - home.top }), finish);
  };
  const up = () => end(false);
  const cancel = () => end(true);
  const key = (e) => { if (e.key === 'Escape') end(true); };
  addEventListener('pointermove', move);
  addEventListener('pointerup', up);
  addEventListener('pointercancel', cancel);
  addEventListener('keydown', key);
}
