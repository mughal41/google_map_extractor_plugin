/** Password and backups, against a stand-in for Backblaze. Needs LEGION_TEST_DATABASE_URL (see store.test.ts), and pg_dump. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import type pg from 'pg';
import { AlertMonitor } from '../src/hub/alerts.ts';
import { Auth } from '../src/hub/auth.ts';
import { Backups, backupState, countryFolder } from '../src/hub/backup.ts';
import { createPool, migrate } from '../src/hub/db.ts';
import { createHub } from '../src/hub/server.ts';
import { Store } from '../src/hub/store.ts';

const url = process.env.LEGION_TEST_DATABASE_URL;
const SECRET = 'test-application-key';
const address = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

/** Behaves as the B2 documentation says, with a few troubles on request. */
function standIn() {
  const files = new Map<string, Buffer>();
  const trouble = { busy: 0, down: false, type: 'allPrivate', capabilities: ['listBuckets', 'listFiles', 'readFiles', 'writeFiles'] };
  const server = createServer((req, res) => void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const say = (status: number, value: object) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value)); };
    const path = req.url!;
    if (trouble.down) return say(403, { code: 'cap_exceeded', message: 'Storage cap exceeded' });
    if (path.endsWith('/b2_authorize_account')) {
      if (req.headers.authorization !== `Basic ${Buffer.from(`id:${SECRET}`).toString('base64')}`) return say(401, { code: 'unauthorized' });
      return say(200, { accountId: 'a', authorizationToken: 'account', apiInfo: { storageApi: { apiUrl: address(server), downloadUrl: address(server), allowed: { buckets: [{ id: 'b1', name: 'my-places' }], capabilities: trouble.capabilities, namePrefix: null } } } });
    }
    if (path === '/upload') {
      if (req.headers.authorization !== 'upload') return say(401, { code: 'bad_auth_token' });
      if (trouble.busy > 0) { trouble.busy -= 1; return say(503, { code: 'service_unavailable' }); }
      if (Number(req.headers['content-length']) !== body.length) return say(411, { code: 'length_required' });
      if (createHash('sha1').update(body).digest('hex') !== req.headers['x-bz-content-sha1']) return say(400, { code: 'bad_request' });
      files.set(decodeURIComponent(req.headers['x-bz-file-name'] as string), body);
      return say(200, {});
    }
    if (req.headers.authorization !== 'account') return say(401, { code: 'bad_auth_token' });
    if (path.endsWith('/b2_list_buckets')) return say(200, { buckets: [{ bucketId: 'b1', bucketName: 'my-places', bucketType: trouble.type }] });
    if (path.endsWith('/b2_get_upload_url')) return say(200, { uploadUrl: `${address(server)}/upload`, authorizationToken: 'upload' });
    if (path.endsWith('/b2_list_file_names')) {
      const { prefix, startFileName = '' } = JSON.parse(body.toString()) as { prefix: string; startFileName?: string };
      const all = [...files.keys()].filter((n) => n.startsWith(prefix) && n >= startFileName).sort();
      // One a page, to try the paging.
      return say(200, { files: all.slice(0, 1).map((n) => ({ fileName: n, contentLength: files.get(n)!.length, uploadTimestamp: Date.now(), action: 'upload' })), nextFileName: all[1] ?? null });
    }
    const file = files.get(decodeURIComponent(path.replace('/file/my-places/', '')));
    if (!file) return say(404, { code: 'not_found' });
    res.writeHead(200, { 'x-bz-content-sha1': createHash('sha1').update(file).digest('hex') }).end(file);
  })());
  return { server, files, trouble };
}

