/** Google's locked replies, played by a stand-in. Nothing here reaches Google. The browser part is skipped where Playwright has none. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { placeFromCard, type Card } from '../src/maps/list.ts';
import type { Job } from '../src/protocol.ts';
import { MapsSearcher } from '../src/worker/search.ts';

const href = (n: number) => `https://www.google.com/maps/place/P${n}/data=!4m7!3m6!1s0x38dfed7e15a8a769:0x${(n + 16).toString(16)}!8m2!3d33.5${n}!4d73.0${n}!16s%2Fg%2F11rn!19sChIJlist_place_${String(n).padStart(4, '0')}?authuser=0&hl=en`;
const card = (more: Partial<Card> = {}): Card => ({ href: href(1), name: 'Ranchers', rows: [], labels: [], image: null, website: null, ...more });

test('a card gives what it shows', () => {
  const p = placeFromCard(card({
    rows: [['4.7', '(1,204)'], ['Italian', '1 Mall Rd'], ['Closed', 'Opens 9 AM', '+92 51 8748855']],
    labels: ['4.7 stars 1,204 Reviews', 'Wheelchair accessible entrance', 'Rs 1 to Rs 1,000'], website: 'http://ranchers.example/',
  }))!;
  assert.deepEqual([p.placeId, p.cid, p.lat, p.lng], ['ChIJlist_place_0001', '17', 33.51, 73.01]);
  assert.deepEqual([p.categories, p.street, p.phone, p.website, p.rating, p.reviewCount, p.closed, p.brief], [['Italian restaurant'], '1 Mall Rd', '+92 51 8748855', 'http://ranchers.example/', 4.7, 1204, null, true]);
  assert.deepEqual([p.extra, p.amenities], [{ price: 'Rs 1 to Rs 1,000' }, { Accessibility: ['Wheelchair accessible entrance'] }]);
});

test('odd cards', () => {
  const bare = placeFromCard(card({ rows: [['No reviews'], ['Pharmacy'], ['Permanently closed']] }))!;
  assert.deepEqual([bare.categories, bare.street, bare.phone, bare.rating, bare.closed], [['Pharmacy'], null, null, null, 'permanently']);
  const local = placeFromCard(card({ rows: [['Bank', '350 5th Ave'], ['Open 24 hours', '(516) 599-0490']], website: 'https://www.google.com/aclk?sa=l' }))!;
  assert.deepEqual([local.street, local.phone, local.website], ['350 5th Ave', '(516) 599-0490', null]);
  assert.equal(placeFromCard(card({ href: 'https://www.google.com/maps/place/x' })), null);
});

const job: Job = { id: 1, leaseToken: 'x', category: 'hospitals', query: 'hospitals', city: 'Berlin', country: 'DE', tile: { z: 11, x: 1100, y: 671 } };
const html = (n: number) => `<div><div role="article"><a aria-label="Place ${n}" href="${href(n)}"></a><div style="height:120px">
  <div class="W4Efsd"><span role="img" aria-label="4.5 stars 20 Reviews"><span aria-hidden="true">4.5</span></span></div>
  <div class="W4Efsd"><div class="W4Efsd"><span><span>Pharmacy</span></span><span> <span aria-hidden="true">·</span> <span>${n} Mall Rd</span></span></div>
  <div class="W4Efsd"><span><span><span>Open</span></span><span> ⋅ Closes 9 PM</span></span><span> <span aria-hidden="true">·</span> <span>+92 51 100${1000 + n}</span></span></div></div></div></div></div>`;
/** Shows ten results, and ten more whenever its end is reached, up to `total`. */
const listPage = (total: number, end = '<p>You\'ve reached the end of the list.</p>') => `<title>map</title><div role="feed" style="height:400px;overflow:auto"></div><script>
  const cards = ${JSON.stringify(Array.from({ length: total }, (_, i) => html(i + 1)))}; const feed = document.querySelector('[role=feed]'); let n = 0;
  const more = () => { feed.insertAdjacentHTML('beforeend', cards.slice(n, n + 10).join('')); n += 10; if (n >= cards.length) feed.insertAdjacentHTML('beforeend', ${JSON.stringify(end)}); };
  more(); feed.addEventListener('scroll', () => { if (n < cards.length && feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 20) more(); });
  fetch('/search?tbm=map&q=x');</script>`;

const hasBrowser = await chromium.launch().then(async (browser) => { await browser.close(); return true; }, () => false);
describe('a locked reply', { skip: hasBrowser ? false : 'Playwright has no browser here', concurrency: false }, () => {
  const launch = chromium.launch;
  let searcher: MapsSearcher;
  let page: string;
  beforeEach(() => {
    searcher = new MapsSearcher();
    chromium.launch = async function (this: typeof chromium, options) {
      const browser: Browser = await launch.call(chromium, { ...options, chromiumSandbox: false });
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (more) => {
        const context: BrowserContext = await newContext(more);
        await context.route('**/*', (route) => (route.request().url().includes('/search?tbm=map')
          ? route.fulfill({ status: 200, body: Buffer.concat([Buffer.from('019d402865', 'hex'), Buffer.alloc(5000, 0xa7)]) })
          : route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: page })));
        return context;
      };
      return browser;
    };
  });
  afterEach(async () => { chromium.launch = launch; await searcher.close(); });

  test('the whole list on screen is read instead', async () => {
    page = listPage(34);
    const { places, pages } = await searcher.run(job);
    assert.equal(places.length, 34);
    assert.equal(pages, 2);
    assert.deepEqual([places[33]!.name, places[33]!.street, places[33]!.phone, places[33]!.rating, places[33]!.reviewCount], ['Place 34', '34 Mall Rd', '+92 51 1001034', 4.5, 20]);
  });

  test('nothing found is not an error, and a page without a list is', async () => {
    page = '<title>map</title><div>Google Maps can\'t find hospitals</div><script>fetch("/search?tbm=map&q=x")</script>';
    assert.equal((await searcher.run(job)).places.length, 0);
    page = '<title>map</title><script>fetch("/search?tbm=map&q=x")</script>';
    await assert.rejects(searcher.run(job), { code: 'PARSER_DRIFT' });
  });
});
