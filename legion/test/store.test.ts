/** Needs a throwaway PostgreSQL database: its public schema is dropped. Set LEGION_TEST_DATABASE_URL. */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import type pg from 'pg';
import { createPool, migrate } from '../src/hub/db.ts';
import { AlertMonitor } from '../src/hub/alerts.ts';
import { exportCsv, exportRuns, Reports } from '../src/hub/reports.ts';
import { StaleLeaseError, Store, type Worker } from '../src/hub/store.ts';
import { planWorld } from '../src/plan/cities.ts';
import type { Host, Job, Place } from '../src/protocol.ts';

const url = process.env.LEGION_TEST_DATABASE_URL;

const place = (n: number, extra: Partial<Place> = {}): Place => ({
  placeId: `ChIJtest_place_${String(n).padStart(4, '0')}`, cid: null, name: `Place ${n}`, categories: ['Pharmacy'], address: null, street: null,
  city: 'Lahore', postalCode: null, countryCode: 'PK', lat: 31.5, lng: 74.3, phone: null, website: null, rating: null, reviewCount: null,
  hours: null, timezone: null, imageUrl: null, amenities: null, closed: null, extra: null, ...extra,
});

const city = (name: string, population: number, lat: number, lng: number) => ({ name, state: '', population, lat, lng });
const world = () => planWorld({
  Oman: [city('Muscat', 800_000, 23.58, 58.4)],
  Pakistan: [city('Lahore', 13_000_000, 31.55, 74.35), city('Quetta', 900_000, 30.18, 67.0), city('Lahore Cantonment', 1000, 31.55, 74.36), city('Hamlet', 600, 28.0, 65.0)],
  'United Arab Emirates': [city('Dubai', 3_000_000, 25.2, 55.27)],
});

const healthy: Host = {
  load: 1, memoryUsedMb: 400, memoryTotalMb: 1024, serviceUsedMb: 300, serviceLimitMb: 900, swapUsedMb: 0, swapTotalMb: 1024,
  diskUsedMb: 1000, diskTotalMb: 20_000, lastCleanupAt: new Date().toISOString(), lastMemoryKillAt: null, network: null,
};

