/** Compares the fleet's state with the rules below, opens and closes alerts, and tells the user's phone. */
import type pg from 'pg';
import { hostStats } from '../host.ts';
import type { Host } from '../protocol.ts';
import { backupState } from './backup.ts';
import { transaction } from './db.ts';
import { memoryShare, share } from './store.ts';

export const THRESHOLDS = {
  memory: [80, 90], swap: [50, 80], disk: [85, 95],
  cleanupHours: 2, offlineMinutes: 3, smallMemoryMb: 960,
  /** An open alert closes only this far below its threshold, so it does not flicker. */
  slack: 5,
} as const;

export interface Problem { key: string; level: 'warning' | 'critical'; worker: string | null; title: string; response: string }
export interface Machine { name: string; host: Host | null; online: boolean; isMaster: boolean }

/** The health rules for one machine. `open` holds the keys of alerts that are open now. */
export function machineProblems({ name, host: h, online, isMaster }: Machine, open: ReadonlySet<string>, now = Date.now()): Problem[] {
  if (!h || !online) return [];
  const problems: Problem[] = [];
  const add = (code: string, level: Problem['level'], title: string, response: string) =>
    problems.push({ key: `${code}:${name}`, level, worker: name, title, response });
  const filling = (code: string, used: number, [warning, critical]: readonly [number, number], what: string, response: string) => {
    const slack = open.has(`${code}:${name}`) ? THRESHOLDS.slack : 0;
    if (used >= warning - slack) add(code, used >= critical ? 'critical' : 'warning', `${what} is ${used}% full`, response);
  };
  filling('memory', memoryShare(h), THRESHOLDS.memory, 'Memory',
    isMaster ? 'Give the master more memory if this stays' : 'Restarts its browser between searches; holds new searches at 95%');
  filling('swap', share(h.swapUsedMb, h.swapTotalMb), THRESHOLDS.swap, 'Swap',
    isMaster ? 'Give the master more memory if this stays' : 'Restarts its browser between searches; holds new searches at 80%');
  filling('disk', share(h.diskUsedMb, h.diskTotalMb), THRESHOLDS.disk, 'Disk', 'Free some space, or give it a larger disk');
  if (h.memoryTotalMb < THRESHOLDS.smallMemoryMb) {
    add('small-memory', 'warning', `Only ${h.memoryTotalMb} MB of memory`, 'Searches may be stopped halfway. Give it at least 1 GB');
  }
  if (h.lastMemoryKillAt && now - Date.parse(h.lastMemoryKillAt) < 24 * 3600_000) {
    add('memory-kill', 'critical', 'Hit its memory limit and was stopped', 'Restarted by itself, and its search went back to the queue');
  }
  if (h.lastCleanupAt && now - Date.parse(h.lastCleanupAt) > THRESHOLDS.cleanupHours * 3600_000) {
    add('cleanup', 'warning', `Memory cleanup has not run for ${Math.floor((now - Date.parse(h.lastCleanupAt)) / 3600_000)} hours`, 'Restarts the worker after its current search');
  }
  return problems;
}

export class AlertMonitor {
  readonly #pool: pg.Pool;
  readonly #startedAt = Date.now();
  readonly #notify: (message: string, critical: boolean) => Promise<unknown>;
  #master: Host | null = null;

  constructor(pool: pg.Pool, notify?: (message: string, critical: boolean) => Promise<unknown>) {
    this.#pool = pool;
    this.#notify = notify ?? ((message, critical) => sendToPhone(pool, message, critical));
  }

  get master(): Host | null { return this.#master; }

  async check(): Promise<void> {
    this.#master = await hostStats().catch(() => null);
    const news = await transaction(this.#pool, async (tx) => {
      // One check at a time, so nobody is told twice.
      await tx.query(`select pg_advisory_xact_lock(hashtext('legion-alerts'))`);
      const { rows: open } = await tx.query<{ id: number; key: string; level: string; title: string }>('select id, key, level, title from alerts where resolved_at is null');
      const problems = await this.#problems(tx, new Set(open.map((a) => a.key)));
      const current = new Map(problems.map((p) => [p.key, p]));
      await tx.query('update alerts set resolved_at = now() where id = any($1::bigint[])', [open.filter((a) => !current.has(a.key)).map((a) => a.id)]);
      const fresh: Problem[] = [];
      for (const p of problems) {
        const before = open.find((a) => a.key === p.key);
        const worse = before?.level === 'warning' && p.level === 'critical';
        if (!before || worse) fresh.push(p);
        if (!before) {
          await tx.query('insert into alerts (key, level, worker, title, response) values ($1, $2, $3, $4, $5)', [p.key, p.level, p.worker, p.title, p.response]);
        } else {
          await tx.query('update alerts set level = $2, title = $3, response = $4, acknowledged = acknowledged and not $5 where id = $1', [before.id, p.level, p.title, p.response, worse]);
        }
      }
      // A cleanup that stopped running means the worker is stuck in some way: start it afresh.
      const stuck = fresh.filter((p) => p.key.startsWith('cleanup:')).map((p) => p.worker);
      await tx.query('update workers set restart_requested = true where name = any($1::text[])', [stuck]);
      return fresh;
    });
    for (const p of news) {
      const message = `${p.worker ? `${p.worker}: ` : ''}${p.title}. ${p.response}.`;
      console.warn(`[${p.level}] ${message}`);
      await this.#notify(message, p.level === 'critical').catch((error: Error) => console.error(`Alert not delivered: ${error.message}`));
    }
  }

