import { parseArgs } from 'node:util';
import type { Links, Task } from './hub/links.ts';
import type { Store } from './hub/store.ts';

const HELP = `legion <command>

On the master:
  hub                                           run the hub and dashboard
  vps key                                       print the command that lets the General into a VPS
  vps check <address> [--user root] [--port 22] can it be reached and used?
  vps add [name] <address> [--user] [--port]    check it, install everything and add it to the fleet, in an
                                                LXD container of its own; --direct: straight on the VPS
  vps repair <name> | --all                     install again, which also updates it
  vps remove <name>                             delete Legion from the VPS and take it out of the fleet; other
                                                programs there are not touched; --anyway: also if it is gone
  worker-add <name> --egress <ip-name>          only register a worker, and print its token
  prioritize <country> [town]                   collect this next
  status                                        one-screen summary
  pause [worker] | resume [worker]
  limit <egress> <searches-per-day>
  export [--day 2026-12-31] [--soldier Viper] [--country PK] [--category pharmacies] > places.csv
  export searches [--day …] [--soldier …] > searches.csv
  import [--check] < old-extractor.csv          take over places of the old extractor; only fills gaps, and
                                                --check only counts, changing nothing
  password                                      set the dashboard password, also when it is forgotten
  backup                                        make a backup now
  backup connect                                choose the Backblaze bucket
  backup list                                   what can be restored
  restore [2026-12-31]                          replace everything with a backup, the newest one without a day

On a worker:
  work                                          claim and run jobs`;

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

/** Holds the General's SSH key. Readable by Legion only. */
const stateDir = process.env.STATE_DIRECTORY ?? '/var/lib/legion';

const { positionals: [command, ...args], values } = parseArgs({
  allowPositionals: true,
  options: {
    egress: { type: 'string' }, country: { type: 'string' }, category: { type: 'string' }, day: { type: 'string' }, soldier: { type: 'string' },
    user: { type: 'string', default: 'root' }, port: { type: 'string', default: '22' }, yes: { type: 'boolean', default: false }, direct: { type: 'boolean', default: false }, anyway: { type: 'boolean', default: false }, check: { type: 'boolean', default: false }, all: { type: 'boolean', default: false },
  },
});

async function work(): Promise<void> {
  const { HubClient } = await import('./worker/hub-client.ts');
  const { MapsSearcher } = await import('./worker/search.ts');
  const { workLoop } = await import('./worker/loop.ts');
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort());
  await workLoop(new HubClient(required('LEGION_HUB_URL'), required('LEGION_WORKER_TOKEN')), new MapsSearcher(), stop.signal);
}

/** Prints steps as they finish. */
async function follow(links: Links, task: Task): Promise<Task> {
  const shown = new Set<string>();
  const { setTimeout: sleep } = await import('node:timers/promises');
  for (;;) {
    const now = links.task(task.id)!;
    for (const step of now.steps) {
      if (shown.has(step.id) || !['ok', 'warning', 'failed'].includes(step.state)) continue;
      shown.add(step.id);
      console.log(`${{ ok: ' ok ', warning: 'NOTE', failed: 'FAIL' }[step.state as 'ok']}  ${step.label}: ${step.detail}`);
    }
    if (now.state !== 'running') return now;
    await sleep(300);
  }
}

/** Asks without showing what is typed. */
async function askSecret(question: string): Promise<string> {
  const { createInterface } = await import('node:readline/promises');
  const { Writable } = await import('node:stream');
  process.stdout.write(question);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const prompt = createInterface({ input: process.stdin, output: silent, terminal: process.stdin.isTTY ?? false });
  const answer = await prompt.question('');
  prompt.close();
  process.stdout.write('\n');
  return answer.trim();
}

async function ask(question: string): Promise<string> {
  const { createInterface } = await import('node:readline/promises');
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(question);
  prompt.close();
  return answer.trim();
}

