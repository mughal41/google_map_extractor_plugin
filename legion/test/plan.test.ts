import { cleanByHand, explain, targetSchema } from '../src/hub/links.ts';
import { dailyCapacity, isOpen, secondsUntilOpen } from '../src/plan/schedule.ts';
import { CALL_SIGNS, nextCallSign, rankOf } from '../src/plan/soldiers.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CATEGORIES } from '../src/plan/categories.ts';
import { planWorld } from '../src/plan/cities.ts';
import { BASE_ZOOM, childTiles, cityTiles, isTileFull, MAX_ZOOM, tileAt, tileCenter } from '../src/plan/tiles.ts';
import { advise } from '../src/hub/advice.ts';
import { csvCell } from '../src/hub/reports.ts';
import { THRESHOLDS, machineProblems } from '../src/hub/alerts.ts';
import { parseTable, serviceMemory } from '../src/host.ts';
import { needsCleanup } from '../src/worker/loop.ts';
import { isPrivateAddress } from '../src/hub/server.ts';
import { blockingReason } from '../src/worker/search.ts';

test('a tile contains its own centre, and splits into four quarters', () => {
  const tile = tileAt(31.5204, 74.3587, 12);
  const { lat, lng } = tileCenter(tile);
  assert.deepEqual(tileAt(lat, lng, 12), tile);
  const children = childTiles(tile);
  assert.equal(children.length, 4);
  for (const child of children) {
    const c = tileCenter(child);
    assert.deepEqual(tileAt(c.lat, c.lng, 12), tile);
  }
  assert.deepEqual(childTiles({ z: MAX_ZOOM, x: 0, y: 0 }), []);
});

test('bigger cities get more tiles, starting at the centre', () => {
  const lahore = { lat: 31.558, lng: 74.35071, population: 13_004_135 };
  const tiles = cityTiles(lahore);
  assert.deepEqual(tiles[0], tileAt(lahore.lat, lahore.lng, BASE_ZOOM));
  assert.ok(tiles.length > cityTiles({ ...lahore, population: 20_000 }).length);
});

test('a long list is full only while its places are local', () => {
  const tile = tileAt(31.52, 74.36, 11);
  const local = Array.from({ length: 120 }, () => tileCenter(tile));
  assert.equal(isTileFull(tile, local), true);
  assert.equal(isTileFull(tile, local.slice(0, 99)), false);
  assert.equal(isTileFull(tile, [...local.slice(0, 110), ...Array.from({ length: 10 }, () => ({ lat: 33.6, lng: 73.0 }))]), false);
});

test('category ids are unique', () => {
  assert.equal(new Set(CATEGORIES.map((c) => c.id)).size, CATEGORIES.length);
});

test('CSV cells are quoted and cannot become formulas', () => {
  assert.equal(csvCell('a "b", c'), '"a ""b"", c"');
  assert.equal(csvCell('=HYPERLINK(1)'), "'=HYPERLINK(1)");
  assert.equal(csvCell('+92 300 0000000'), '+92 300 0000000');
  assert.equal(csvCell('+1+cmd'), "'+1+cmd");
  assert.equal(csvCell(-12.5), '-12.5');
  assert.equal(csvCell(null), '');
});