  async #problems(db: pg.PoolClient, open: ReadonlySet<string>): Promise<Problem[]> {
    const problems: Problem[] = [];
    const { rows: workers } = await db.query<{ name: string; host: Host | null; age: number | null; paused: boolean; pause_reason: string | null }>(
      'select name, host, extract(epoch from now() - last_seen)::float as age, paused, pause_reason from workers order by name');
    // After the hub itself was down, give workers a moment to report before calling them offline.
    const settled = Date.now() - this.#startedAt > 60_000;
    for (const w of workers) {
      const online = w.age !== null && w.age < THRESHOLDS.offlineMinutes * 60;
      if (w.age !== null && !online && !w.paused && (settled || open.has(`offline:${w.name}`))) {
        problems.push({ key: `offline:${w.name}`, level: 'critical', worker: w.name, title: 'Stopped answering', response: 'Its search went back to the queue. Check that the VPS is on and online' });
      }
      if (w.paused && w.pause_reason === 'consent') {
        problems.push({ key: `consent:${w.name}`, level: 'warning', worker: w.name, title: 'Could not get past Google’s cookie page', response: 'Paused this worker. Its searches go to the others' });
      }
      problems.push(...machineProblems({ name: w.name, host: w.host?.swapTotalMb === undefined ? null : w.host, online, isMaster: false }, open));
    }
    problems.push(...machineProblems({ name: 'master', host: this.#master, online: true, isMaster: true }, open));

    const { rows: blocked } = await db.query<{ key: string; daily_limit: number; worker: string | null }>(
      `select e.key, e.daily_limit, (select b.worker from blocks b where b.egress_key = e.key order by b.id desc limit 1) as worker
       from egress e where e.blocked_until > now()`);
    for (const e of blocked) {
      problems.push({ key: `blocked:${e.key}`, level: 'critical', worker: e.worker, title: 'Google showed a CAPTCHA or block page', response: `Resting the IP "${e.key}" for 24 hours and halved its limit to ${e.daily_limit} a day` });
    }
    const { rows: [paused] } = await db.query<{ value: string }>(`select value from settings where key = 'paused' and value <> '"Paused by you"'`);
    if (paused) problems.push({ key: 'paused', level: 'critical', worker: null, title: `Fleet stopped: ${paused.value}`, response: 'Waiting for you to resume it' });
    const backup = await backupState(db);
    if (backup?.error) {
      const late = Date.now() - Date.parse(backup.okAt ?? backup.since) > 48 * 3600_000;
      problems.push({ key: 'backup', level: late ? 'critical' : 'warning', worker: null, title: late ? 'No backup for 2 days' : 'The backup failed', response: `Trying again every hour. ${backup.error}` });
    }
    const { rowCount: idle } = await db.query(
      `select 1 from workers where state = 'no_jobs' and last_seen > now() - interval '1 minute' and not exists (select 1 from jobs where status in ('pending', 'leased')) limit 1`);
    if (idle) problems.push({ key: 'finished', level: 'warning', worker: null, title: 'Everything chosen has been collected', response: 'Choose more categories or smaller towns on the Places page' });
    return problems;
  }
}

/** Phone alerts go to the address saved on the dashboard: an ntfy topic, or anything that takes a plain-text POST. */
export async function sendToPhone(pool: pg.Pool, message: string, critical = false): Promise<boolean> {
  const { rows: [row] } = await pool.query<{ value: string }>(`select value from settings where key = 'notify'`);
  const url = row?.value ?? process.env.LEGION_NOTIFY_URL;
  if (!url) return false;
  const response = await fetch(url, {
    method: 'POST', body: message, signal: AbortSignal.timeout(10_000), headers: { title: 'Legion', priority: critical ? 'high' : 'default' },
  });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  return true;
}
