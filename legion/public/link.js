import { $, act, api, button, chip, el, icon, list, morph, openDialog, plural, segments, state, stepper, stream, strip, toast } from './dom.js';

export const copyButton = (text) => button([icon('copy'), 'Copy'], async (event) => {
  const target = event.currentTarget;
  try { await navigator.clipboard.writeText(text); target.lastChild.data = 'Copied'; } catch { toast('Copying is blocked here. Select the text instead.'); }
}, { className: 'copy' });

const STEPS = ['Where', 'Key', 'Check', 'Enlist'];
const ICONS = { waiting: 'wait', running: 'run', ok: 'check', warning: 'alert', failed: 'close' };
let run = 0;

/** Asks for the state of a check or setup until it ends. Closing the dialog does not stop a setup. */
async function follow(task, update, mine) {
  for (let now = task; ;) {
    if (mine !== run) return null;
    update(now);
    if (now.state !== 'running') return now;
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    now = await api(`/api/task?id=${task.id}`).catch((e) => (e.message.startsWith('This task') ? { ...now, state: 'failed' } : now));
  }
}

const steps = (task) => el('ul', { className: 'checks' }, task.steps.map((s) => el('li', { data: { key: s.id, state: s.state } }, el('span', { className: 'mark-icon' }, morph(ICONS[s.state])),
  el('div', { className: 'who wrap' }, el('strong', {}, s.label), s.detail && el('span', { className: 'sub' }, s.detail)))));

export async function enlist() {
  const mine = ++run;
  const [status, { command, callSigns }] = await Promise.all([api('/api/status'), api('/api/link')]);
  const form = { step: 0, name: callSigns[0], address: '', user: 'root', port: 22, container: true, where: 'pc', error: '', task: null };
  const target = () => ({ address: form.address.trim(), user: form.user.trim(), port: Number(form.port), container: form.container });
  const login = () => `ssh ${form.port === 22 ? '' : `-p ${form.port} `}${form.user}@${form.address.trim()}`;
  const input = (id, label, key, props = {}) => el('div', { className: 'field' }, el('label', { htmlFor: id }, label), el('input', { id, value: form[key], autocomplete: 'off', spellcheck: false, oninput: (e) => { form[key] = key === 'port' ? Number(e.target.value) : e.target.value; }, ...props }));
  const another = () => { form.name = callSigns[(callSigns.indexOf(form.name) + 1) % callSigns.length]; $('vps-name').value = form.name; };
  const problem = () => (!/^[\w.:-]+$/.test(form.address.trim()) ? 'Enter the IP address or host name of the VPS, such as 203.0.113.7.'
    : !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(form.name) ? 'A call sign has only letters, digits and hyphens.'
      : status.workers.some((w) => w.name.toLowerCase() === form.name.toLowerCase()) ? `${form.name} already serves in the fleet. Choose another name.`
        : !/^[a-z_][a-z0-9_-]*$/.test(form.user.trim()) ? 'The SSH user is usually root or ubuntu.'
          : !(Number.isInteger(form.port) && form.port > 0 && form.port < 65536) ? 'The SSH port is a number up to 65535, usually 22.' : '');
  const go = (step) => { form.step = step; form.error = ''; show(); };

  async function check() {
    go(2);
    try {
      form.task = await api('/api/control', { action: 'vps-check', target: target() });
      await follow(form.task, (task) => { form.task = task; show(); }, mine);
    } catch (e) { form.error = e.message; form.step = 0; show(); }
  }
  async function setUp() {
    go(3);
    try {
      form.task = await api('/api/control', { action: 'vps-setup', name: form.name, target: target(), hostKey: form.task.found.hostKey });
      const done = await follow(form.task, (task) => { form.task = task; show(); }, mine);
      if (done?.state === 'ok') { dispatchEvent(new Event('legion-changed')); if (!$('dialog').open) toast(`${form.name} is on duty`); }
    } catch (e) { form.error = e.message; form.step = 2; show(); }
  }

  const views = [
    () => ({
      sub: 'Any VPS with Ubuntu or Debian, in any region',
      body: [el('form', { id: 'enlist', noValidate: true, onsubmit: (e) => { e.preventDefault(); form.name = form.name.trim() || callSigns[0]; form.error = problem(); if (form.error) show(); else go(1); } },
        el('div', { className: 'pair' }, input('vps-address', 'IP address or host name', 'address', { placeholder: '203.0.113.7' }), el('div', { className: 'named' }, input('vps-name', 'Call sign, chosen for you', 'name', { maxLength: 40, placeholder: callSigns[0] }), button(icon('refresh'), another, { 'aria-label': 'Another call sign' }))),
        el('div', { className: 'pair' }, input('vps-user', 'SSH user', 'user', { maxLength: 32 }), input('vps-port', 'SSH port', 'port', { inputMode: 'numeric', maxLength: 5 })),
        segments('Where the soldier lives', [[true, 'In its own container (LXC)'], [false, 'Straight on the VPS']], form.container, (on) => { form.container = on; show(); }),
        el('p', { className: 'sub' }, form.container ? 'Keeps Legion apart from everything else on the VPS. If LXC is already there it is used, and your other containers are not touched. If not, Legion installs it.' : 'Uses a little less memory. Good for a small VPS that does nothing else.')),
      strip('Your provider shows the address after you create the VPS. Take at least 1 GB of memory. Any region works; in Europe, Legion declines Google’s cookies first.')],
      action: el('button', { type: 'submit', className: 'primary', form: 'enlist' }, 'Next'),
    }),
    () => ({
      sub: `Give the General a key to ${form.address}`,
      body: [segments('Where to run it', [['pc', 'From my computer'], ['web', 'From the provider\'s website'], ['cli', 'Only the terminal']], form.where, (w) => { form.where = w; show(); }),
        form.where === 'cli' ? el('ol', { className: 'steps', data: { key: 'cli' } },
          el('li', {}, 'Open a shell on the General. If it is in a container, on its VPS:', el('pre', {}, 'sudo lxc exec legion-master -- bash')),
          el('li', {}, 'Print the key command, and run what it prints on the VPS:', el('pre', {}, 'legion vps key')),
          el('li', {}, 'Check, install and add it in one go:', el('pre', {}, `legion vps add ${form.name} ${form.address}${form.user === 'root' ? '' : ` --user ${form.user}`}${form.port === 22 ? '' : ` --port ${form.port}`}${form.container ? '' : ' --direct'}`)))
          : el('ol', { className: 'steps', data: { key: form.where } },
            form.where === 'pc' ? el('li', {}, 'Open a terminal and log in to the VPS:', el('pre', {}, login()), copyButton(login())) : el('li', {}, `Open the VPS on your provider's website, start its web console, and log in as ${form.user}.`),
            el('li', {}, 'Paste this there and press Enter:', el('pre', {}, command), copyButton(command)),
            form.user.trim() !== 'root' && el('li', {}, `It may ask for the password of ${form.user}, once. It then lets ${form.user} use sudo without one, because the General cannot type it. Removing the soldier takes that back.`),
            el('li', {}, 'It prints a line with "SHA256:". Keep it in view for the next step.'))],
      cancel: 'Back', onCancel: () => go(0),
      action: button('I ran it, check now', check, { className: 'primary' }),
    }),
    () => {
      const { task } = form;
      const found = task?.found;
      return {
        sub: `Can the General reach and use ${form.address}?`,
        body: [task && steps(task), task?.state === 'ok' && strip(el('strong', {}, 'Compare the fingerprint. '), 'It must be the same as the line on the VPS: ', el('code', {}, found.fingerprint)),
          task?.state === 'ok' && el('p', { className: 'sub' }, found.sharesLimitWith ? `It has the same public IP (${found.ip}) as ${list(found.comrades)}, so they share one daily limit. It adds a spare, not speed.` : `It has a public IP of its own (${found.ip}), so it adds up to 200 searches a day.`)],
        cancel: 'Back', onCancel: () => go(1),
        action: task?.state === 'ok' ? button(`It matches, enlist ${form.name}`, setUp, { className: 'primary' }) : button(task?.state === 'failed' ? 'Check again' : 'Checking…', check, { className: 'primary', disabled: task?.state !== 'failed' }),
      };
    },
    () => setupView(form.name, form.task, setUp),
  ];
  function show() {
    if (mine !== run) return;
    if (form.step > 1 && !$('dialog').open && form.task) return;
    const view = views[form.step]();
    openDialog({ icon: 'fleet', title: 'Enlist a VPS', wide: true, ...view, body: [stepper(STEPS, form.step + (form.task?.kind === 'setup' && form.task.state === 'ok' ? 1 : 0)), el('div', { className: 'step-body', data: { key: `step-${form.step}` } }, view.body), form.error && strip(form.error)] });
  }
  show();
  $('vps-address').focus();
}

