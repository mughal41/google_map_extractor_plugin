import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { BlockList, isIPv6 } from 'node:net';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { claimSchema, completeSchema, failSchema, heartbeatSchema } from '../protocol.ts';
import { sendToPhone, type AlertMonitor } from './alerts.ts';
import { SHORTEST_PASSWORD, type Auth } from './auth.ts';
import { backupState, type Backups } from './backup.ts';
import { scheduleSchema } from '../plan/schedule.ts';
import { freeCallSigns, nextCallSign, rankOf } from '../plan/soldiers.ts';
import { targetSchema, type Links } from './links.ts';
import { exportCsv, exportName, exportRuns, Reports, type DataFilter } from './reports.ts';
import { StaleLeaseError, type Store } from './store.ts';

const MAX_BODY_BYTES = 4 * 1024 * 1024;

const privateNetworks = new BlockList();
for (const [net, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10]] as const) {
  privateNetworks.addSubnet(net, bits, 'ipv4');
}
privateNetworks.addAddress('::1', 'ipv6');
privateNetworks.addSubnet('fc00::', 7, 'ipv6');
privateNetworks.addSubnet('fe80::', 10, 'ipv6');

export function isPrivateAddress(address = ''): boolean {
  const plain = address.replace(/^::ffff:/, '').replace(/%.*$/, '');
  return Boolean(plain) && privateNetworks.check(plain, isIPv6(plain) ? 'ipv6' : 'ipv4');
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Body too large');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new HttpError(400, 'Invalid JSON'); }
}

/** All that a browser gets before it has signed in. */
const PUBLIC_FILES = new Set(['/login.js', '/style.css', '/logo.svg', '/icon-32.png', '/icon-180.png']);

const passwordSchema = z.string().max(200);
const nameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/i, 'Use letters, numbers and dashes');
const phraseSchema = z.string().trim().min(2, 'Type at least two letters').max(60, 'Use 60 letters at most').transform((text) => text.replace(/\s+/g, ' '));
const groupSchema = z.number().int().min(1).max(4);
const planFields = { name: z.string().trim().min(1).max(60), cluster: z.string().nullable(), categories: z.array(z.string()).max(200).default([]), focus: z.string().nullable(), schedule: scheduleSchema.nullable() };
const controlSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('fleet'), paused: z.boolean() }),
  z.object({ action: z.literal('worker'), name: z.string(), paused: z.boolean() }),
  z.object({ action: z.literal('worker-add'), name: nameSchema, egress: nameSchema }),
  z.object({ action: z.literal('limit'), egress: z.string(), limit: z.number().int().positive() }),
  z.object({ action: z.literal('worker-restart'), name: z.string() }),
  z.object({ action: z.literal('prioritize-country'), name: z.string(), on: z.boolean() }),
  z.object({ action: z.literal('prioritize-town'), id: z.number().int(), on: z.boolean() }),
  z.object({ action: z.literal('skip-country'), name: z.string(), on: z.boolean() }),
  z.object({ action: z.literal('town-size'), minPopulation: z.number().int().min(0) }),
  z.object({ action: z.literal('town-size-preview'), minPopulation: z.number().int().min(0) }),
  z.object({ action: z.literal('category-add'), query: phraseSchema, tier: groupSchema }),
  z.object({ action: z.literal('category-update'), id: z.string(), query: phraseSchema.optional(), tier: groupSchema.optional(), enabled: z.boolean().optional(), before: z.string().nullable().optional() }),
  z.object({ action: z.literal('category-remove'), id: z.string() }),
  z.object({ action: z.literal('category-restore'), row: z.object({ id: z.string().regex(/^\w{1,80}$/), query: phraseSchema, tier: groupSchema, position: z.number(), enabled: z.boolean() }) }),
  z.object({ action: z.literal('categories-enable'), on: z.array(z.string()).max(500), off: z.array(z.string()).max(500) }),
  z.object({ action: z.literal('cluster-save'), id: z.string().max(40).optional(), name: z.string().trim().min(1).max(40), categories: z.array(z.string()).min(1).max(200) }),
  z.object({ action: z.literal('cluster-remove'), id: z.string() }),
  z.object({ action: z.literal('fleet-schedule'), schedule: scheduleSchema.nullable() }),
  z.object({ action: z.literal('plan-save'), id: z.string().optional(), ...planFields }),
  z.object({ action: z.literal('plan-remove'), id: z.string() }),
  z.object({ action: z.literal('plan-restore'), plan: z.object({ id: z.string().max(60), ready: z.boolean(), ...planFields }), soldiers: z.array(z.string()).max(500) }),
  /** `on` are the categories the plan needs and nobody collects yet. */
  z.object({
    action: z.literal('plan-give'), gives: z.array(z.object({ name: z.string(), plan: z.string().nullable() })).min(1).max(500),
    on: z.array(z.string()).max(500).default([]), off: z.array(z.string()).max(500).default([]),
  }),
  z.object({ action: z.literal('vps-check'), target: targetSchema }),
  z.object({ action: z.literal('vps-setup'), name: nameSchema, target: targetSchema, hostKey: z.string().max(2000) }),
  z.object({ action: z.literal('vps-repair'), name: z.string() }),
  z.object({ action: z.literal('worker-remove'), name: z.string(), anyway: z.boolean().default(false) }),
  z.object({ action: z.literal('alert-ack'), id: z.number().int() }),
  z.object({ action: z.literal('notify'), url: z.url({ protocol: /^https?$/ }).nullable() }),
  z.object({ action: z.literal('notify-test') }),
  z.object({ action: z.literal('password'), current: passwordSchema.default(''), next: passwordSchema.min(SHORTEST_PASSWORD, `Use at least ${SHORTEST_PASSWORD} characters`) }),
  z.object({ action: z.literal('backup-connect'), keyId: z.string().trim().min(1, 'Paste the key ID').max(100), key: z.string().trim().min(1, 'Paste the application key').max(200), bucket: z.string().trim().max(63) }),
  z.object({ action: z.literal('backup-now') }),
  z.object({ action: z.literal('backup-disconnect') }),
]);

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
};