test('only private addresses may open a dashboard without a password', () => {
  for (const ip of ['127.0.0.1', '::1', '::ffff:10.1.2.3', '100.100.0.1', 'fd42::1']) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '::ffff:203.0.113.5', '2001:db8::1', '']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('recognises Google’s block and consent pages', () => {
  assert.equal(blockingReason('https://www.google.com/sorry/index?continue=x'), 'BLOCKED');
  assert.equal(blockingReason('https://www.google.com/maps/search/x', 429), 'BLOCKED');
  assert.equal(blockingReason('https://consent.google.com/m?continue=x'), 'CONSENT_REQUIRED');
  assert.equal(blockingReason('https://www.google.com/maps/search/x'), null);
});

test('the whole world is planned, and no tile belongs to two towns', () => {
  const { countries, areas } = planWorld();
  assert.ok(countries.length > 240 && areas.length > 200_000);
  assert.deepEqual(countries.slice(0, 2), ['Pakistan', 'United Arab Emirates']);
  assert.equal(areas[0]!.name, 'Lahore, Punjab');
  const tiles = areas.flatMap((a) => a.tiles.flatMap((x, i) => (i % 2 ? [] : [`${x}/${a.tiles[i + 1]}`])));
  assert.equal(new Set(tiles).size, tiles.length);
  for (const a of areas) assert.equal(a.within === null, a.tiles.length > 0);
  assert.ok(areas.every((a) => a.within === null || areas[a.within - 1]!.tiles.length > 0));
});

const host = {
  load: 1, memoryUsedMb: 400, memoryTotalMb: 1024, serviceUsedMb: 300, serviceLimitMb: 900, swapUsedMb: 0, swapTotalMb: 1024,
  diskUsedMb: 1, diskTotalMb: 100, lastCleanupAt: null, lastMemoryKillAt: null, network: null,
};
const codes = (h: object, open: string[] = []) => machineProblems({ name: 'v', host: { ...host, ...h }, online: true, isMaster: false }, new Set(open)).map((p) => p.key.split(':')[0]);

test('each health rule fires on its own problem and stays quiet otherwise', () => {
  assert.deepEqual(codes({}), []);
  assert.deepEqual(codes({ serviceUsedMb: 760 }), ['memory'], 'the service limit counts too');
  assert.deepEqual(codes({ swapUsedMb: 520 }), ['swap']);
  assert.deepEqual(codes({ swapTotalMb: 0 }), [], 'no swap is not full swap');
  assert.deepEqual(codes({ diskUsedMb: 90 }), ['disk']);
  assert.deepEqual(codes({ memoryTotalMb: 512, memoryUsedMb: 100 }), ['small-memory']);
  assert.deepEqual(codes({ lastMemoryKillAt: new Date().toISOString() }), ['memory-kill']);
  assert.deepEqual(codes({ lastCleanupAt: new Date(Date.now() - (THRESHOLDS.cleanupHours + 1) * 3600_000).toISOString() }), ['cleanup']);
  const almost = { memoryUsedMb: 790 };
  assert.deepEqual([codes(almost), codes(almost, ['memory:v'])], [[], ['memory']], 'an open alert does not flicker');
});

test('the worker cleans up hourly, and sooner under pressure', () => {
  assert.equal(needsCleanup(host, 1000), false);
  assert.equal(needsCleanup(host, 3600_000), true);
  assert.equal(needsCleanup({ ...host, memoryUsedMb: 900 }, 60_000), false, 'not over and over');
  assert.equal(needsCleanup({ ...host, memoryUsedMb: 900 }, 600_000), true);
});

test('service memory leaves out the file cache', () => {
  assert.deepEqual(serviceMemory('1000\n', 'anon 300\ninactive_file 500\nactive_file 100\n', '900\n'), { used: 400, limit: 900 });
  assert.deepEqual(serviceMemory('', '', ''), { used: null, limit: null });
  assert.equal(serviceMemory('10', '', 'max\n').limit, null);
  assert.equal(parseTable('MemTotal:       1048576 kB\n').get('MemTotal'), 1048576);
});

test('working hours can cross midnight and say when they start again', () => {
  const night = { days: [1], from: 22, to: 6 }; // Monday night
  const at = (day: number, hour: number) => new Date(2026, 5, day, hour, 30); // 1 June 2026 is a Monday
  assert.deepEqual([at(1, 21), at(1, 23), at(2, 5), at(2, 6), at(2, 23)].map((d) => isOpen(night, d)), [false, true, true, false, false]);
  assert.equal(secondsUntilOpen(night, at(1, 21)), 1800);
  assert.equal(dailyCapacity(200, { days: [1], from: 9, to: 10 }, 75), 48 / 7);
});

test('call signs are unique, and ranks grow with searches', () => {
  assert.equal(nextCallSign(['maverick', 'Viper']), 'Ghost');
  assert.equal(nextCallSign(CALL_SIGNS), 'Maverick-2');
  assert.deepEqual([rankOf(0).rank, rankOf(12).rank, rankOf(60_000).rank], ['Recruit', 'Private', 'Commander']);
});

test('an SSH refusal is explained, and odd addresses are refused', () => {
  assert.match(explain('root@1.2.3.4: Permission denied (publickey).'), /command from step 2/);
  for (const address of ['-oProxyCommand=x', 'a b', '', '1.2.3', 'x;reboot']) assert.equal(targetSchema.safeParse({ address }).success, false, address);
  assert.deepEqual(targetSchema.parse({ address: '203.0.113.7' }), { address: '203.0.113.7', port: 22, user: 'root', container: true });
  for (const address of ['203.0.113.7', 'vps1.example.com', '2001:db8::1']) assert.equal(targetSchema.safeParse({ address }).success, true, address);
});

test('the cleaning to paste by hand suits how the worker was installed', () => {
  assert.match(cleanByHand({ container: true }), /^sudo \/snap\/bin\/lxc delete --force legion-worker\n/);
  const direct = cleanByHand({});
  assert.doesNotMatch(direct, /lxc/);
  assert.match(direct, /90-legion$/);
  assert.equal(direct.split("'").length, 5, 'a quote inside the script would end it early');
});

test('advice names the soldier that needs help, and why', () => {
  const host = { load: 40, memoryUsedMb: 300, memoryTotalMb: 1000, serviceUsedMb: null, serviceLimitMb: null, swapUsedMb: 0, swapTotalMb: 0, diskUsedMb: 1, diskTotalMb: 100, lastCleanupAt: null, lastMemoryKillAt: null, network: null };
  const w = (name: string, extra = {}) => ({ name, egress: name, online: true, paused: false, lastSeen: new Date(), host, schedule: null, link: null, searches: 100, dayDone: 50, dayFailed: 0, sinceFailure: 0, weekDone: 100, weekAdded: 2000, ...extra });
  const ip = (key: string, extra = {}) => ({ key, address: `ip-${key}`, limit: 200, used: 0, blockedUntil: null, yesterday: null, ...extra });
  const soldiers = [
    w('good'), w('full', { host: { ...host, memoryUsedMb: 950 } }), w('disk', { host: { ...host, diskUsedMb: 97 } }), w('off', { online: false, link: {} }), w('fails', { dayDone: 6, dayFailed: 4 }),
    w('better', { dayDone: 8, dayFailed: 4, sinceFailure: 6 }), w('short', { schedule: { days: [1], from: 9, to: 12 } }), w('slow'), w('blocked'), w('second', { egress: 'good', searches: 3 }), w('fresh', { searches: 1, dayDone: 1 }), w('never', { lastSeen: null, online: false }),
  ];
  const advice = advise(soldiers, [...soldiers.filter((s) => s.name !== 'second').map((s) => ip(s.name, s.name === 'slow' ? { yesterday: 40 } : s.name === 'blocked' ? { blockedUntil: new Date() } : {}))], null, 75);
  assert.deepEqual(Object.fromEntries([...advice].map(([name, a]) => [name, a.verdict])), {
    good: 'good', full: 'burdened', disk: 'burdened', off: 'lacking', fails: 'lacking', better: 'good', short: 'lacking', slow: 'lacking', blocked: 'resting', second: 'spare', fresh: 'new', never: 'new' });
  assert.match(advice.get('second')!.detail, /same IP as good \(ip-good\)/);
  assert.equal(advice.get('disk')!.button, null, 'a restart does not free a full disk');
});
