import { act, ago, button, chip, el, fill, icon, panel, stat } from './dom.js';
import { setUpPhone } from './fleet.js';

const RULES = [
  ['shield', 'CAPTCHA or block page', 'The first time', 'Rests that IP for 24 hours and halves its limit. Two in a week stop the fleet'],
  ['chip', 'Memory filling up', '80% warning, 90% critical', 'Restarts the browser between searches, holds searches at 95%'],
  ['refresh', 'Swap filling up', '50% warning, 80% critical', 'Restarts the browser between searches, holds searches at 80%'],
  ['refresh', 'Memory cleanup did not run', '2 hours without one (it runs hourly)', 'Restarts the soldier'],
  ['bolt', 'Memory limit hit', 'The system stopped the soldier', 'Starts it again and returns its search to the queue'],
  ['fleet', 'VPS too small', 'Less than 1 GB of memory', 'Only warns'],
  ['overview', 'Disk filling up', '85% warning, 95% critical', 'Only warns'],
  ['globe', 'VPS offline', 'No answer for 3 minutes', 'Gives its search to another soldier'],
  ['info', 'Google changed its page', '3 unreadable results in an hour', 'Stops the fleet, so nothing wrong is saved'],
  ['data', 'Backup failed', 'The nightly copy to Backblaze', 'Tries again every hour, critical after 2 days'],
  ['check', 'Nothing left to collect', 'Every chosen place is done', 'Only tells you'],
];

export const head = (s) => ({
  title: 'Alerts', sub: s.alerts.length ? 'Alerts close by themselves once the problem is gone' : 'Everything is running normally',
  action: { key: String(s.phoneAlerts), icon: 'phone', label: s.phoneAlerts ? 'Phone alerts' : 'Get alerts on your phone', run: setUpPhone },
});

export function render(root, s) {
  const urgent = s.alerts.filter((a) => a.level === 'critical').length;
  const open = s.alerts.length
    ? el('ul', { className: 'rows alert-rows' }, s.alerts.map((a) => el('li', { data: { key: `alert-${a.id}` } }, el('span', { className: 'tile', data: { tone: a.level } }, icon('alerts')),
      el('div', { className: 'who wrap' }, el('strong', {}, a.title), el('span', { className: 'sub' }, `${a.worker ?? 'Fleet'}, ${ago(a.openedAt, s.now)}. ${a.response}`)),
      chip(a.level, a.level === 'critical' ? 'Critical' : 'Warning'),
      a.acknowledged ? el('span', { className: 'sub' }, 'Seen') : button('Mark as seen', () => act({ action: 'alert-ack', id: a.id }), { data: { key: `ack-${a.id}` }, 'aria-label': `Mark as seen: ${a.title}` }))))
    : el('div', { className: 'calm' }, el('span', { className: 'tile solid' }, icon('check')), el('div', {}, el('strong', {}, 'No problems'), el('p', { className: 'sub' }, 'Legion checks every 30 seconds and tells you here first.')));
  fill(root,
    el('div', { className: 'stats' },
      stat('alerts', 'Open alerts', s.alerts.length, urgent ? `${urgent} critical` : 'Nothing critical', { main: true }),
      stat('check', 'Solved this week', s.resolved.length, 'closed by themselves'),
      stat('shield', 'Checks', RULES.length, 'watched all the time'),
      stat('phone', 'Phone alerts', s.phoneAlerts ? 'On' : 'Off', s.phoneAlerts ? 'sent when a problem starts' : 'only shown here')),
    el('div', { className: 'two' },
      el('div', { className: 'stack' }, panel('Open now', null, open),
        panel('What Legion watches', 'And what it does about each problem by itself', el('ul', { className: 'rows' }, RULES.map(([picture, name, when, does]) => el('li', { data: { key: name } }, el('span', { className: 'tile' }, icon(picture)),
          el('div', { className: 'who wrap' }, el('strong', {}, name), el('span', { className: 'sub' }, `${does}.`)), el('span', { className: 'sub rule-when' }, when)))))),
      el('div', { className: 'stack side-stack' }, panel('Solved lately', 'The last 7 days', s.resolved.length
        ? el('ul', { className: 'rows' }, s.resolved.slice(0, 8).map((a) => el('li', {}, el('span', { className: 'tile' }, icon('check')), el('div', { className: 'who wrap' }, el('strong', {}, a.title), el('span', { className: 'sub' }, `${a.worker ?? 'Fleet'}, ${ago(a.resolvedAt, s.now)}`)))))
        : el('p', { className: 'sub' }, 'No problems in the last 7 days.')))));
}