async function vps(store: Store): Promise<void> {
  const { Links: Linker, targetSchema } = await import('./hub/links.ts');
  const { nextCallSign } = await import('./plan/soldiers.ts');
  const links = new Linker(store, stateDir, Number(process.env.LEGION_PORT ?? 8700) + 1);
  const [action, ...rest] = args;
  const target = (address: string | undefined) => {
    const parsed = targetSchema.safeParse({ address: address ?? '', port: Number(values.port), user: values.user, container: !values.direct });
    if (!parsed.success) throw new Error(parsed.error.issues[0]!.message);
    return parsed.data;
  };
  const installed = async (name: string, task: Task) => {
    if ((await follow(links, task)).state === 'failed') throw new Error('The setup stopped. Fix the step above, then run the same command again.');
    console.log(`${name} is in the fleet.`);
  };
  switch (action) {
    case 'key':
      console.log(`Run this on the VPS, as the user the General should log in with:\n\n${await links.command()}`);
      return;
    case 'check':
    case 'add': {
      const address = rest.at(-1);
      const name = rest.length > 1 ? rest[0]! : nextCallSign(await store.workerNames());
      if (!/^[a-z0-9][a-z0-9-]{0,40}$/i.test(name)) throw new Error('Use letters, numbers and dashes in the name');
      const task = await follow(links, links.startCheck(target(address)));
      if (task.state === 'failed') throw new Error('Not ready yet. Fix the step above, then check again.');
      const found = task.found!;
      console.log(`\nFingerprint: ${found.fingerprint}\nIt must match the one the "vps key" command printed on the VPS.`);
      if (found.sharesLimitWith) console.log(`It has the same public IP (${found.ip}) as ${found.comrades.join(' and ') || found.sharesLimitWith}, so they share one daily limit.`);
      if (action === 'check') return;
      if (await store.workerExists(name) && !(await store.links()).some((l) => l.name === name)) throw new Error(`${name} already serves in the fleet. Choose another name.`);
      if (!values.yes) {
        if (!/^y(es)?$/i.test(await ask(`Does it match? Install and add it as ${name}? [y/N] `))) { console.log('Nothing was changed.'); return; }
      }
      // The running hub opens the tunnel; this process only installs.
      links.sync = async () => undefined;
      return installed(name, links.startSetup(name, target(address), found.hostKey));
    }
    case 'repair': {
      if (values.all) {
        links.sync = async () => undefined;
        const failed: string[] = [];
        // One after another, so the rest of the fleet goes on collecting.
        for (const { name, link } of await store.links()) {
          console.log(`\n${name}`);
          try { await installed(name, links.startSetup(name, link, link.hostKey)); } catch { failed.push(name); }
        }
        if (failed.length) throw new Error(`Not updated: ${failed.join(', ')}. The step marked FAIL says why. The others are up to date.`);
        console.log('\nEvery soldier is up to date.');
        return;
      }
      const link = (await store.links()).find((l) => l.name === rest[0])?.link;
      if (!link) throw new Error(`No linked VPS "${rest[0] ?? ''}"`);
      links.sync = async () => undefined;
      return installed(rest[0]!, links.startSetup(rest[0]!, link, link.hostKey));
    }
    case 'remove': {
      links.sync = async () => undefined;
      const { removed, cleaned, problem } = await links.remove(rest[0] ?? '', values.anyway);
      if (problem) throw new Error(`${problem}\nNothing was removed, because Legion could not be cleaned off the VPS. Turn the VPS on and try again, or add --anyway if it is gone for good.`);
      if (!removed) throw new Error(`No soldier "${rest[0] ?? ''}"`);
      console.log(cleaned ? 'Removed, and Legion was deleted from the VPS.' : 'Removed from the fleet. The VPS did not answer, so stop Legion there yourself: systemctl disable --now legion-worker');
      return;
    }
    default: throw new Error('Usage: legion vps key | check <address> | add [name] <address> | repair <name> | remove <name>');
  }
}

