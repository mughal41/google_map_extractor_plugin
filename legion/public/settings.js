/** Password, backups and phone alerts, behind the button at the top. */
import { $, act, ago, api, button, chip, el, icon, number, openDialog, plural, strip } from './dom.js';
import { setUpPhone } from './fleet.js';

const size = (bytes) => (bytes < 1e6 ? `${number(Math.max(1, Math.round(bytes / 1000)))} KB` : `${(bytes / 1e6).toFixed(1)} MB`);
const day = (name) => name.split('/').slice(1, 4).join('-');
/** A labelled text box, which keeps what is typed when the dialog is drawn again. */
const field = (id, label, more = {}) => el('div', { className: 'field' }, el('label', { htmlFor: id }, label), el('input', { id, type: 'text', autocomplete: 'off', spellcheck: false, value: $(id)?.value ?? '', ...more }));

export const backupText = (s) => (!s.backup ? 'Off. If the General’s disk fails, everything is lost'
  : s.backup.running ? 'Saving now' : s.backup.error ? `Failed. ${s.backup.error}` : s.backup.okAt ? `Saved ${ago(s.backup.okAt, s.now)} to ${s.backup.bucket}` : 'The first one starts soon');

export async function settings() {
  const s = await api('/api/status');
  const row = (picture, name, text, on, run, label) => el('li', { data: { key: name } }, el('span', { className: 'tile' }, icon(picture)), el('div', { className: 'who wrap' }, el('strong', {}, name), el('span', { className: 'sub' }, text)),
    chip(on === 'bad' ? 'critical' : on ? 'on' : 'off', on === 'bad' ? 'Failed' : on ? 'On' : 'Off'), button(label, run, { 'aria-label': `${label}: ${name}` }));
  openDialog({
    icon: 'sliders', title: 'Settings', sub: 'Keep Legion and its data safe', wide: true, cancel: 'Close',
    body: el('ul', { className: 'rows settings' },
      row('shield', 'Password', s.hasPassword ? 'Asked once on each browser, then every 30 days' : 'Anyone who can reach this page can use it', s.hasPassword, password, s.hasPassword ? 'Change' : 'Set up'),
      row('data', 'Backups', backupText(s), s.backup?.error ? 'bad' : Boolean(s.backup), backups, s.backup ? 'Open' : 'Set up'),
      row('phone', 'Phone alerts', s.phoneAlerts ? 'Problems are sent to your phone' : 'Problems show only here', s.phoneAlerts, () => { $('dialog').close(); setUpPhone(s); }, s.phoneAlerts ? 'Open' : 'Set up')),
    action: s.hasPassword && button('Sign out', async () => { await fetch('/api/logout', { method: 'POST', headers: { 'x-legion': '1' } }); location.reload(); }),
  });
}

async function password() {
  const { hasPassword } = await api('/api/status');
  const show = (problem) => openDialog({
    icon: 'shield', title: hasPassword ? 'Change the password' : 'Set a password', sub: hasPassword ? 'Every other browser has to sign in again' : 'The dashboard asks for it from now on',
    body: el('form', { id: 'password-form', className: 'form', onsubmit: (e) => { e.preventDefault(); save(); } }, el('input', { type: 'text', name: 'username', value: 'legion', autocomplete: 'username', hidden: true }),
      hasPassword && field('password-now', 'Current password', { type: 'password', autocomplete: 'current-password' }),
      field('password-new', 'New password', { type: 'password', autocomplete: 'new-password' }), field('password-again', 'The same again', { type: 'password', autocomplete: 'new-password' }),
      strip(problem ?? 'At least 10 characters. A few random words are easy to remember and hard to guess.')),
    cancel: 'Back', onCancel: settings, action: button('Save password', undefined, { className: 'primary', type: 'submit', form: 'password-form' }),
  });
  const save = async () => {
    const next = $('password-new').value;
    if (next.length < 10) return show('Use at least 10 characters.');
    if (next !== $('password-again').value) return show('The two new passwords are not the same.');
    if (await act({ action: 'password', current: $('password-now')?.value ?? '', next }, 'Password saved')) settings();
  };
  $('dialog').replaceChildren();
  show();
  $(hasPassword ? 'password-now' : 'password-new').focus();
}

const PATHS = 'places/2026/12/28/Pakistan/hospitals.csv\ndatabase/2026/12/28/legion.dump';