function setupView(name, task, again) {
  const ok = task?.kind === 'setup' && task.state === 'ok';
  const failed = task?.kind === 'setup' && task.state === 'failed';
  const step = task?.steps.find((s) => s.state === 'running' || s.state === 'failed');
  // The checks that come first were on the step before.
  const own = task?.steps.slice(task.steps.findIndex((s) => s.id === 'container' || s.id === 'prepare'));
  return {
    sub: ok ? `${name} takes orders by itself from now on` : 'The General installs everything. You can close this; it goes on.',
    body: ok ? el('div', { className: 'welcome dots', data: { key: 'welcome' } }, el('span', { className: 'corner' }, 'New'), el('span', { className: 'tile solid' }, icon('star')), el('strong', {}, `${name} is on duty`), el('span', {}, 'Its card is on the Soldiers page.'))
      : [task?.kind === 'setup' && steps({ steps: own }), failed && !own.includes(step) && strip(step?.detail ?? 'The setup stopped.'), stream(task?.kind === 'setup' ? task.log : ['Calling the VPS'], 'Setup log')],
    cancel: 'Close',
    action: ok ? button('Give it a plan', async () => { const { choosePlan } = await import('./plan.js'); dispatchEvent(new Event('legion-changed')); choosePlan([name]); }, { className: 'primary' })
      : button(failed ? 'Try again' : 'Installing…', again, { className: `primary${failed ? '' : ' working'}`, disabled: !failed }),
  };
}

/** Runs the whole setup again on a linked VPS. This also brings it to the General's version. */
export async function repair(w) {
  const mine = ++run;
  let task = null;
  const show = () => openDialog({ icon: 'tool', title: `Repair ${w.name}`, wide: true, ...setupView(w.name, task, start) });
  async function start() {
    task = await api('/api/control', { action: 'vps-repair', name: w.name });
    await follow(task, (now) => { task = now; if ($('dialog').open) show(); }, mine);
    dispatchEvent(new Event('legion-changed'));
  }
  show();
  await start();
}