async function master(): Promise<void> {
  const { createPool, migrate } = await import('./hub/db.ts');
  const { Store: Queue } = await import('./hub/store.ts');
  const { Auth } = await import('./hub/auth.ts');
  const { Backups } = await import('./hub/backup.ts');
  const pool = createPool(required('LEGION_DATABASE_URL'));
  const store = new Queue(pool);
  const auth = new Auth(pool);
  const backups = new Backups(pool, required('LEGION_DATABASE_URL'), stateDir);
  if (command === 'hub') {
    const { createHub } = await import('./hub/server.ts');
    const { AlertMonitor } = await import('./hub/alerts.ts');
    await migrate(pool);
    await store.loadWorld();
    const monitor = new AlertMonitor(pool);
    const port = Number(process.env.LEGION_PORT ?? 8700);
    const { Links } = await import('./hub/links.ts');
    const links = new Links(store, stateDir, port + 1);
    // Tunnels end here, so a VPS can never open the dashboard.
    const gate = createHub(store, { monitor, workersOnly: true });
    gate.listen(port + 1, '127.0.0.1');
    const server = createHub(store, { auth, backups, monitor, links });
    server.listen(port, process.env.LEGION_HOST, () => console.log(`Hub listening on port ${port}`));
    const upkeep = async () => { await store.reapExpired(); await store.retryFailed(); await monitor.check(); };
    await upkeep();
    const timer = setInterval(() => { upkeep().catch(console.error); }, 30_000);
    const nightly = setInterval(() => { backups.tick().catch(console.error); }, 30_000);
    await links.sync();
    // Also notices a VPS that was added from the command line.
    const tunnels = setInterval(() => { links.sync().catch(console.error); }, 5000);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        clearInterval(timer);
        clearInterval(tunnels);
        clearInterval(nightly);
        links.close();
        gate.close();
        gate.closeAllConnections();
        server.close(() => { void pool.end(); });
        server.closeIdleConnections();
      });
    }
    return;
  }
  try {
    switch (command) {
      case 'vps':
        await vps(store);
        break;
      case 'worker-add':
        if (!args[0] || !values.egress) throw new Error('Usage: legion worker-add <name> --egress <ip-name>');
        console.log(await store.addWorker(args[0], values.egress));
        break;
      case 'prioritize': {
        const [country, town] = args;
        if (!country) throw new Error('Usage: legion prioritize <country> [town]');
        if (!town) {
          if (!await store.prioritizeCountry(country, true)) throw new Error(`No country "${country}"`);
          break;
        }
        const { Reports } = await import('./hub/reports.ts');
        const match = (await new Reports(pool).towns({ country, search: town })).towns[0];
        if (!match) throw new Error(`No town "${town}" in ${country}`);
        await store.prioritizeTown(match.id, true);
        console.log(`${match.name} is next`);
        break;
      }
      case 'status': {
        const { Reports } = await import('./hub/reports.ts');
        const s = await new Reports(pool).status();
        console.log(`Fleet: ${s.paused ? `PAUSED (${s.paused})` : 'running'} | places ${s.places.total} | searches ${s.jobs.done}, ${s.jobs.failed} failed | open alerts ${s.alerts.length}`);
        if (s.current) console.log(`Now: ${s.current.name}, ${s.current.done} of ${s.current.searches} searches`);
        console.table(s.workers.map((w) => ({ worker: w.name, state: w.online ? w.state : 'offline', ip: w.host?.network?.ip ?? w.egress, today: w.searchesToday, total: w.searches, added: w.added })));
        for (const w of s.workers) console.log(`${w.name} ${w.advice.title}. ${w.advice.detail} ${w.advice.todo}`.trim());
        console.table(s.egress.map((e) => ({ ip: e.address ?? e.key, used: e.used, limit: e.limit, blockedUntil: e.blockedUntil ?? '' })));
        break;
      }
      case 'pause':
      case 'resume':
        if (!args[0]) await store.setFleetPaused(command === 'pause');
        else if (!await store.setWorkerPaused(args[0], command === 'pause')) throw new Error(`No worker "${args[0]}"`);
        break;
      case 'limit':
        if (!await store.setLimit(args[0] ?? '', Number(args[1]))) throw new Error('Unknown egress, or limit above its maximum');
        break;
      case 'export': {
        const { exportCsv, exportRuns } = await import('./hub/reports.ts');
        const { pipeline } = await import('node:stream/promises');
        if (values.day && !/^\d{4}-\d\d-\d\d$/.test(values.day)) throw new Error('Write the day as 2026-12-31');
        const filter = { day: values.day, worker: values.soldier, category: values.category, country: values.country };
        await pipeline(args[0] === 'searches' ? exportRuns(pool, filter) : exportCsv(pool, filter), process.stdout);
        break;
      }
      case 'import': {
        const { importPlaces, readOldPlaces } = await import('./hub/import.ts');
        const { text } = await import('node:stream/consumers');
        if (process.stdin.isTTY) throw new Error('Pass the files in: cat *.csv | legion import');
        const { places, rows, unusable } = readOldPlaces(await text(process.stdin));
        if (!places.length) throw new Error('No places of the old extractor in there. Nothing was changed.');
        const done = await importPlaces(pool, places, values.check);
        const n = (value: number) => value.toLocaleString('en');
        console.log(`${n(rows)} lines, ${n(places.length)} different places${unusable ? `, ${n(unusable)} lines without a usable place left out` : ''}.`);
        console.log(`${n(places.filter((p) => p.phone).length)} have a phone number, ${n(places.filter((p) => p.address).length)} an address.`);
        console.log(values.check ? `Would add ${n(done.added)}; ${n(done.known)} are known already. Nothing was changed.` : `Added ${n(done.added)}. ${n(done.known)} were known already and only had gaps filled.`);
        break;
      }
      case 'password': {
        const { migrate: prepare } = await import('./hub/db.ts');
        const next = await askSecret('New password for the dashboard: ');
        if (process.stdin.isTTY && await askSecret('The same again: ') !== next) throw new Error('They are not the same. Nothing was changed.');
        await prepare(pool);
        await auth.setPassword(next);
        console.log('Saved. Every browser has to sign in again.');
        break;
      }
      case 'backup': {
        if (args[0] === 'connect') {
          const { migrate: prepare } = await import('./hub/db.ts');
          await prepare(pool);
          console.log('Make a private bucket and a "Read and Write" key for it at backblaze.com, then paste the key here.');
          const bucket = await backups.connect(await ask('Key ID: '), await askSecret('Application key: '), await ask('Bucket name (empty if the key opens only one): '));
          console.log(`Connected to ${bucket}.`);
        } else if (args[0] === 'list') {
          console.table((await backups.list()).map((f) => ({ day: f.name.split('/').slice(1, 4).join('-'), megabytes: Number((f.bytes / 1e6).toFixed(1)), saved: f.at.toLocaleString() })));
        } else {
          const done = await backups.run();
          console.log(`Saved ${done.files} files, ${(done.bytes / 1e6).toFixed(1)} MB, to ${done.bucket}.`);
        }
        break;
      }
      case 'restore': {
        if (args[0] && !/^\d{4}-\d\d-\d\d$/.test(args[0])) throw new Error('Write the day as 2026-12-31');
        if (!values.yes && !/^y(es)?$/i.test(await ask(`This replaces everything Legion has now with ${args[0] ? `the backup of ${args[0]}` : 'the newest backup'}. Go on? [y/N] `))) { console.log('Nothing was changed.'); break; }
        console.log(`Restored ${await backups.restore(args[0])}. Start the hub again: systemctl start legion-hub`);
        break;
      }
      default:
        console.log(HELP);
        process.exitCode = command && command !== 'help' ? 2 : 0;
    }
  } finally {
    await pool.end();
  }
}

try {
  if (!command || command === 'help') console.log(HELP);
  else await (command === 'work' ? work() : master());
} catch (error) {
  console.error(`Error: ${(error as Error).message}`);
  process.exitCode = 1;
}
