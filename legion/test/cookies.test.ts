/** Google's cookie page, played by a stand-in. Nothing here reaches Google. Skipped where Playwright has no browser. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import type { Job } from '../src/protocol.ts';
import { MapsSearcher } from '../src/worker/search.ts';

const reply: string = JSON.parse(readFileSync(new URL('./fixtures/search-response.txt', import.meta.url), 'utf8').replace('/*""*/', '')).d;
const job: Job = { id: 1, leaseToken: 'x', category: 'hospitals', query: 'hospitals', city: 'Berlin', country: 'DE', tile: { z: 11, x: 1100, y: 671 } };
const MAP = '<title>map</title><div role="feed"><p>You\'ve reached the end of the list.</p></div><script>fetch("/search?tbm=map&q=x")</script>';
const form = (refuse: boolean, button: string) => `<form action="https://consent.google.com/save" method="post"><input type="hidden" name="set_eom" value="${refuse}">${button}</form>`;
const PAGE = `<div style="display:none">${form(true, '<button>Reject all</button>')}</div>${form(false, '<button>Accept all</button>')}${form(true, '<button aria-label="Reject all"><span>Reject all</span></button>')}`;

const hasBrowser = await chromium.launch().then(async (browser) => { await browser.close(); return true; }, () => false);
describe('Google’s cookie page', { skip: hasBrowser ? false : 'Playwright has no browser here' }, () => {
  const launch = chromium.launch;
  let searcher: MapsSearcher;
  let consent: string;
  let afterwards: { status: number; headers?: Record<string, string>; body?: string };
  let shown: number;
  let answers: string[];
  let leads: string;

  beforeEach(() => {
    searcher = new MapsSearcher();
    [consent, shown, answers] = [PAGE, 0, []];
    afterwards = { status: 200 };
    leads = '<script>location.replace("https://consent.google.com/m?continue=x")</script><p>going</p>';
    chromium.launch = async function (this: typeof chromium, options) {
      const browser: Browser = await launch.call(chromium, { ...options, chromiumSandbox: false });
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (more) => {
        const context: BrowserContext = await newContext(more);
        await context.route('**/*', async (route) => {
          const request = route.request();
          const url = new URL(request.url());
          const html = (body: string, status = 200, headers = {}) => route.fulfill({ status, contentType: 'text/html', body, headers });
          if (url.href.startsWith('https://www.google.com/search?tbm=map')) return route.fulfill({ status: 200, contentType: 'text/plain', body: reply });
          if (url.hostname === 'consent.google.com' && url.pathname === '/save') {
            answers.push(request.postData() ?? '');
            return html('<script>location.replace("https://www.google.com/maps/search/hospitals/after")</script>', 200, { 'set-cookie': 'SOCS=declined; Domain=.google.com; Path=/; Secure; SameSite=None' });
          }
          if (url.hostname === 'consent.google.com') { shown += 1; return html(consent); }
          if (url.pathname.endsWith('/after')) return html(afterwards.body ?? MAP, afterwards.status, afterwards.headers);
          if (url.pathname.startsWith('/maps/search')) {
            const cookies = (await context.cookies('https://www.google.com')).some((c) => c.name === 'SOCS');
            return html(cookies ? MAP : leads);
          }
          return route.abort();
        });
        return context;
      };
      return browser;
    };
  });
  afterEach(async () => { chromium.launch = launch; await searcher.close(); });

  test('declines, finishes the search, and is not asked again by a fresh browser', async () => {
    const first = await searcher.run(job);
    assert.ok(first.places.length > 0);
    assert.deepEqual(answers, ['set_eom=true'], 'declined once, never accepted');
    await searcher.close();
    assert.equal((await searcher.run(job)).places.length, first.places.length);
    assert.equal(shown, 1);
  });

  test('finds the button in another language', async () => {
    consent = `${form(false, '<button>Tout accepter</button>')}${form(true, '<button>Tout refuser</button>')}`;
    assert.ok((await searcher.run(job)).places.length > 0);
    assert.deepEqual(answers, ['set_eom=true']);
  });

  test('declines also when the page comes after the map has begun to load', async () => {
    leads = '<title>map</title><p>loading</p><script>setTimeout(() => location.replace("https://consent.google.com/m?continue=x"), 1500)</script>';
    assert.ok((await searcher.run(job)).places.length > 0);
    assert.deepEqual(answers, ['set_eom=true']);
  });

  test('declines also when the button needs a moment before it works', async () => {
    consent = `${PAGE}<script>const early = (e) => e.preventDefault(); addEventListener('submit', early, true); setTimeout(() => removeEventListener('submit', early, true), 1200)</script>`;
    assert.ok((await searcher.run(job)).places.length > 0);
    assert.deepEqual(answers, ['set_eom=true']);
  });

  test('stops when there is only a button to accept', async () => {
    consent = form(false, '<button>Accept all</button>');
    await assert.rejects(searcher.run(job), { code: 'CONSENT_REQUIRED' });
    assert.deepEqual(answers, []);
  });

  test('a block after the cookie page is still a block', async () => {
    afterwards = { status: 429, body: 'Too many requests' };
    await assert.rejects(searcher.run(job), { code: 'BLOCKED' });
  });
});