async function backups() {
  const s = await api('/api/status');
  if (!s.backup) return connect();
  let saved = null;
  let problem = '';
  let now = s;
  const show = () => openDialog({
    icon: 'data', title: 'Backups', sub: `Every night to ${now.backup.bucket}, on Backblaze`, wide: true, cancel: 'Back', onCancel: settings,
    body: [strip(now.backup.running ? 'Saving now. You can close this.' : now.backup.error ? `The last try failed. Trying again every hour. ${now.backup.error}` : now.backup.okAt ? `Last saved ${ago(now.backup.okAt, now.now)}: ${plural(now.backup.files, 'file')}, ${size(now.backup.bytes)}.` : 'The first backup starts soon.'),
      el('div', { data: { key: 'saved' } }, el('h3', {}, 'You can go back to'), problem ? el('p', { className: 'sub' }, problem) : !saved ? el('p', { className: 'sub' }, 'Asking Backblaze…') : !saved.length ? el('p', { className: 'sub' }, 'Nothing yet.')
        : el('ul', { className: 'rows' }, saved.slice(0, 7).map((f) => el('li', { data: { key: f.name } }, el('span', { className: 'tile' }, icon('check')), el('div', { className: 'who' }, el('strong', {}, day(f.name)), el('span', { className: 'sub' }, `Everything, ${size(f.bytes)}`)), el('span', { className: 'sub' }, ago(f.at, now.now)))))),
      el('p', { className: 'sub' }, 'To restore, run ', el('code', {}, 'legion restore'), ' on the General. The CSV files are in the bucket under places, by year, month, day and country.'),
      el('div', { className: 'pair' }, button('Use another key', connect), button('Stop backups', stop))],
    action: button(now.backup.running ? 'Saving…' : 'Back up now', async () => { if (await act({ action: 'backup-now' })) watch(); }, { className: 'primary', disabled: now.backup.running }),
  });
  const load = async () => { try { saved = await api('/api/backups'); problem = ''; } catch (error) { problem = error.message; } if (here()) show(); };
  const here = () => $('dialog').open && $('dialog-title')?.textContent === 'Backups' && now.backup;
  const watch = async () => {
    do { await new Promise((done) => setTimeout(done, 1200)); now = await api('/api/status'); if (!here()) return; show(); } while (now.backup.running);
    load();
  };
  show();
  load();
  if (s.backup.running) watch();
}

function stop() {
  openDialog({ icon: 'data', title: 'Stop backups?', sub: 'Legion forgets the key. Everything already in the bucket stays there.', cancel: 'Keep them', onCancel: backups,
    body: strip('New places are no longer saved anywhere else. To start again you need the key.'),
    action: button('Stop backups', async () => { if (await act({ action: 'backup-disconnect' }, 'Backups are off')) settings(); }, { className: 'primary' }) });
}

function connect() {
  let busy = false;
  const save = async () => {
    if (busy) return;
    busy = true;
    show();
    const answer = await act({ action: 'backup-connect', keyId: $('b2-id').value, key: $('b2-key').value, bucket: $('b2-bucket').value }, 'Connected. The first backup is running.');
    busy = false;
    if (answer) { $('dialog').replaceChildren(); backups(); } else if ($('b2-id')) show();
  };
  const show = () => openDialog({
    icon: 'data', title: 'Back up to Backblaze', sub: 'Every night, by itself', wide: true, cancel: 'Back', onCancel: settings,
    body: [el('ol', { className: 'steps' },
      el('li', {}, 'On backblaze.com, open B2 Cloud Storage and create a bucket. Keep it private.'),
      el('li', {}, 'Open Application Keys and add a key for that bucket alone, with Read and Write access.'),
      el('li', {}, 'Paste the two parts of the key here. Backblaze shows the second one only once.')),
    el('form', { id: 'backup-form', className: 'form', onsubmit: (e) => { e.preventDefault(); save(); } }, field('b2-id', 'Key ID (keyID)'), field('b2-key', 'Application key (applicationKey)', { type: 'password', autocomplete: 'new-password' }),
      field('b2-bucket', 'Bucket name (only if the key opens several)')),
    el('div', {}, el('span', { className: 'label' }, 'What the bucket will hold'), el('pre', {}, PATHS))],
    action: button(busy ? 'Checking…' : 'Connect and back up', undefined, { className: 'primary', type: 'submit', form: 'backup-form', disabled: busy }),
  });
  $('dialog').replaceChildren();
  show();
  $('b2-id').focus();
}