/** The same words work for the data page and both CSV files. */
function dataFilter(url: URL): DataFilter {
  const get = (name: string) => url.searchParams.get(name)?.slice(0, 100) || undefined;
  return { day: z.iso.date().optional().parse(get('day')), worker: get('worker'), category: get('category'), country: get('country'), feature: get('feature'), search: get('q') };
}

function loadAssets(): Map<string, { type: string; body: Buffer }> {
  const folder = new URL('../../public/', import.meta.url);
  return new Map(readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => extname(name)).map((name) => [
    name === 'index.html' ? '/' : `/${name}`,
    { type: CONTENT_TYPES[extname(name)] ?? 'application/octet-stream', body: readFileSync(new URL(name, folder)) },
  ]));
}

export function createHub(store: Store, options: { auth?: Auth | undefined; backups?: Backups | undefined; monitor?: AlertMonitor | undefined; links?: Links | undefined;
  /** Answers workers and nothing else, for the tunnels. */
  workersOnly?: boolean } = {}): Server {
  const reports = new Reports(store.pool);
  const assets = loadAssets();
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
  };

  async function workerRoute(req: IncomingMessage, res: ServerResponse, path: string) {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const worker = token ? await store.authenticate(token) : null;
    if (!worker) throw new HttpError(401, 'Unknown worker token');
    if (req.method !== 'POST') throw new HttpError(405, 'Use POST');
    const body = await readJson(req);
    switch (path) {
      case '/api/worker/claim': return json(res, 200, await store.claim(worker, claimSchema.parse(body).host));
      case '/api/worker/heartbeat': {
        const { jobId, leaseToken, host } = heartbeatSchema.parse(body);
        await store.heartbeat(worker, jobId, leaseToken, host);
        return json(res, 200, { ok: true });
      }
      case '/api/worker/complete': return json(res, 200, await store.complete(worker, completeSchema.parse(body)));
      case '/api/worker/fail': {
        await store.fail(worker, failSchema.parse(body));
        // A block should reach the phone now, not at the next check.
        options.monitor?.check().catch(console.error);
        return json(res, 200, { ok: true });
      }
      default: throw new HttpError(404, 'Not found');
    }
  }

  /** Other websites cannot send this header without a CORS preflight, which is never granted. */
  function ownPage(req: IncomingMessage) {
    if (req.method !== 'POST' || req.headers['x-legion'] !== '1') throw new HttpError(403, 'Forbidden');
  }

  /** Who is asking. Behind a web server on this machine, that server says so. */
  function visitor(req: IncomingMessage): { address: string; forwarded: boolean } {
    const direct = req.socket.remoteAddress ?? '';
    const said = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)!.trim();
    return said && isPrivateAddress(direct) ? { address: said, forwarded: true } : { address: direct, forwarded: Boolean(said) };
  }

  const secure = (req: IncomingMessage) => req.headers['x-forwarded-proto'] === 'https';

  /** Without a password the dashboard answers private networks only, and nobody who comes through a web server. */
  async function viewerMustSignIn(req: IncomingMessage): Promise<boolean> {
    if (await options.auth?.hasPassword()) return !await options.auth!.signedIn(req.headers.cookie);
    const { address, forwarded } = visitor(req);
    if (!forwarded && isPrivateAddress(address)) return false;
    throw new HttpError(403, 'Set a password first: run "legion password" on the General');
  }

  async function rightPassword(auth: Auth, password: string, req: IncomingMessage, otherwise: string) {
    const { ok, wait } = await auth.check(password, visitor(req).address);
    if (ok) return;
    throw wait ? new HttpError(429, `Too many wrong passwords. Try again in ${wait} seconds.`) : new HttpError(403, otherwise);
  }

  async function login(req: IncomingMessage, res: ServerResponse) {
    ownPage(req);
    if (!options.auth) throw new HttpError(404, 'Not found');
    const { password } = z.object({ password: passwordSchema }).parse(await readJson(req));
    await rightPassword(options.auth, password, req, 'That password is not right');
    res.setHeader('set-cookie', await options.auth.open(secure(req)));
    json(res, 200, { ok: true });
  }

  function backups(): Backups {
    if (!options.backups) throw new HttpError(409, 'This hub cannot make backups');
    return options.backups;
  }

  async function backup() {
    const state = await backupState(store.pool);
    return state && { ...state, running: options.backups?.running ?? false };
  }

  /** What Backblaze says is meant for the person at the screen. */
  const explained = <T>(work: Promise<T>): Promise<T> => work.catch((error: Error) => { throw new HttpError(409, error.message); });

  function linking(): Links {
    if (!options.links) throw new HttpError(409, 'This hub cannot link VPSs');
    return options.links;
  }

  async function control(req: IncomingMessage, res: ServerResponse) {
    ownPage(req);
    const command = controlSchema.parse(await readJson(req));
    switch (command.action) {
      case 'worker-add': {
        if (await store.workerExists(command.name)) throw new HttpError(409, `${command.name} already exists`);
        return json(res, 200, { token: await store.addWorker(command.name, command.egress) });
      }
      case 'fleet': await store.setFleetPaused(command.paused); return json(res, 200, { ok: true });
      case 'town-size': await store.setSmallestTown(command.minPopulation); return json(res, 200, { ok: true });
      case 'town-size-preview': return json(res, 200, await reports.preview(command.minPopulation));
      case 'category-add': {
        const id = await store.addCategory(command.query, command.tier);
        if (!id) throw new HttpError(409, `"${command.query}" is already on the list`);
        return json(res, 200, { id });
      }
      case 'category-remove': {
        const row = await store.removeCategory(command.id);
        if (!row) throw new HttpError(409, 'It already has results. Switch it off instead, which keeps them.');
        return json(res, 200, { row });
      }
      case 'cluster-save': {
        const id = await store.saveCluster(command);
        if (!id) throw new HttpError(409, `Another cluster is called "${command.name}"`);
        return json(res, 200, { id });
      }
      case 'cluster-remove': {
        const removed = await store.removeCluster(command.id);
        if (!removed) throw new HttpError(409, 'This cluster is already gone');
        return json(res, 200, removed);
      }
      case 'fleet-schedule': await store.setFleetSchedule(command.schedule); return json(res, 200, { ok: true });
      case 'vps-check': return json(res, 200, linking().startCheck(command.target));
      case 'vps-setup': {
        const known = (await store.links()).some((l) => l.name === command.name);
        if (!known && await store.workerExists(command.name)) throw new HttpError(409, `${command.name} already serves in the fleet. Choose another name.`);
        return json(res, 200, linking().startSetup(command.name, command.target, command.hostKey));
      }
      case 'vps-repair': {
        const link = (await store.links()).find((l) => l.name === command.name)?.link;
        if (!link) throw new HttpError(409, `${command.name} was not set up by the General, so it cannot be repaired from here`);
        return json(res, 200, linking().startSetup(command.name, link, link.hostKey));
      }
      case 'plan-save': {
        const id = await store.savePlan(command);
        if (!id) throw new HttpError(409, `Another plan is called "${command.name}"`);
        return json(res, 200, { id });
      }
      case 'plan-remove': {
        const removed = await store.removePlan(command.id);
        if (!removed) throw new HttpError(409, 'This plan is already gone');
        return json(res, 200, removed);
      }
      case 'worker-remove': {
        const result = await (options.links ? options.links.remove(command.name, command.anyway) : store.removeWorker(command.name).then((removed) => ({ removed, cleaned: false, problem: undefined })));
        if (!result.removed && !result.problem) throw new HttpError(409, `${command.name} is not in the fleet`);
        return json(res, 200, result);
      }
      case 'password': {
        if (!options.auth) throw new HttpError(409, 'This hub has no passwords');
        if (await options.auth.hasPassword()) await rightPassword(options.auth, command.current, req, 'The current password is not right');
        await options.auth.setPassword(command.next);
        res.setHeader('set-cookie', await options.auth.open(secure(req)));
        return json(res, 200, { ok: true });
      }
      case 'backup-connect': {
        const bucket = await explained(backups().connect(command.keyId, command.key, command.bucket));
        backups().run().catch((error: Error) => console.error(`Backup failed: ${error.message}`));
        return json(res, 200, { bucket });
      }
      case 'backup-now': {
        if (!await backupState(store.pool)) throw new HttpError(409, 'Backups are not set up yet');
        backups().run().catch((error: Error) => console.error(`Backup failed: ${error.message}`));
        return json(res, 200, { ok: true });
      }
      case 'backup-disconnect': await backups().disconnect(); return json(res, 200, { ok: true });
      case 'notify': await store.setNotify(command.url); return json(res, 200, { ok: true });
      case 'notify-test': {
        let sent = false;
        try { sent = await sendToPhone(store.pool, 'Test: phone alerts from Legion are working.'); } catch (error) { throw new HttpError(502, `The test could not be sent: ${(error as Error).message}`); }
        if (!sent) throw new HttpError(409, 'Phone alerts are not set up yet');
        return json(res, 200, { ok: true });
      }
      default: if (!await change(command)) throw new HttpError(409, 'That did not change anything. It may already be done, or be out of range.');
    }
    json(res, 200, { ok: true });
  }

  function change(command: Exclude<z.infer<typeof controlSchema>, { action: 'worker-add' | 'fleet' | 'town-size' | 'town-size-preview' | 'category-add' | 'category-remove' | 'cluster-save' | 'cluster-remove' | 'plan-save' | 'plan-remove' | 'fleet-schedule' | 'vps-check' | 'vps-setup' | 'vps-repair' | 'worker-remove' | 'notify' | 'notify-test' | 'password' | 'backup-connect' | 'backup-now' | 'backup-disconnect' }>): Promise<boolean> {
    switch (command.action) {
      case 'worker': return store.setWorkerPaused(command.name, command.paused);
      case 'limit': return store.setLimit(command.egress, command.limit);
      case 'worker-restart': return store.requestRestart(command.name);
      case 'prioritize-country': return store.prioritizeCountry(command.name, command.on);
      case 'prioritize-town': return store.prioritizeTown(command.id, command.on);
      case 'skip-country': return store.skipCountry(command.name, command.on);
      case 'category-update': return store.updateCategory(command.id, command);
      case 'category-restore': return store.restoreCategory(command.row);
      case 'categories-enable': return store.enableCategories(command.on, command.off);
      case 'plan-restore': return store.restorePlan(command.plan, command.soldiers);
      case 'plan-give': return store.givePlans(command.gives).then(async (ok) => {
        if (ok && command.on.length + command.off.length) await store.enableCategories(command.on, command.off);
        return ok;
      });
      case 'alert-ack': return store.acknowledgeAlert(command.id);
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://hub');
    if (url.pathname === '/healthz') { await store.pool.query('select 1'); return json(res, 200, { ok: true }); }
    if (url.pathname.startsWith('/api/worker/')) return workerRoute(req, res, url.pathname);
    if (options.workersOnly) throw new HttpError(404, 'Not found');
    if (url.pathname === '/api/login') return login(req, res);
    if (url.pathname === '/api/logout') {
      ownPage(req);
      if (options.auth) res.setHeader('set-cookie', await options.auth.close(req.headers.cookie));
      return json(res, 200, { ok: true });
    }
    const signIn = await viewerMustSignIn(req);
    if (signIn && !PUBLIC_FILES.has(url.pathname) && url.pathname !== '/') throw new HttpError(401, 'Sign in first');
    if (url.pathname === '/api/status') {
      const status = await reports.status(options.monitor?.master ?? null);
      return json(res, 200, {
        ...status, hasPassword: Boolean(await options.auth?.hasPassword()), backup: await backup(), nextCallSign: nextCallSign(status.workers.map((w) => w.name)),
        workers: status.workers.map((w) => ({ ...w, ...rankOf(w.searches), tunnel: options.links?.tunnel(w.name) ?? null })),
      });
    }
    if (url.pathname === '/api/control') return control(req, res);
    if (url.pathname === '/api/countries') return json(res, 200, await reports.countries());
    if (url.pathname === '/api/link') return json(res, 200, { command: await linking().command(), callSigns: freeCallSigns(await store.workerNames()) });
    if (url.pathname === '/api/task') {
      const task = linking().task(url.searchParams.get('id') ?? '');
      if (!task) throw new HttpError(404, 'This task is gone, because the hub was restarted. Start again.');
      return json(res, 200, task);
    }
    if (url.pathname === '/api/coverage') return json(res, 200, await reports.coverage({ focus: url.searchParams.get('focus') || null, cluster: url.searchParams.get('cluster') || null, categories: url.searchParams.getAll('category'), on: url.searchParams.getAll('on') }));
    if (url.pathname === '/api/towns') {
      return json(res, 200, await reports.towns({
        country: url.searchParams.get('country') ?? undefined, search: url.searchParams.get('q')?.slice(0, 100),
        page: z.coerce.number().int().min(0).max(10_000).parse(url.searchParams.get('page') ?? 0),
      }));
    }
    if (url.pathname === '/api/days') return json(res, 200, await reports.days());
    if (url.pathname === '/api/data') return json(res, 200, await reports.data(dataFilter(url), z.coerce.number().int().min(0).max(1_000_000).parse(url.searchParams.get('page') ?? 0)));
    if (url.pathname === '/api/place') {
      const place = await reports.place(url.searchParams.get('id') ?? '');
      if (!place) throw new HttpError(404, 'This place is gone');
      return json(res, 200, place);
    }
    if (url.pathname === '/api/kinds') return json(res, 200, await reports.kinds());
    if (url.pathname === '/api/features') return json(res, 200, await reports.features(dataFilter(url).category));
    if (url.pathname === '/export.csv' || url.pathname === '/searches.csv') {
      const filter = dataFilter(url);
      const places = url.pathname === '/export.csv';
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${exportName(places ? 'places' : 'searches', filter)}"` });
      return pipeline(Readable.from(places ? exportCsv(store.pool, filter) : exportRuns(store.pool, filter)), res);
    }
    if (url.pathname === '/api/backups') return json(res, 200, await explained(backups().list()));
    const asset = assets.get(signIn && url.pathname === '/' ? '/login.html' : url.pathname);
    if (!asset) throw new HttpError(404, 'Not found');
    res.writeHead(200, {
      'content-type': asset.type, 'cache-control': url.pathname.startsWith('/flags/') ? 'max-age=604800' : 'no-cache', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; img-src 'self' data: https://*.googleusercontent.com https://*.ggpht.com https://streetviewpixels-pa.googleapis.com https://tile.openstreetmap.org; frame-ancestors 'none'",
    }).end(asset.body);
  }

  return createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof HttpError) return json(res, error.status, { error: error.message });
      if (error instanceof StaleLeaseError) return json(res, 409, { error: 'This job is no longer yours' });
      if (error instanceof z.ZodError) return json(res, 400, { error: z.prettifyError(error) });
      console.error(error);
      json(res, 500, { error: 'Internal error' });
    });
  });
}