describe('store', { skip: url ? false : 'LEGION_TEST_DATABASE_URL is not set' }, () => {
  let pool: pg.Pool;
  let store: Store;
  let reports: Reports;
  let monitor: AlertMonitor;
  let sent: string[];
  const sql = (text: string, values: unknown[] = []) => pool.query(text, values);
  const worker = async (name: string, egress = name): Promise<Worker> => (await store.authenticate(await store.addWorker(name, egress)))!;
  const cooled = () => sql('update egress set next_allowed_at = now()');
  const claim = async (w: Worker): Promise<Job> => {
    await cooled();
    const { job, reason } = await store.claim(w, healthy);
    assert.ok(job, `expected a job, got ${reason}`);
    return job;
  };
  const finish = (w: Worker, job: Job, places: Place[], saturated = false) =>
    store.complete(w, { jobId: job.id, leaseToken: job.leaseToken, pages: 1, saturated, places });

  before(() => { pool = createPool(url!); });
  after(() => pool.end());
  beforeEach(async () => {
    await sql('drop schema public cascade');
    await sql('create schema public');
    await migrate(pool);
    store = new Store(pool);
    await store.loadWorld(world);
    reports = new Reports(pool);
    sent = [];
    monitor = new AlertMonitor(pool, async (message) => { sent.push(message); });
  });

  const town = async (name: string) => (await reports.towns({ search: name })).towns.find((t) => t.name === name)!;
  const country = async (name: string) => (await reports.countries()).find((c) => c.name === name)!;
  /** Marks every search of a job's town as done, for all categories in the same group. */
  const finishArea = async (job: Job) => {
    const values = [job.id];
    await sql(`insert into jobs (area_id, category, query, z, x, y)
               select a.id, c.id, c.query, 11, a.tiles[i], a.tiles[i + 1] from jobs j join areas a on a.id = j.area_id join categories k on k.id = j.category
               join categories c on c.tier = k.tier and c.enabled, generate_series(1, cardinality(a.tiles), 2) i where j.id = $1 on conflict do nothing`, values);
    await sql(`insert into units (area_id, category, finished) select distinct area_id, category, true from jobs where area_id = (select area_id from jobs where id = $1)
               on conflict (area_id, category) do update set finished = true`, values);
    await sql(`update jobs set status = 'done', finished_at = now() where area_id = (select area_id from jobs where id = $1)`, values);
  };

  test('installing again ends a pause for the cookie page, but not one by a person', async () => {
    const [a] = [await worker('a'), await worker('b')];
    await store.fail(a, { jobId: (await claim(a)).id, leaseToken: (await sql(`select lease_token from jobs where worker = 'a'`)).rows[0].lease_token, code: 'CONSENT_REQUIRED', message: 'x' });
    await store.setWorkerPaused('b', true);
    const paused = async () => (await sql('select paused, pause_reason from workers order by name')).rows;
    assert.deepEqual(await paused(), [{ paused: true, pause_reason: 'consent' }, { paused: true, pause_reason: null }]);
    await store.addWorker('a', 'a');
    await store.addWorker('b', 'b');
    assert.deepEqual(await paused(), [{ paused: false, pause_reason: null }, { paused: true, pause_reason: null }]);
  });

  test('places read from the list on screen fill gaps and never replace a full reply', async () => {
    const w = await worker('w', 'ip-1');
    const full = place(1, { address: '1 Mall Rd, Lahore, 54000, Pakistan', categories: ['Pharmacy', 'Store'], hours: { monday: ['9 AM–5 PM'] }, rating: 4 });
    await finish(w, await claim(w), [full]);
    const listed = (n: number, more: Partial<Place> = {}) => place(n, { brief: true, city: null, countryCode: null, lat: 31.55, lng: 74.35, address: '1 Mall Rd', phone: '+92 42 1', rating: 4.5, ...more });
    assert.equal((await finish(w, await claim(w), [listed(1, { categories: ['Drug store'], closed: 'temporarily' }), listed(2)])).added, 1);
    const { rows } = await sql('select * from places order by place_id');
    assert.deepEqual([rows[0].address, rows[0].categories, rows[0].phone, rows[0].rating, rows[0].closed, rows[0].hours], [full.address, full.categories, '+92 42 1', 4.5, 'temporarily', full.hours]);
    assert.deepEqual([rows[1].city, rows[1].country_code, rows[1].found_by], ['Lahore', 'PK', 'w']);
    // A full reply later replaces what the list said.
    await finish(w, await claim(w), [place(2, { address: '2 Mall Rd, Lahore', website: 'https://x.example' })]);
    assert.equal((await sql('select address from places order by place_id')).rows[1].address, '2 Mall Rd, Lahore');
  });

  test('every country and town is there, in order, before any search exists', async () => {
    assert.deepEqual((await reports.countries()).map((c) => c.name), ['Pakistan', 'United Arab Emirates', 'Oman']);
    assert.equal((await sql('select count(*) as n from jobs')).rows[0].n, 0);
    const lahore = await town('Lahore');
    assert.ok(lahore.searches > 0 && lahore.searches % 9 === 0, 'nine essentials on each tile');
    assert.equal((await town('Lahore Cantonment')).within, 'Lahore');
    assert.equal((await country('Pakistan')).searches, lahore.searches + (await town('Quetta')).searches + (await town('Hamlet')).searches);
    await store.loadWorld(world);
    assert.equal((await reports.towns({})).total, 6, 'loading twice changes nothing');
  });

  test('the fleet moves on by itself: largest town first, then the next town, then the next country', async () => {
    const a = await worker('a');
    const visited: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const job = await claim(a);
      visited.push(job.city);
      await finishArea(job);
    }
    assert.deepEqual(visited, ['Lahore', 'Quetta', 'Hamlet', 'Dubai', 'Muscat']);
    await cooled();
    assert.equal((await store.claim(a, healthy)).reason, 'no_jobs');
    assert.equal((await country('Pakistan')).done, (await country('Pakistan')).searches);
  });

  test('after a stop the fleet goes on where it was: nothing twice, and the plan shown is the plan followed', async () => {
    const w = await worker('w1');
    await sql('update egress set daily_limit = 500, max_limit = 500');
    const seen = new Set<string>();
    for (let i = 0; i < 60; i += 1) {
      // A new day, with everything started afresh.
      if (i % 10 === 9) { store = new Store(pool); reports = new Reports(pool); await store.loadWorld(world); }
      const { coming } = await reports.coverage();
      const job = await claim(w);
      assert.deepEqual([coming[0]!.town, coming[0]!.category], [job.city, job.query]);
      const key = `${job.category} ${job.tile.z}/${job.tile.x}/${job.tile.y}`;
      assert.ok(!seen.has(key), `${key} was searched twice`);
      seen.add(key);
      await finish(w, job, [], i % 7 === 0);
    }
  });

  test('prioritizing a country or a town moves it to the front, and undoing moves it back', async () => {
    const a = await worker('a');
    assert.equal((await claim(a)).city, 'Lahore');
    await store.prioritizeCountry('Oman', true);
    assert.equal((await claim(a)).city, 'Muscat');
    await store.prioritizeTown((await town('Hamlet')).id, true);
    assert.equal((await claim(a)).city, 'Hamlet', 'a town beats a country');
    assert.equal((await reports.status()).current?.name, 'Hamlet');
    await store.prioritizeTown((await town('Lahore Cantonment')).id, true);
    assert.equal((await claim(a)).city, 'Lahore', 'it is collected together with Lahore');
    await store.prioritizeTown((await town('Hamlet')).id, false);
    await store.prioritizeTown((await town('Lahore')).id, false);
    await store.prioritizeCountry('Oman', false);
    assert.equal((await claim(a)).city, 'Lahore');
    assert.equal(await store.prioritizeCountry('Atlantis', true), false);
  });

  test('skipped countries are passed over', async () => {
    const a = await worker('a');
    await store.skipCountry('Pakistan', true);
    assert.equal((await claim(a)).city, 'Dubai');
    assert.equal((await reports.countries()).at(-1)!.name, 'Pakistan');
    await store.prioritizeCountry('Pakistan', true);
    assert.equal((await country('Pakistan')).skipped, false, 'prioritizing brings it back');
  });

  test('choosing more groups or larger towns changes the plan; in each town essentials come first', async () => {
    const a = await worker('a');
    const before = await country('Pakistan');
    await store.setSmallestTown(5000);
    for (const c of (await reports.categories()).filter((x) => x.tier === 2)) await store.updateCategory(c.id, { enabled: true });
    const after = await country('Pakistan');
    assert.equal(after.towns, 2);
    assert.ok(after.searches > before.searches);
    const first = await claim(a);
    assert.deepEqual([first.city, first.query], ['Lahore', 'hospitals']);
    await finishArea(first);
    const second = await claim(a);
    assert.deepEqual([second.city, second.query], ['Lahore', 'restaurants']);
  });

  test('a category switched on later is collected in the current town, before the next town starts', async () => {
    const a = await worker('a');
    await finishArea(await claim(a));
    const next = await claim(a);
    assert.equal(next.city, 'Quetta');
    await finish(a, next, []);
    await store.enableCategories(['restaurants', 'gyms'], []);
    const seen: string[] = [];
    for (let job = await claim(a); seen.length < 3; job = await claim(a)) { seen.push(`${job.city} ${job.query}`); await finishArea(job); }
    assert.deepEqual(seen.slice(0, 2), ['Lahore restaurants', 'Lahore gyms'], 'also in towns that were finished');
    assert.ok(seen[2]!.startsWith('Quetta'));
  });

  test('twenty workers claiming at once all get different jobs', async () => {
    const workers = await Promise.all(Array.from({ length: 20 }, (_, i) => worker(`w${i}`)));
    const claims = await Promise.all(workers.map((w) => store.claim(w, healthy)));
    assert.equal(new Set(claims.map((c) => c.job?.id)).size, 20);
  });

  test('workers behind one IP share its gap and its daily limit', async () => {
    const [a, b] = [await worker('a', 'home'), await worker('b', 'home')];
    const both = await Promise.all([store.claim(a, healthy), store.claim(b, healthy)]);
    assert.equal(both.filter((c) => c.job).length, 1);
    assert.equal(both.find((c) => !c.job)?.reason, 'cooling_down');
    await store.setLimit('home', 2);
    await cooled();
    const free = both[0]!.job ? b : a;
    assert.ok((await store.claim(free, healthy)).job);
    await cooled();
    assert.equal((await store.claim(free, healthy)).reason, 'limit_reached');
    await sql(`update egress set day = current_date - 1`);
    assert.ok((await store.claim(free, healthy)).job, 'a new day resets the count');
  });

  test('a dead worker’s job goes to another, and its late result is refused', async () => {
    const [a, b] = [await worker('a'), await worker('b')];
    const lost = await claim(a);
    await sql(`update jobs set lease_until = now() - interval '1 second' where id = $1`, [lost.id]);
    const again = await claim(b);
    assert.equal(again.id, lost.id);
    await assert.rejects(finish(a, lost, [place(1)]), StaleLeaseError);
    assert.equal((await finish(b, again, [place(1)])).added, 1);
  });

  test('a restarted worker gives its unfinished job back at once', async () => {
    const a = await worker('a');
    const first = await claim(a);
    assert.equal((await claim(a)).id, first.id);
  });

  test('one place found under two categories is one row that keeps known details', async () => {
    const a = await worker('a');
    const first = await claim(a);
    assert.equal((await finish(a, first, [place(1, { phone: '+92 1' }), place(1, { phone: '+92 1' }), place(2)])).added, 2);
    await sql(`update jobs set not_before = now() + interval '1 day' where category = $1`, [first.category]);
    const second = await claim(a);
    assert.notEqual(second.category, first.category);
    assert.equal((await finish(a, second, [place(1, { website: 'https://x.example' })])).added, 0);
    const { rows: [row] } = await sql(`select phone, website, (select count(*) from place_categories c where c.place_id = p.place_id) as n from places p where name = 'Place 1'`);
    assert.deepEqual(row, { phone: '+92 1', website: 'https://x.example', n: 2 });
  });

  test('a full tile is split into quarters', async () => {
    const a = await worker('a');
    const job = await claim(a);
    await finish(a, job, [place(1)], true);
    const { rows } = await sql('select count(*) as n from jobs where z = $1 and category = $2', [job.tile.z + 1, job.category]);
    assert.equal(rows[0].n, 4);
    const lahore = await town('Lahore');
    assert.deepEqual([lahore.done, lahore.searches % 9], [1, 4], 'progress counts the extra searches');
  });

  test('a block rests the IP and halves its limit; a second one pauses the fleet', async () => {
    const [a, b] = [await worker('a'), await worker('b')];
    const [jobA, jobB] = [await claim(a), await claim(b)];
    const blocked = (w: Worker, job: Job) => store.fail(w, { jobId: job.id, leaseToken: job.leaseToken, code: 'BLOCKED', message: 'x' });
    await blocked(a, jobA);
    await cooled();
    assert.equal((await store.claim(a, healthy)).reason, 'blocked');
    assert.equal((await sql(`select daily_limit from egress where key = 'a'`)).rows[0].daily_limit, 100);
    assert.equal((await sql('select status from jobs where id = $1', [jobA.id])).rows[0].status, 'pending');
    await blocked(b, jobB);
    assert.equal((await store.claim(b, healthy)).reason, 'fleet_paused');
    assert.match((await reports.status()).paused ?? '', /2 blocks/);
    await monitor.check();
    await monitor.check();
    assert.equal(sent.filter((m) => m.includes('CAPTCHA')).length, 2, 'one message for each IP, once');
    assert.equal(sent.filter((m) => m.includes('Fleet stopped')).length, 1);
    await store.setFleetPaused(false);
    await sql('update egress set blocked_until = null');
    await monitor.check();
    assert.equal((await reports.status()).alerts.filter((x) => !x.key.endsWith(':master')).length, 0, 'solved alerts close by themselves');
  });

  test('a clean week raises the limit 10%, never past the maximum', async () => {
    const a = await worker('a');
    await sql(`update egress set limit_raised_at = now() - interval '8 days'`);
    await claim(a);
    assert.equal((await sql('select daily_limit from egress')).rows[0].daily_limit, 220);
    await sql(`update egress set daily_limit = 499, limit_raised_at = now() - interval '8 days'`);
    await claim(a);
    assert.equal((await sql('select daily_limit from egress')).rows[0].daily_limit, 500);
  });

  test('a job that keeps failing is given up after five tries', async () => {
    const a = await worker('a');
    const first = await claim(a);
    for (let i = 0; ; i += 1) {
      const job = i ? await claim(a) : first;
      assert.equal(job.id, first.id);
      await store.fail(a, { jobId: job.id, leaseToken: job.leaseToken, code: 'TIMEOUT', message: 'x' });
      await sql('update jobs set not_before = now()');
      if (i === 4) break;
    }
    assert.equal((await sql('select status from jobs where id = $1', [first.id])).rows[0].status, 'failed');
    assert.equal(await store.retryFailed(), 0);
    await sql(`update jobs set not_before = now() - interval '2 days' where id = $1`, [first.id]);
    assert.equal(await store.retryFailed(), 1, 'it gets another round a day later');
  });

  test('status and CSV export work on real rows', async () => {
    const a = await worker('a');
    await finish(a, await claim(a), [place(1), place(2, { name: 'Say "hi", ok' })]);
    const status = await reports.status();
    assert.equal(status.places.total, 2);
    assert.equal(status.workers[0]!.added, 2);
    let csv = '';
    for await (const chunk of exportCsv(pool, { country: 'PK' })) csv += chunk;
    assert.equal(csv.trim().split('\r\n').length, 3);
    assert.ok(csv.includes('"Say ""hi"", ok"'));
  });

  test('full memory, a missed cleanup and a dead VPS raise alerts and act on them', async () => {
    const a = await worker('a');
    const mine = async () => (await reports.status()).alerts.filter((x) => x.worker === 'a').map((x) => [x.key, x.level]).sort();
    await store.claim(a, { ...healthy, memoryUsedMb: 850 });
    await monitor.check();
    assert.deepEqual(await mine(), [['memory:a', 'warning']]);
    await cooled();
    assert.equal((await store.claim(a, { ...healthy, serviceUsedMb: 880, swapUsedMb: 900 })).reason, 'low_memory', 'no new search on a full machine');
    await monitor.check();
    assert.deepEqual(await mine(), [['memory:a', 'critical'], ['swap:a', 'critical']]);
    assert.equal(sent.filter((m) => m.startsWith('a: Memory')).length, 2, 'told again when it got worse');

    await store.claim(a, { ...healthy, lastCleanupAt: new Date(Date.now() - 3 * 3600_000).toISOString() });
    await monitor.check();
    assert.deepEqual(await mine(), [['cleanup:a', 'warning']]);
    assert.equal((await store.claim(a, healthy)).restart, true, 'the worker is told to restart');
    assert.equal((await store.claim(a, healthy)).restart, false, 'once');

    await sql(`insert into alerts (key, level, worker, title, response) values ('offline:a', 'critical', 'a', 'x', 'x')`);
    await sql(`update workers set last_seen = now() - interval '10 minutes'`);
    await monitor.check();
    assert.deepEqual(await mine(), [['offline:a', 'critical']]);
  });

  test('suggestions offer a higher limit, unless the IP was blocked lately', async () => {
    const a = await worker('a');
    await store.setLimit('a', 20);
    const ids = async () => (await reports.status()).suggestions.map((x) => x.id);
    assert.ok((await ids()).includes('limit-a'));
    const job = await claim(a);
    await store.fail(a, { jobId: job.id, leaseToken: job.leaseToken, code: 'BLOCKED', message: 'x' });
    assert.ok(!(await ids()).includes('limit-a'));
  });

  test('a new category is collected in towns that were already finished', async () => {
    const a = await worker('a');
    await finishArea(await claim(a));
    await sql(`update jobs set status = 'done', finished_at = now() where status = 'pending'`);
    const id = (await store.addCategory('yoga studios', 1))!;
    assert.equal(await store.addCategory('yoga studios', 2), null, 'the same search twice is refused');
    await store.prioritizeTown((await town('Lahore')).id, true);
    const seen: string[] = [];
    for (let i = 0; i < 9; i += 1) { const job = await claim(a); seen.push(job.category); await sql(`update jobs set status = 'done', finished_at = now() where area_id = (select area_id from jobs where id = $1) and category = $2`, [job.id, job.category]); }
    assert.ok(seen.includes(id), `expected ${id} among ${seen}`);
    const mine = (await reports.categories('Pakistan')).find((c) => c.id === id)!;
    assert.ok(mine.done > 0 && mine.here!.done > 0 && mine.done < mine.searches);
    assert.equal(await store.removeCategory(id), null, 'one with results stays');
    await store.updateCategory(id, { enabled: false });
    assert.notEqual((await claim(a)).category, id);
  });

  test('renaming and reordering categories changes the searches still to come', async () => {
    const a = await worker('a');
    assert.equal((await claim(a)).query, 'hospitals');
    await store.updateCategory('banks', { tier: 1, before: 'hospitals', query: 'bank branches' });
    assert.equal((await reports.categories())[0]!.id, 'banks');
    assert.equal((await claim(a)).query, 'bank branches');
    const spare = (await store.addCategory('Käse shops!', 4))!;
    assert.equal(spare, 'ka_se_shops');
    assert.ok(await store.removeCategory(spare));
  });

  test('a worker keeps its hours and does its own country first', async () => {
    const a = await worker('a');
    const again = async () => (await sql('select w.name, egress_key, paused, schedule, focus, cluster from workers w left join plans p on p.id = w.plan')).rows[0] as Worker;
    const today = new Date().getDay();
    await store.setFleetSchedule({ days: [(today + 3) % 7], from: 9, to: 17 });
    const claimed = await store.claim(a, healthy);
    assert.equal(claimed.reason, 'off_hours');
    const plan = (await store.savePlan({ name: 'Oman now', schedule: { days: [0, 1, 2, 3, 4, 5, 6], from: 0, to: 24 }, focus: 'Oman', cluster: null }))!;
    assert.ok(await store.givePlans([{ name: 'a', plan }]));
    assert.equal((await claim(await again())).country, 'Oman');
    assert.equal(await store.givePlans([{ name: 'a', plan: null }, { name: 'a', plan: 'missing' }]), false);
    await assert.rejects(store.savePlan({ name: 'Lost', schedule: null, focus: 'Atlantis', cluster: null }));
    assert.equal(await store.savePlan({ name: 'oman NOW', schedule: null, focus: null, cluster: null }), null, 'the name is taken');
    assert.equal((await again()).focus, 'Oman', 'all or none');
    const gone = (await store.removePlan(plan))!;
    assert.deepEqual([gone.soldiers, (await again()).focus], [['a'], null], 'back to the standard plan');
    assert.ok(await store.restorePlan(gone.plan, gone.soldiers));
    assert.equal((await again()).focus, 'Oman');
    assert.ok((await reports.status(null)).plans.some((p) => p.id === 'health' && p.ready));
  });

  test('a soldier with a cluster does it first everywhere, then helps with the rest, while others follow the plan', async () => {
    await worker('a');
    const b = await worker('b');
    await sql('update egress set daily_limit = 500, max_limit = 500');
    const cluster = (await store.saveCluster({ name: 'Money', categories: ['banks', 'atms'] }))!;
    const plan = (await store.savePlan({ name: 'Money in Oman', schedule: null, focus: 'Oman', cluster }))!;
    assert.ok(await store.givePlans([{ name: 'a', plan }]));
    const a = (await sql("select w.name, egress_key, paused, schedule, focus, cluster from workers w join plans p on p.id = w.plan where w.name = 'a'")).rows[0] as Worker;
    const done: string[] = [];
    for (let i = 0; i < 400 && done.at(-1) !== 'Oman hospitals'; i += 1) {
      const { coming } = await reports.coverage(a);
      const job = await claim(a);
      assert.deepEqual([coming[0]!.town, coming[0]!.category], [job.city, job.query], 'the plan shown is the plan followed');
      await finish(a, job, []);
      const step = `${job.country} ${job.category}`;
      if (done.at(-1) !== step) done.push(step);
    }
    assert.deepEqual(done, ['Oman banks', 'Oman atms', 'Oman hospitals']);
    assert.equal((await claim(b)).country, 'Pakistan');
    const own = (await store.savePlan({ name: 'Own mix', schedule: null, focus: null, cluster: null, categories: ['atms'] }))!;
    assert.ok(await store.givePlans([{ name: 'b', plan: own }]));
    const mixed = (await reports.status(null)).plans.find((p) => p.id === own)!;
    assert.deepEqual([mixed.cluster, mixed.categories], [null, ['atms']]);
    assert.equal((await reports.coverage({ categories: ['atms'] })).coming[0]!.category, 'atms');
    await assert.rejects(store.savePlan({ name: 'Lost too', schedule: null, focus: null, cluster: null, categories: ['nothing'] }));
    const removed = (await store.removePlan(own))!;
    assert.ok(await store.restorePlan(removed.plan, removed.soldiers));
    assert.deepEqual((await reports.status(null)).plans.find((p) => p.id === own)!.categories, ['atms']);
    await store.removeCluster(cluster);
    assert.equal((await claim(a)).country, 'Oman', 'a removed cluster is ignored');
  });

  test('workers that turn out to share an IP share one limit', async () => {
    const [a, b] = [await worker('a'), await worker('b')];
    const at = { ...healthy, network: { ip: '203.0.113.7', country: 'PK' } };
    assert.ok((await store.claim(a, at)).job);
    assert.equal((await store.claim(b, at)).reason, 'cooling_down');
    assert.equal(await store.egressOf('b'), 'a');
    assert.equal(await store.removeWorker('b'), true);

    const [c, d] = [await worker('c', 'home'), await worker('d', 'home')];
    await store.setLimit('home', 30);
    await store.claim(c, { ...healthy, network: { ip: '198.51.100.1', country: 'PK' } });
    await store.claim(d, { ...healthy, network: { ip: '198.51.100.2', country: 'PK' } });
    assert.equal(await store.egressOf('c'), 'home');
    assert.equal(await store.egressOf('d'), 'd', 'another IP means another limit');
    assert.equal((await sql(`select daily_limit from egress where key = 'd'`)).rows[0].daily_limit, 30, 'no freer than before');
  });

  test('keeps who found what on which day, also after a soldier leaves', async () => {
    const [a, b] = [await worker('a'), await worker('b')];
    await finish(a, await claim(a), [place(1, { phone: '+92 1' }), place(2)]);
    await sql(`update jobs set finished_at = now() - interval '1 day' where done_by = 'a'`);
    await sql(`update places set first_seen = now() - interval '1 day'`);
    // b sees place 2 again, which does not make it b's find.
    await finish(b, await claim(b), [place(2), place(3, { name: '50% off, "Lahore"' })]);
    const days = await reports.days();
    assert.deepEqual(days.map((d) => [d.searches, d.found, d.added, d.soldiers]), [[1, 2, 1, 1], [1, 2, 2, 1]]);
    const today = await reports.data({ day: days[0]!.day });
    assert.deepEqual(today.places.map((p) => [p.name, p.soldier]), [['50% off, "Lahore"', 'b']]);
    assert.deepEqual(today.soldiers.map((s) => [s.name, s.searches, s.found, s.added, s.phone]), [['b', 1, 2, 1, 0]]);
    assert.equal(today.hourly.reduce((n, h) => n + h.added, 0), 1);
    const before = await reports.data({ day: days[1]!.day });
    assert.deepEqual(before.soldiers.map((s) => [s.name, s.added, s.phone]), [['a', 2, 1]]);
    assert.equal((await reports.data({ search: '50% OFF' })).total, 1, 'a percent sign is not a wildcard');
    assert.equal((await reports.data({ search: '%' })).total, 1);

    await store.removeWorker('a');
    assert.equal((await reports.data({ worker: 'a' })).total, 2);
    const mix = (await store.saveCluster({ name: 'Mix', categories: ['pharmacies', 'hospitals'] }))!;
    assert.equal(await store.saveCluster({ name: 'mix', categories: ['banks'] }), null, 'one name, one cluster');
    assert.equal((await reports.clusters()).find((k) => k.id === mix)!.places, 3, 'a place in two categories counts once');
    assert.equal((await reports.data({ category: `cluster:${mix}` })).total, 3);
    await store.saveCluster({ id: mix, name: 'Money', categories: ['banks'] });
    assert.equal((await reports.data({ category: `cluster:${mix}` })).total, 0);
    assert.equal((await store.removeCluster(mix))?.id, mix);
    const read = async (rows: AsyncGenerator<string>) => { let text = ''; for await (const chunk of rows) text += chunk; return text.trim().split('\r\n'); };
    assert.equal((await read(exportCsv(pool, { worker: 'a' }))).length, 3);
    assert.equal((await read(exportCsv(pool, { day: days[0]!.day }))).length, 2);
    assert.equal((await read(exportCsv(pool))).length, 4);
    assert.equal((await read(exportRuns(pool, { day: days[1]!.day, worker: 'a' }))).length, 2);
    assert.equal((await read(exportRuns(pool))).length, 3);
  });

  test('undo brings a removed category back to its place, and details are kept and counted', async () => {
    const order = async () => (await reports.categories()).map((c) => `${c.id}:${c.enabled}`);
    const before = await order();
    const row = (await store.removeCategory('gyms'))!;
    assert.ok(!(await order()).some((c) => c.startsWith('gyms')));
    assert.equal(await store.restoreCategory(row), true);
    assert.deepEqual(await order(), before);
    assert.equal(await store.restoreCategory(row), false);
    assert.equal(await store.enableCategories(['gyms', 'hotels'], ['hospitals']), true);
    assert.deepEqual((await reports.categories()).filter((c) => ['gyms', 'hotels', 'hospitals'].includes(c.id)).map((c) => c.enabled), [false, true, true]);
    assert.equal(await store.enableCategories(['hospitals'], ['gyms', 'hotels']), true);
    assert.deepEqual(await order(), before);

    const w = await worker('w');
    await finish(w, await claim(w), [place(1, { amenities: { Accessibility: ['Wheelchair accessible entrance'] }, extra: { services: ['Delivery'], price: '$$' } }), place(2)]);
    await finish(w, await claim(w), [place(1, { extra: { price: '$$$' } })]);
    assert.deepEqual((await reports.place(place(1).placeId))!.extra, { services: ['Delivery'], price: '$$$' });
    const features = await reports.features();
    assert.deepEqual([features.total, features.services, features.price, features.busy], [2, 1, 1, 0]);
    assert.deepEqual(features.labels, [{ group: 'Accessibility', label: 'Wheelchair accessible entrance', places: 1 }]);
    assert.equal((await reports.data({ feature: 'Wheelchair accessible entrance' })).total, 1);
  });
});
