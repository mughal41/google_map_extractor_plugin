/** Files of the old extractor. The last tests need LEGION_TEST_DATABASE_URL (see store.test.ts). */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type pg from 'pg';
import { createPool, migrate } from '../src/hub/db.ts';
import { foundUnder, importPlaces, readOldPlaces } from '../src/hub/import.ts';
import { townAt } from '../src/plan/towns.ts';
import { Reports } from '../src/hub/reports.ts';
import { Store } from '../src/hub/store.ts';
import { CATEGORIES } from '../src/plan/categories.ts';
import { planWorld } from '../src/plan/cities.ts';

const HEAD = 'g_place_id,g_cid,g_name,g_category,g_neighborhood,g_phone,g_image_url,g_lat,g_lng,g_rating,g_permanently_closed,g_additional_info,verified_at';
const info = (o: object) => `"${JSON.stringify(o).replaceAll('"', '""')}"`;
const row = (id: string, o: Record<string, string> = {}) => [id, '"=""164""\"', o.name ?? 'CVS', o.category ?? 'Pharmacy', o.street ?? '', o.phone ?? '', o.image ?? '',
  o.lat ?? '31.52', o.lng ?? '74.35', o.rating ?? '', o.closed ?? '', o.info ?? '', o.at ?? '2026-09-02T05:00:00.000Z'].join(',');
const file = (...rows: string[]) => `\uFEFF${[HEAD, ...rows].join('\r\n')}\r\n`;
const A = 'ChIJaaaaaaaaaaaa';
const B = 'ChIJbbbbbbbbbbbb';

test('details hidden in other columns are found', () => {
  const { places: [p] } = readOldPlaces(file(row(A, {
    name: '"Smith, ""Joe"""', street: '1 Mall Rd', image: 'https://ssl.gstatic.com/local/default_user.png',
    info: info({ accessibility: ['Rs 1 to Rs 1,000', 'Wheelchair accessible entrance', 'No wheelchair accessible entrance'], current_status: 'Closed · Opens 9 AM +1 516-599-0490 ext. 3', review_count: 33 }),
  })));
  assert.equal(p!.name, 'Smith, "Joe"');
  assert.equal(p!.cid, '164');
  assert.equal(p!.phone, '+1 516-599-0490 ext. 3');
  assert.equal(p!.address, '1 Mall Rd');
  assert.deepEqual([p!.city, p!.countryCode, p!.reviewCount, p!.imageUrl], ['Lahore', 'PK', 33, null]);
  assert.deepEqual(p!.amenities, { Accessibility: ['Wheelchair accessible entrance'] });
  assert.deepEqual(p!.extra, { price: 'Rs 1 to Rs 1,000' });
});

test('opening times are not taken for a phone number', () => {
  const { places: [p] } = readOldPlaces(file(row(A, { info: info({ current_status: 'Closed · Opens 8:30 AM +1' }) })));
  assert.equal(p!.phone, null);
});

test('several files in a row: the newest line wins and older ones fill gaps', () => {
  const read = readOldPlaces(file(row(A, { name: 'New', at: '2026-09-05T00:00:00.000Z' })) + file(row(A, { name: 'Old', phone: '+92 1', closed: 'true' }), row('nonsense')));
  assert.deepEqual([read.rows, read.unusable, read.places.length], [3, 1, 1]);
  assert.deepEqual([read.places[0]!.name, read.places[0]!.phone, read.places[0]!.closed], ['New', '+92 1', null]);
});

test('categories', () => {
  const kind = (category: string) => readOldPlaces(file(row(A, { category: `"${category}"` }))).places[0]!.categories[0];
  assert.equal(kind('Modern hotel with a rooftop pool'), 'Hotel');
  assert.equal(kind('Italian'), 'Italian restaurant');
  assert.equal(kind('Book store'), 'Book store');
  const known = new Set(CATEGORIES.map((c) => c.id));
  for (const [name, id] of [['Animal hospital', 'veterinary_clinics'], ['General hospital', 'hospitals'], ['Italian restaurant', 'restaurants'], ['ATM', 'atms'], ['Medical equipment supplier', null], ['Book store', null]] as const) {
    assert.equal(foundUnder(name), id);
    if (id) assert.ok(known.has(id));
  }
});

test('towns and countries come from the position', () => {
  assert.deepEqual([townAt(33.6, 73.05)!.name, townAt(33.6, 73.05)!.country], ['Rawalpindi', 'Pakistan']);
  assert.equal(townAt(40.7357, -74.1724)!.name, 'Newark');
  assert.equal(townAt(0, -30), null);
});

const url = process.env.LEGION_TEST_DATABASE_URL;
describe('saving', { skip: url ? false : 'LEGION_TEST_DATABASE_URL is not set' }, () => {
  let pool: pg.Pool;
  before(async () => {
    pool = createPool(url!);
    await pool.query('drop schema public cascade');
    await pool.query('create schema public');
    await migrate(pool);
    await new Store(pool).loadWorld(() => planWorld({ Pakistan: [{ name: 'Lahore', state: '', population: 13_000_000, lat: 31.55, lng: 74.35 }] }));
  });
  after(() => pool.end());

  test('only gaps are filled, checking changes nothing, and twice is the same as once', async () => {
    await pool.query(`insert into places (place_id, name, categories, lat, lng, phone, found_by) values ($1, 'Fresh', '{Pharmacy}', 1, 1, '+92 9', 'Viper')`, [A]);
    const { places } = readOldPlaces(file(row(A, { name: 'Stale', phone: '+92 1', street: '1 Mall Rd', closed: 'true' }), row(B)));
    assert.deepEqual(await importPlaces(pool, places, true), { added: 1, known: 1 });
    assert.equal((await pool.query('select 1 from places')).rowCount, 1);
    assert.deepEqual(await importPlaces(pool, places), { added: 1, known: 1 });
    assert.deepEqual(await importPlaces(pool, places), { added: 0, known: 2 });
    const { rows: [a, b] } = await pool.query('select *, last_seen < first_seen as unvisited from places order by place_id');
    assert.deepEqual([a.name, a.phone, a.address, a.closed, a.found_by, a.unvisited], ['Fresh', '+92 9', '1 Mall Rd', null, 'Viper', false]);
    assert.deepEqual([b.found_by, b.unvisited], ['Import', true]);
    assert.deepEqual((await pool.query('select category from place_categories where place_id = $1', [B])).rows, [{ category: 'pharmacies' }]);
    assert.equal((await pool.query('select 1 from jobs')).rowCount, 0);
  });

  test('countries, towns and the Data page count imported places', async () => {
    await pool.query('truncate places cascade');
    await importPlaces(pool, readOldPlaces(file(row(A), row(B))).places);
    const reports = new Reports(pool);
    const [pakistan] = await reports.countries();
    assert.deepEqual([pakistan!.name, pakistan!.places, pakistan!.done], ['Pakistan', 2, 0]);
    assert.deepEqual((await reports.towns({ country: 'Pakistan' })).towns.map((t) => [t.name, t.places]), [['Lahore', 2]]);
    const data = await reports.data({ worker: 'Import' });
    assert.deepEqual([data.imported.places, data.total, data.soldiers.length], [2, 2, 0]);
    assert.equal((await reports.data({ day: '2020-01-01' })).imported.places, 0);
  });
});
