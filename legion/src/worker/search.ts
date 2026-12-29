/** Runs one Google Maps search in headless Chromium and returns the places in it. */
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium, type Browser, type BrowserContext, type Cookie, type Page } from 'playwright';
import { decodeResponse, UnreadableResponseError } from '../maps/decode.ts';
import { placeFromCard, readCards } from '../maps/list.ts';
import { parseSearchResponse, rawPlaces } from '../maps/parser.ts';
import type { FailCode, Job, Place } from '../protocol.ts';
import { isTileFull, searchUrl } from '../plan/tiles.ts';

const PAGE_SIZE = 20;
const MAX_PAGES = 6;
const FIRST_RESPONSE_MS = 45_000;
const NEXT_RESPONSE_MS = 4_000;
const SCROLL_ATTEMPTS = 5;
/** Between two looks at the list. Slow, like somebody reading it. */
const READING_MS = [3000, 7000] as const;
/** Google ends a list at about 120 results. */
const MAX_CARDS = PAGE_SIZE * MAX_PAGES;
/** In case the list never says that it ended. */
const MAX_LOOKS = 40;
const CONSENT_MS = 15_000;
const MAX_DECLINES = 2;
/** A fresh browser now and then keeps memory flat. */
const JOBS_PER_BROWSER = 25;

export class SearchError extends Error {
  readonly code: FailCode;
  constructor(code: FailCode, message: string) { super(message); this.code = code; }
}

const readingTime = () => READING_MS[0] + Math.random() * (READING_MS[1] - READING_MS[0]);

export interface SearchResult { places: Place[]; pages: number; saturated: boolean }

export function blockingReason(url: string, status = 200): FailCode | null {
  const { hostname, pathname } = new URL(url);
  if (hostname.startsWith('consent.')) return 'CONSENT_REQUIRED';
  if (pathname.startsWith('/sorry') || status === 429 || status === 403) return 'BLOCKED';
  return null;
}

/** Declines Google's cookies on the page shown in Europe, which then goes on to the map. False if it has no such button. */
async function rejectCookies(page: Page): Promise<boolean> {
  const byName = page.getByRole('button', { name: /^(reject all|alle ablehnen)$/i });
  // The form that declines, whatever language its button is in.
  const byForm = page.locator('form:has(input[name="set_eom"][value="true"])').locator('button, input[type="submit"]');
  const button = byName.or(byForm).filter({ visible: true }).first();
  // The button is there a moment before it works, so an early click can go nowhere. Then it is clicked once more.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // Phones and computers get a button each, and one of the two is hidden.
      await button.waitFor({ timeout: CONSENT_MS });
      await page.waitForTimeout(2000 + Math.random() * 2000);
      await button.click({ timeout: CONSENT_MS });
      await page.waitForURL((url) => !url.hostname.startsWith('consent.'), { waitUntil: 'domcontentloaded', timeout: CONSENT_MS });
      return true;
    } catch (error) {
      if (!new URL(page.url()).hostname.startsWith('consent.')) return true;
      console.log(`Declining the cookies failed: ${(error as Error).message.split('\n')[0]}`);
      if (!await button.count()) return false;
    }
  }
  return false;
}

/** Keeps the last reply that could not be read, so its cause can be found without searching again. */
async function keepForInspection(url: string, headers: Record<string, string>, body: Buffer): Promise<void> {
  const folder = process.env.STATE_DIRECTORY;
  if (!folder) return;
  await writeFile(`${folder}/unreadable.json`, JSON.stringify({ at: new Date(), url, headers })).catch(() => undefined);
  await writeFile(`${folder}/unreadable.bin`, body).catch(() => undefined);
}

/** Keeps the first places of each category as Google sent them. New fields can then be found without another search. */
async function keepSample(category: string, body: string): Promise<void> {
  const folder = process.env.STATE_DIRECTORY;
  if (!folder) return;
  try {
    await mkdir(`${folder}/samples`, { recursive: true });
    await writeFile(`${folder}/samples/${category.replace(/\W+/g, '_')}.json`, JSON.stringify(rawPlaces(body, 5)), { flag: 'wx' });
  } catch { /* It exists already, or the disk is full. Neither may stop a search. */ }
}