describe('password and backups', { skip: url ? false : 'LEGION_TEST_DATABASE_URL is not set' }, () => {
  let pool: pg.Pool;
  let store: Store;
  let state: string;
  let b2: ReturnType<typeof standIn>;
  let backups: Backups;
  const sql = (text: string, values: unknown[] = []) => pool.query(text, values);
  const add = async (id: string, country: string | null, day: string, categories: string[]) => {
    await sql(`insert into places (place_id, name, country_code, first_seen, last_seen, categories, lat, lng) values ($1, $1, $2, $3::date + interval '10 hours', now(), '{}', 1, 1)`, [id, country, day]);
    for (const c of categories) await sql('insert into place_categories values ($1, $2)', [id, c]);
  };

  before(() => { pool = createPool(url!); });
  after(() => pool.end());
  beforeEach(async () => {
    await sql('drop schema public cascade');
    await sql('create schema public');
    await migrate(pool);
    store = new Store(pool);
    state = await mkdtemp(join(tmpdir(), 'legion-test-'));
    b2 = standIn();
    await new Promise<void>((done) => b2.server.listen(0, '127.0.0.1', done));
    backups = new Backups(pool, url!, state, address(b2.server));
  });
  const tidy = async () => { b2.server.closeAllConnections(); b2.server.close(); await rm(state, { recursive: true, force: true }); };

  test('saves by year, month, day and country, each place once, and only what is new', async () => {
    try {
      await add('one', 'PK', '2026-12-27', ['hospitals', 'clinics']);
      await add('two', 'PK', '2026-12-27', ['hospitals']);
      await add('three', 'AE', '2026-12-26', ['hospitals']);
      await add('four', null, '2026-12-26', []);
      assert.equal(await backups.connect('id', SECRET, ''), 'my-places');
      b2.trouble.busy = 2;
      await backups.run();
      const places = [...b2.files.keys()].filter((n) => n.startsWith('places/')).sort();
      assert.deepEqual(places, ['places/2026/12/26/United Arab Emirates/hospitals.csv', 'places/2026/12/26/Unknown country/other.csv',
        'places/2026/12/27/Pakistan/clinics.csv', 'places/2026/12/27/Pakistan/hospitals.csv']);
      assert.match(b2.files.get('places/2026/12/27/Pakistan/clinics.csv')!.toString(), /^\ufeffplace_id.*\r\none,/);
      assert.equal(b2.files.get('places/2026/12/27/Pakistan/hospitals.csv')!.toString().trim().split('\r\n').length, 2);
      const [dump] = await backups.list();
      assert.match(dump!.name, /^database\/\d{4}\/\d\d\/\d\d\/legion\.dump$/);
      const after = (await backupState(pool))!;
      assert.equal(after.error, null);
      assert.equal(after.files, 5);

      b2.files.clear();
      await sql(`insert into places (place_id, name, country_code, categories, lat, lng) values ('new', 'new', 'PK', '{}', 1, 1)`);
      await backups.run();
      assert.equal([...b2.files.keys()].filter((n) => n.startsWith('places/')).length, 1, 'only today again');
    } finally { await tidy(); }
  });

  test('a restore brings everything back, and never runs next to a hub', async () => {
    try {
      await add('one', 'PK', '2026-12-27', ['hospitals']);
      await store.addWorker('a', 'ip');
      const auth = new Auth(pool);
      await auth.setPassword('a long password');
      await auth.open(false);
      await backups.connect('id', SECRET, '');
      await backups.run();
      const key = await stat(join(state, 'backblaze.json'));
      assert.equal(key.mode & 0o777, 0o600);
      assert.ok(!JSON.stringify((await sql('select * from settings')).rows).includes(SECRET), 'the key is not in the database');
      await sql('delete from places');
      await sql('delete from workers');
      const hub = createPool(url!);
      await hub.query('select 1');
      await assert.rejects(backups.restore(), /Stop it first/);
      await hub.end();
      const other = createPool(url!);
      await pool.end();
      pool = other;
      const again = new Backups(pool, url!, state, address(b2.server));
      await assert.rejects(again.restore('2020-01-01'), /no backup of/);
      assert.match(await again.restore(), /legion\.dump$/);
      assert.equal((await sql('select 1 from places')).rowCount, 1);
      assert.equal((await sql('select 1 from place_categories')).rowCount, 1);
      assert.equal((await sql('select 1 from workers')).rowCount, 1);
      assert.equal((await sql('select 1 from sessions')).rowCount, 0, 'nobody is signed in by a backup');
      await migrate(pool);
    } finally { await tidy(); }
  });

  test('restores a General whose constraints have other names, and changes nothing when it fails', async () => {
    const restore = async () => {
      await pool.end();
      pool = createPool(url!);
      return new Backups(pool, url!, state, address(b2.server)).restore();
    };
    const ids = async () => (await sql('select place_id from places')).rows.map((r) => r.place_id);
    try {
      await add('one', 'PK', '2026-12-27', ['hospitals']);
      await backups.connect('id', SECRET, '');
      await sql('alter table jobs rename constraint jobs_worker_fkey to jobs_worker_fkey1');
      // The restore fails on this one for as long as it is here too, after the tables are gone.
      await sql('create schema in_the_way');
      await backups.run();
      await sql('alter table jobs rename constraint jobs_worker_fkey1 to jobs_worker_fkey');
      await sql('delete from places');
      await add('two', 'PK', '2026-12-27', ['hospitals']);
      await assert.rejects(restore(), /in_the_way/);
      assert.deepEqual(await ids(), ['two']);
      await sql('drop schema in_the_way');
      await restore();
      assert.deepEqual(await ids(), ['one']);
      await migrate(pool);
    } finally {
      await sql('drop schema if exists in_the_way');
      await tidy();
    }
  });

  test('refuses a wrong key, a public bucket and a key that cannot write', async () => {
    try {
      await assert.rejects(backups.connect('id', 'wrong', ''), /does not accept this key/);
      await assert.rejects(backups.connect('id', SECRET, 'other'), /does not open a bucket called "other"/);
      b2.trouble.type = 'allPublic';
      await assert.rejects(backups.connect('id', SECRET, ''), /Anyone can read/);
      b2.trouble.type = 'allPrivate';
      b2.trouble.capabilities = ['listFiles'];
      await assert.rejects(backups.connect('id', SECRET, ''), /Read and Write/);
      assert.equal(await backupState(pool), null);
      await assert.rejects(readFile(join(state, 'backblaze.json')));
    } finally { await tidy(); }
  });

  test('runs once a night, and a failure raises an alert and is tried again after an hour', async () => {
    try {
      await backups.connect('id', SECRET, '');
      await backups.tick();
      const first = (await backupState(pool))!;
      assert.ok(first.okAt);
      await backups.tick();
      assert.equal((await backupState(pool))!.okAt, first.okAt, 'not twice');
      const { rows: [next] } = await sql(`select current_date + 1 + interval '10 minutes' as early, current_date + 1 + interval '30 minutes' as late, current_date + 1 + interval '40 minutes' as soon, current_date + 1 + interval '49 hours' as hour`);
      b2.files.clear();
      await backups.tick(next.early);
      assert.equal(b2.files.size, 0);
      b2.trouble.down = true;
      const night = new Backups(pool, url!, state, address(b2.server));
      await night.tick(next.late);
      assert.match((await backupState(pool))!.error!, /Storage cap exceeded/);
      const monitor = new AlertMonitor(pool, async () => undefined);
      await monitor.check();
      assert.equal((await sql(`select 1 from alerts where key = 'backup' and resolved_at is null`)).rowCount, 1);
      b2.trouble.down = false;
      await night.tick(new Date());
      assert.ok((await backupState(pool))!.error, 'waits an hour');
      await night.tick(next.hour);
      assert.equal((await backupState(pool))!.error, null);
      await monitor.check();
      assert.equal((await sql(`select 1 from alerts where key = 'backup' and resolved_at is null`)).rowCount, 0);
    } finally { await tidy(); }
  });

  test('the dashboard asks for the password, and slows down guessing', async () => {
    const auth = new Auth(pool);
    const hub = createHub(store, { auth, backups });
    await new Promise<void>((done) => hub.listen(0, '127.0.0.1', done));
    const base = address(hub);
    const post = (path: string, body: object, cookie = '') => fetch(base + path, { method: 'POST', headers: { 'x-legion': '1', cookie }, body: JSON.stringify(body) });
    const cookieOf = (r: Response) => r.headers.get('set-cookie')!.split(';')[0]!;
    try {
      assert.equal((await fetch(`${base}/api/status`)).status, 200, 'open on a private network until there is a password');
      const outside = (from: string) => ({ headers: { 'x-forwarded-for': from, 'x-forwarded-proto': 'https' } });
      for (const from of ['203.0.113.7', '127.0.0.1']) assert.equal((await fetch(`${base}/api/status`, outside(from))).status, 403, 'never open through a web server without a password');
      assert.equal((await post('/api/control', { action: 'password', next: 'short' })).status, 400);
      const set = await post('/api/control', { action: 'password', next: 'correct horse battery' });
      assert.match(set.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
      const first = cookieOf(set);
      for (const path of ['/api/status', '/export.csv', '/app.js', '/api/countries']) assert.equal((await fetch(base + path)).status, 401, path);
      assert.equal((await post('/api/control', { action: 'fleet', paused: true })).status, 401);
      assert.match(await (await fetch(base)).text(), /Sign in to Legion/);
      assert.equal((await fetch(`${base}/api/status`, { headers: { cookie: first } })).status, 200);
      assert.equal((await fetch(`${base}/api/status`, { headers: { cookie: 'legion_session=made-up' } })).status, 401);
      assert.equal((await fetch(`${base}/api/login`, { method: 'POST', body: '{"password":"correct horse battery"}' })).status, 403, 'other websites cannot sign in');

      const second = cookieOf(await post('/api/login', { password: 'correct horse battery' }));
      assert.equal((await post('/api/control', { action: 'password', current: 'nope', next: 'another long one' }, second)).status, 403);
      assert.equal((await post('/api/control', { action: 'password', current: 'correct horse battery', next: 'another long one' }, second)).status, 200);
      assert.equal((await fetch(`${base}/api/status`, { headers: { cookie: first } })).status, 401, 'other browsers are signed out');
      const third = cookieOf(await post('/api/login', { password: 'another long one' }));
      await post('/api/logout', {}, third);
      assert.equal((await fetch(`${base}/api/status`, { headers: { cookie: third } })).status, 401);

      const answers = await Promise.all(Array.from({ length: 9 }, () => post('/api/login', { password: 'guess' })));
      assert.ok(answers.filter((r) => r.status === 403).length <= 5);
      assert.equal((await post('/api/login', { password: 'another long one' })).status, 429, 'has to wait, even with the right one');
      const elsewhere = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'x-legion': '1', ...outside('203.0.113.9').headers }, body: JSON.stringify({ password: 'another long one' }) });
      assert.equal(elsewhere.status, 200, 'somebody guessing does not lock out others');
      assert.match(elsewhere.headers.get('set-cookie')!, /; Secure$/);
      assert.equal((await fetch(`${base}/api/worker/claim`, { method: 'POST', body: '{}' })).status, 401, 'soldiers use their own tokens');
    } finally { hub.closeAllConnections(); hub.close(); await tidy(); }
  });

  test('folder names are countries in English', async () => {
    assert.equal(countryFolder('PK'), 'Pakistan');
    assert.equal(countryFolder(null), 'Unknown country');
    await tidy();
  });
});
