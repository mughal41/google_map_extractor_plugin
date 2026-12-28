import { brotliCompressSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { decodeResponse } from '../src/maps/decode.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseSearchResponse } from '../src/maps/parser.ts';

const body = readFileSync(new URL('./fixtures/search-response.txt', import.meta.url), 'utf8');

test('reads every field from a recorded search response', () => {
  const [place, second] = parseSearchResponse(body);
  assert.equal(place?.placeId, 'ChIJexample_place_id_000');
  assert.equal(place.cid, BigInt('0x430a154e779036d0').toString());
  assert.equal(place.name, 'Example Pharmacy 1');
  assert.deepEqual(place.categories, ['Pharmacy', 'Laboratory']);
  assert.equal(place.address, '1 Example Road, Lahore, 54810, Pakistan');
  assert.equal(place.city, 'Lahore');
  assert.equal(place.countryCode, 'PK');
  assert.equal(place.phone, '+92 300 0000000');
  assert.equal(place.website, 'https://pharmacy.example/');
  assert.equal(place.rating, 5);
  assert.equal(place.reviewCount, 529);
  assert.deepEqual(place.hours?.monday, ['7 AM–2 AM']);
  assert.equal(Object.keys(place.hours ?? {}).length, 7);
  assert.ok(place.amenities?.['Service options']?.includes('Delivery'));
  assert.equal(place.closed, null);
  assert.equal(second?.website, null);
});

test('finds a place outside the usual result list', () => {
  const root = JSON.parse(JSON.parse(body.replace('/*""*/', '')).d.slice(5));
  const single = JSON.stringify([[null, [null, root[64][0][1]]]]);
  assert.equal(parseSearchResponse(`)]}'\n${single}`).length, 1);
});

test('returns nothing for an empty result and throws on garbage', () => {
  assert.deepEqual(parseSearchResponse(")]}'\n[[]]"), []);
  assert.throws(() => parseSearchResponse('<html>'));
});

test('a response is readable whichever way it was compressed', () => {
  const text = ")]}'\n[[\"clinics\"]]";
  for (const pack of [(b: Buffer) => b, brotliCompressSync, gzipSync, zstdCompressSync]) assert.equal(decodeResponse(pack(Buffer.from(text))), text);
  assert.throws(() => decodeResponse(Buffer.from('<html>'), 'br'), /6 bytes, encoding br, starts with 3c68746d6c3e/);
});

test('reads services, delivery hours, price and busy hours, and ignores other shapes', () => {
  const root = JSON.parse(JSON.parse(body.replace('/*""*/', '')).d.slice(5));
  const node = root[64][0][1];
  const read = (change: (n: unknown[]) => void) => { const copy = structuredClone(node); change(copy); return parseSearchResponse(`)]}'\n${JSON.stringify([[null, [null, copy]]])}`)[0]!.extra; };
  const day = (name: string, hours: string) => [name, 1, [2026, 12, 28], [[hours, [[10], [22]]]], 0, 1];
  const photo = (name: string) => [0, 0, 0, 0, 0, 0, [`https://lh3.googleusercontent.com/${name}`]];
  const extra = read((n) => {
    n[118] = [['Delivery', null, null, [[day('Monday', '10 AM–10 PM')]]]];
    n[125] = [[[null, [[['Pharmacy'], [[[['Delivery', '']], [['HOME SAMPLING', '']]]]]], null, null, 4]]];
    n[4] = [null, null, '$$'];
    n[37] = [[photo('a=w10')], 35];
    n[72] = [[photo('a=w99'), photo('b=w10'), [0, 0, 0, 0, 0, 0, ['https://elsewhere.example/x.jpg']]]];
    n[49] = ['https://business.google.com/create?fp=1'];
    n[142] = [null, [[null, [['"Quick service."']]]]];
    n[84] = [[[1, [[9, 40], [10, 75]]], [9, [[1, 5]]]]];
  });
  assert.deepEqual(extra?.services, ['Delivery', 'HOME SAMPLING']);
  assert.deepEqual(extra.otherHours, { Delivery: { monday: ['10 AM–10 PM'] } });
  assert.equal(extra.price, '$$');
  assert.deepEqual(extra.photos?.length, 2);
  assert.deepEqual([extra.photoCount, extra.quote, extra.unclaimed], [35, 'Quick service.', true]);
  assert.deepEqual(Object.keys(extra.busy ?? {}), ['monday']);
  assert.equal(extra.busy?.monday?.[10], 75);
  assert.equal(read((n) => { n[118] = 5; n[125] = 'x'; n[37] = 1; n[72] = [[3]]; n[51] = null; n[49] = null; n[142] = 'q'; n[4] = [null, null, { a: 1 }]; n[84] = [[[1, 'x'], ['y']]]; }), null);
});