export class MapsSearcher {
  #browser: Browser | null = null;
  #context: BrowserContext | null = null;
  #jobs = 0;
  /** Google's note that cookies were declined, so a fresh browser is not asked again. */
  #declined: Cookie[] = [];

  async run(job: Job): Promise<SearchResult> {
    const context = await this.#open();
    const page = await context.newPage();
    try {
      return await this.#search(page, job);
    } catch (error) {
      if (error instanceof SearchError) throw error;
      if (error instanceof UnreadableResponseError || error instanceof SyntaxError) throw new SearchError('PARSER_DRIFT', error.message);
      const message = (error as Error).message.split('\n')[0] ?? 'Unknown error';
      if (!this.#browser?.isConnected()) { await this.close(); throw new SearchError('BROWSER_ERROR', message); }
      throw new SearchError((error as Error).name === 'TimeoutError' ? 'TIMEOUT' : 'BROWSER_ERROR', message);
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    const browser = this.#browser;
    this.#browser = null;
    this.#context = null;
    this.#jobs = 0;
    await browser?.close().catch(() => undefined);
  }

  async #open(): Promise<BrowserContext> {
    if (this.#jobs >= JOBS_PER_BROWSER || !this.#browser?.isConnected()) await this.close();
    this.#jobs += 1;
    if (this.#context) return this.#context;
    this.#browser = await chromium.launch({ chromiumSandbox: true });
    this.#context = await this.#browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 800 } });
    if (this.#declined.length) await this.#context.addCookies(this.#declined);
    // Map pictures are not needed; skipping them saves Google and this server most of the traffic.
    await this.#context.route(/\/maps\/vt|\.googleusercontent\.com\/|streetviewpixels/, (route) => route.abort());
    return this.#context;
  }

  async #search(page: Page, job: Job): Promise<SearchResult> {
    const bodies: Promise<string>[] = [];
    let blocked: FailCode | null = null;
    let declines = 0;
    page.on('response', (response) => {
      // Also after the cookie page, which leads on to the map by itself.
      if (response.request().isNavigationRequest() && response.frame() === page.mainFrame() && blockingReason(response.url(), response.status()) === 'BLOCKED') blocked ??= 'BLOCKED';
      if (!response.url().startsWith('https://www.google.com/search?tbm=map')) return;
      blocked ??= blockingReason(response.url(), response.status());
      if (response.ok()) {
        const body = response.body().then(async (bytes) => {
          try { return decodeResponse(bytes, response.headers()['content-encoding']); } catch (error) {
            await keepForInspection(response.url(), await response.allHeaders(), bytes);
            throw error;
          }
        });
        // It is awaited later; without this a failure in between would end the process.
        body.catch(() => undefined);
        bodies.push(body);
      }
    });
    const waitForPage = async (count: number, timeout: number): Promise<boolean> => {
      let deadline = Date.now() + timeout;
      while (bodies.length < count && Date.now() < deadline) {
        const now = blockingReason(page.url());
        // It can come up at any moment, also when the map has already begun to load.
        if (now === 'CONSENT_REQUIRED' && !blocked && declines < MAX_DECLINES) {
          declines += 1;
          if (await rejectCookies(page)) {
            this.#declined = (await page.context().cookies('https://www.google.com')).filter((cookie) => cookie.name === 'SOCS');
            deadline = Date.now() + timeout;
            continue;
          }
        }
        blocked ??= now;
        if (blocked) throw new SearchError(blocked, `Google answered with ${new URL(page.url()).pathname}`);
        await page.waitForTimeout(250);
      }
      return bodies.length >= count;
    };

    const response = await page.goto(searchUrl(job.query, job.tile), { waitUntil: 'domcontentloaded', timeout: 45_000 });
    const first = blockingReason(page.url(), response?.status());
    if (first !== 'CONSENT_REQUIRED') blocked ??= first;
    if (!await waitForPage(1, FIRST_RESPONSE_MS)) throw new SearchError('TIMEOUT', 'No search response');

    const places = new Map<string, Place>();
    let pages = 0;
    for (;;) {
      let batch: Place[];
      try { batch = parseSearchResponse(await bodies[pages]!); } catch (error) {
        if (!(error instanceof UnreadableResponseError)) throw error;
        // Google locked this reply. What it shows on screen is still there to read.
        const listed = await this.#readList(page);
        for (const place of listed) if (!places.has(place.placeId)) places.set(place.placeId, place);
        pages = Math.max(pages, Math.ceil(listed.length / PAGE_SIZE));
        console.log(`Google's reply could not be read, so ${listed.length} places were read from the list on screen`);
        break;
      }
      if (!pages) await keepSample(job.category, await bodies[0]!);
      pages += 1;
      for (const place of batch) places.set(place.placeId, place);
      if (batch.length < PAGE_SIZE || pages >= MAX_PAGES) break;
      if (!await this.#scrollForMore(page, (timeout) => waitForPage(pages + 1, timeout))) break;
    }
    if (!places.size) {
      await page.waitForTimeout(2000);
      const cards = await page.locator('[role="feed"] a[href*="/maps/place/"]').count();
      if (cards) throw new SearchError('PARSER_DRIFT', `${cards} results on screen but none could be read`);
    }
    const found = [...places.values()];
    return { places: found, pages, saturated: isTileFull(job.tile, found) };
  }

  /** Reads the list on screen to its end, a screen at a time. */
  async #readList(page: Page): Promise<Place[]> {
    const feed = page.locator('[role="feed"]').first();
    const nothing = page.getByText(/^Google Maps can't find /).first();
    try { await feed.or(nothing).first().waitFor({ timeout: 15_000 }); } catch {
      throw new SearchError(blockingReason(page.url()) ?? 'PARSER_DRIFT', 'Google locked its reply and shows no list of results');
    }
    if (!await feed.count()) return [];
    let seen = 0;
    for (let quiet = 0, looks = 0; quiet < SCROLL_ATTEMPTS && looks < MAX_LOOKS; looks += 1) {
      await page.waitForTimeout(readingTime());
      const blocked = blockingReason(page.url());
      if (blocked) throw new SearchError(blocked, `Google answered with ${new URL(page.url()).pathname}`);
      const { cards, ended } = await feed.evaluate((element) => {
        element.scrollBy({ top: element.clientHeight * 2, behavior: 'smooth' });
        return { cards: element.querySelectorAll('a[href*="/maps/place/"]').length, ended: /reached the end of the list/i.test(element.textContent ?? '') };
      });
      const atBottom = await feed.evaluate((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 20);
      quiet = cards > seen || !atBottom ? 0 : quiet + 1;
      seen = Math.max(seen, cards);
      if (ended || seen >= MAX_CARDS) break;
    }
    const cards = await readCards(feed);
    const places = cards.map(placeFromCard).filter((p) => p !== null);
    if (cards.length && places.length < cards.length / 2) throw new SearchError('PARSER_DRIFT', `${cards.length} results on screen, but only ${places.length} could be read`);
    return places;
  }

  /** Scrolls until the next page arrives. One scroll is not enough: the list ignores it while still loading. */
  async #scrollForMore(page: Page, arrived: (timeout: number) => Promise<boolean>): Promise<boolean> {
    const feed = page.locator('[role="feed"]').first();
    await feed.waitFor({ timeout: 10_000 });
    for (let attempt = 0; attempt < SCROLL_ATTEMPTS; attempt += 1) {
      await page.waitForTimeout(readingTime());
      const ended = await feed.evaluate((element) => {
        element.scrollTo(0, element.scrollHeight);
        return /reached the end of the list/i.test(element.textContent ?? '');
      });
      if (ended) return false;
      if (await arrived(NEXT_RESPONSE_MS)) return true;
    }
    return false;
  }
}
