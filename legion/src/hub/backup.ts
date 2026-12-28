/**
 * A backup every night, to a Backblaze bucket:
 *   places/2026/12/28/Pakistan/hospitals.csv   places by the day they were first found
 *   database/2026/12/28/legion.dump            everything, to restore from
 * The bucket's key is kept in a file next to the SSH key, never in the database, so it is not part of a backup.
 */
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { chmod, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type pg from 'pg';
import { B2, findBucket, type B2Key, type RemoteFile } from './b2.ts';
import { exportCsv } from './reports.ts';
import { setting } from './store.ts';

const run = promisify(execFile);
/** Minutes after midnight, so the last searches of the day are in. */
const START_AFTER_MINUTES = 20;
const RETRY_MS = 3600_000;
/** Run in the same transaction as the restore. */
const DROP_TABLES = `set client_min_messages = warning; do $$ declare t record; begin
  for t in select tablename from pg_tables where schemaname = 'public' loop execute format('drop table if exists public.%I cascade', t.tablename); end loop; end $$`;

/** What the dashboard and the alerts know. `lastDay` is the last whole day whose places are saved. */
export interface BackupState {
  bucket: string; since: string; lastDay: string | null; okAt: string | null; bytes: number; files: number; error: string | null; triedAt: string | null;
}
export const backupState = (db: pg.Pool | pg.PoolClient) => setting<BackupState>(db, 'backup');

const countries = new Intl.DisplayNames('en', { type: 'region' });
/** A name that is safe as a folder. */
const folder = (name: string) => name.replace(/[\\/:*?"<>|\p{Cc}]+/gu, ' ').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '') || 'Unknown';
export const countryFolder = (code: string | null): string => {
  try { return code ? folder(countries.of(code.toUpperCase()) ?? code) : 'Unknown country'; } catch { return folder(code!); }
};
const path = (day: string) => day.replaceAll('-', '/');
const clean = (error: unknown) => (error as Error & { stderr?: string }).stderr?.trim().split('\n')[0] || (error as Error).message;

export class Backups {
  readonly #pool: pg.Pool;
  readonly #file: string;
  readonly #url: string;
  readonly #home: string | undefined;
  #running: Promise<BackupState> | null = null;

  constructor(pool: pg.Pool, databaseUrl: string, stateDir: string, home?: string) {
    this.#pool = pool;
    this.#url = databaseUrl;
    this.#file = join(stateDir, 'backblaze.json');
    this.#home = home;
  }

  get running(): boolean { return this.#running !== null; }

  async #key(): Promise<B2Key | null> {
    try { return JSON.parse(await readFile(this.#file, 'utf8')) as B2Key; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async #open(): Promise<B2> {
    const key = await this.#key();
    if (!key) throw new Error('Backups are not set up yet');
    return new B2(key, this.#home);
  }

  async #save(state: BackupState): Promise<BackupState> {
    await this.#pool.query(`insert into settings values ('backup', $1) on conflict (key) do update set value = excluded.value`, [JSON.stringify(state)]);
    return state;
  }

  /** Checks the key with Backblaze before keeping it. */
  async connect(keyId: string, key: string, bucket: string): Promise<string> {
    const found = await findBucket(keyId, key, bucket, this.#home);
    await writeFile(`${this.#file}.new`, JSON.stringify(found), { mode: 0o600 });
    await chmod(`${this.#file}.new`, 0o600);
    await rename(`${this.#file}.new`, this.#file);
    const before = await backupState(this.#pool);
    // Another bucket has nothing yet, so it gets every day again.
    if (before?.bucket !== found.bucket) await this.#save({ bucket: found.bucket, since: new Date().toISOString(), lastDay: null, okAt: null, bytes: 0, files: 0, error: null, triedAt: null });
    return found.bucket;
  }

  /** Stops backing up. Nothing in the bucket is touched. */
  async disconnect(): Promise<void> {
    await this.#running?.catch(() => undefined);
    await rm(this.#file, { force: true });
    await this.#pool.query(`delete from settings where key = 'backup'`);
  }

  async list(): Promise<RemoteFile[]> {
    return (await (await this.#open()).list('database/')).filter((f) => f.name.endsWith('.dump')).sort((a, b) => b.name.localeCompare(a.name));
  }

  /** Called every 30 seconds. Starts the nightly backup when it is due, and tries again hourly after a failure. */
  async tick(now = new Date()): Promise<void> {
    const state = await backupState(this.#pool);
    if (!state || this.running || !await this.#key()) return;
    if (state.triedAt && now.getTime() - Date.parse(state.triedAt) < RETRY_MS && state.error) return;
    const { rows: [due] } = await this.#pool.query<{ due: boolean }>(
      `select ($1::date is null or $1::date < $2::timestamptz::date - 1) and ($2::timestamptz >= date_trunc('day', $2::timestamptz) + make_interval(mins => $3) or $1::date is null) as due`, [state.lastDay, now, START_AFTER_MINUTES]);
    if (due!.due) await this.run().catch((error: unknown) => console.error(`Backup failed: ${clean(error)}`));
  }

  /** One at a time. Somebody asking during a backup gets that one. */
  run(): Promise<BackupState> {
    this.#running ??= this.#run().finally(() => { this.#running = null; });
    return this.#running;
  }

  async #run(): Promise<BackupState> {
    const state = await backupState(this.#pool);
    if (!state) throw new Error('Backups are not set up yet');
    const triedAt = new Date().toISOString();
    const work = await mkdtemp(join(tmpdir(), 'legion-backup-'));
    try {
      const b2 = await this.#open();
      let files = 0;
      let bytes = 0;
      const { rows: [dates] } = await this.#pool.query<{ today: string; yesterday: string }>('select current_date::text as today, (current_date - 1)::text as yesterday');
      // The unfinished day is saved too. The next backup saves it again, whole.
      const { rows: parts } = await this.#pool.query<{ day: string; country: string | null; category: string | null }>(
        `select distinct p.first_seen::date::text as day, p.country_code as country, (select min(c.category) from place_categories c where c.place_id = p.place_id) as category
         from places p where $1::date is null or p.first_seen >= $1::date + 1 order by 1, 2, 3`, [state.lastDay]);
      for (const part of parts) {
        const file = join(work, 'places.csv');
        await pipeline(Readable.from(exportCsv(this.#pool, { day: part.day, part: { country: part.country, category: part.category } })), createWriteStream(file, { mode: 0o600 }));
        bytes += await b2.upload(`places/${path(part.day)}/${countryFolder(part.country)}/${folder(part.category ?? 'other')}.csv`, file, 'text/csv; charset=utf-8');
        files += 1;
      }
      const dump = join(work, 'legion.dump');
      // Signed-in browsers are left out, so an old backup signs nobody in.
      await run('pg_dump', ['--format=custom', '--no-owner', '--exclude-table-data=sessions', `--file=${dump}`, this.#url], { timeout: 30 * 60_000 });
      await run('pg_restore', ['--list', dump], { maxBuffer: 16 * 1024 * 1024 });
      bytes += await b2.upload(`database/${path(dates!.today)}/legion.dump`, dump, 'application/octet-stream');
      return await this.#save({ ...state, lastDay: dates!.yesterday, okAt: new Date().toISOString(), bytes, files: files + 1, error: null, triedAt });
    } catch (error) {
      await this.#save({ ...state, error: clean(error).slice(0, 300), triedAt });
      throw new Error(clean(error));
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  /** Replaces the whole database with a backup. Nothing else may be using it, so the hub has to be stopped. Returns the file used. */
  async restore(day?: string): Promise<string> {
    const { rows: [others] } = await this.#pool.query<{ n: number }>(`select count(*) as n from pg_stat_activity where datname = current_database() and backend_type = 'client backend' and pid <> pg_backend_pid()`);
    if (others!.n) throw new Error('The hub is running. Stop it first: systemctl stop legion-hub');
    const b2 = await this.#open();
    const all = await this.list();
    const chosen = day ? all.find((f) => f.name === `database/${path(day)}/legion.dump`) : all[0];
    if (!chosen) throw new Error(day ? `There is no backup of ${day}` : 'The bucket has no backup yet');
    const work = await mkdtemp(join(tmpdir(), 'legion-restore-'));
    try {
      const dump = join(work, 'legion.dump');
      await b2.download(chosen.name, dump);
      const script = join(work, 'legion.sql');
      await run('pg_restore', ['--no-owner', `--file=${script}`, dump], { timeout: 60 * 60_000 });
      // Our own tables go first, not the ones the backup names: a General that began as an older version calls some constraints differently.
      // All or nothing: if anything fails, the database stays as it was.
      await run('psql', ['--no-psqlrc', '--quiet', '--single-transaction', '--set=ON_ERROR_STOP=1', `--dbname=${this.#url}`, `--command=${DROP_TABLES}`, `--file=${script}`], { timeout: 60 * 60_000, maxBuffer: 16 * 1024 * 1024 });
    } finally { await rm(work, { recursive: true, force: true }); }
    return chosen.name;
  }
}
