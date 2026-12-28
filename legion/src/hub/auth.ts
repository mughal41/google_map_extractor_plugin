/** The dashboard password and the browsers that are signed in. */
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type pg from 'pg';
import { setting } from './store.ts';

const COOKIE = 'legion_session';
const DAYS = 30;
export const SHORTEST_PASSWORD = 10;
/** Wrong passwords one address may try before it has to wait. */
const TRIES = 5;
const WAIT_MS = 60_000;

interface Saved { salt: string; hash: string }

const derive = promisify<string, Buffer, number, Buffer>(scrypt);
const hashCookie = (token: string) => createHash('sha256').update(token).digest('hex');

export class Auth {
  readonly #pool: pg.Pool;
  readonly #wrong = new Map<string, { tries: number; until: number }>();

  constructor(pool: pg.Pool) { this.#pool = pool; }

  async hasPassword(): Promise<boolean> { return Boolean(await setting<Saved>(this.#pool, 'password')); }

  async #matches(password: string): Promise<boolean> {
    const saved = await setting<Saved>(this.#pool, 'password');
    if (!saved) return false;
    return timingSafeEqual(await derive(password, Buffer.from(saved.salt, 'hex'), 64), Buffer.from(saved.hash, 'hex'));
  }

  /** Every browser has to sign in again. */
  async setPassword(password: string): Promise<void> {
    if (password.length < SHORTEST_PASSWORD) throw new Error(`Use at least ${SHORTEST_PASSWORD} characters`);
    const salt = randomBytes(16);
    const saved: Saved = { salt: salt.toString('hex'), hash: (await derive(password, salt, 64)).toString('hex') };
    await this.#pool.query(`with gone as (delete from sessions)
      insert into settings values ('password', $1) on conflict (key) do update set value = excluded.value`, [JSON.stringify(saved)]);
  }

  /** Whether the password is right, or for how many seconds this address has to wait. */
  async check(password: string, address: string): Promise<{ ok: boolean; wait: number }> {
    const now = Date.now();
    for (const [key, w] of this.#wrong) if (w.until <= now) this.#wrong.delete(key);
    const before = this.#wrong.get(address);
    if (before && before.tries >= TRIES) return { ok: false, wait: Math.ceil((before.until - now) / 1000) };
    // Counted before the slow check, so many guesses at once do not get around it.
    const tries = (before?.tries ?? 0) + 1;
    this.#wrong.set(address, { tries, until: now + WAIT_MS });
    if (await this.#matches(password)) { this.#wrong.delete(address); return { ok: true, wait: 0 }; }
    return { ok: false, wait: tries >= TRIES ? WAIT_MS / 1000 : 0 };
  }

  /** The cookie for a browser that just signed in. */
  async open(secure: boolean): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.#pool.query(`with old as (delete from sessions where expires_at < now()) insert into sessions values ($1, now() + make_interval(days => $2))`, [hashCookie(token), DAYS]);
    return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DAYS * 86_400}${secure ? '; Secure' : ''}`;
  }

  async signedIn(cookies = ''): Promise<boolean> {
    const token = this.#token(cookies);
    return Boolean(token && (await this.#pool.query('select 1 from sessions where hash = $1 and expires_at > now()', [hashCookie(token)])).rowCount);
  }

  async close(cookies = ''): Promise<string> {
    const token = this.#token(cookies);
    if (token) await this.#pool.query('delete from sessions where hash = $1', [hashCookie(token)]);
    return `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  }

  #token(cookies: string): string | undefined { return new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`).exec(cookies)?.[1]; }
}
