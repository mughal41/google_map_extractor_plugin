/** Every rule about who may search what, and when, lives here and runs inside a database transaction. */
import { countryCode, townAt } from '../plan/towns.ts';
import { fillGaps } from './gaps.ts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { ClaimResponse, Completion, Failure, Host, Place } from '../protocol.ts';
import { CATEGORIES, FIRST_CLUSTERS, FIRST_PLANS } from '../plan/categories.ts';
import { planWorld } from '../plan/cities.ts';
import { isOpen, secondsUntilOpen, type Schedule } from '../plan/schedule.ts';
import { BASE_ZOOM, childTiles } from '../plan/tiles.ts';
import { transaction, type Tx } from './db.ts';

export const RULES = {
  leaseSeconds: 180,
  maxAttempts: 5,
  gapSeconds: [60, 90],
  blockHours: 24,
  minDailyLimit: 20,
  /** Blocks across the fleet in 7 days that stop everything. */
  blocksBeforePause: 2,
  driftsBeforePause: 3,
  retryMinutes: 5,
  maxPollSeconds: 10,
  /** Searches that failed five times get another round after a day, at most this often. */
  retryRounds: 3,
  /** No new search above these, so a full machine is not pushed over the edge. */
  holdAtMemory: 95,
  holdAtSwap: 80,
} as const;

export interface Worker { name: string; egress_key: string; paused: boolean; schedule: Schedule | null; focus: string | null; cluster: string | null; categories: string[] | null }
/** How the master reaches a VPS over SSH. */
export interface Link { address: string; port: number; user: string; hostKey: string;
  /** In an LXD container of its own. Links from before there were containers do not say. */
  container?: boolean }
type Level = 'info' | 'warning' | 'critical';
export interface CategoryRow { id: string; query: string; tier: number; position: number; enabled: boolean }

export const share = (used: number | null | undefined, total: number | null | undefined): number => (used && total ? Math.round((used / total) * 100) : 0);
/** The tighter of the machine's memory and the service's own limit. */
export const memoryShare = (h: Host): number => Math.max(share(h.memoryUsedMb, h.memoryTotalMb), share(h.serviceUsedMb, h.serviceLimitMb));

export async function setting<T>(db: pg.Pool | Tx, key: string): Promise<T | null> {
  const { rows } = await db.query<{ value: T }>('select value from settings where key = $1', [key]);
  return rows[0]?.value ?? null;
}
/** Towns with fewer people are left out, unless prioritized. */
export const smallestTown = async (db: pg.Pool | Tx): Promise<number> => (await setting<{ minPopulation: number }>(db, 'collect'))?.minPopulation ?? 0;
export const fleetSchedule = (db: pg.Pool | Tx) => setting<Schedule>(db, 'schedule');
export const categoryRows = async (db: pg.Pool | Tx): Promise<CategoryRow[]> =>
  (await db.query<CategoryRow>('select id, query, tier, position, enabled from categories order by tier, position')).rows;

/** One category in one town. */
export type Unit = { area_id: number; category: string; planned: boolean };
/** What is left, in the order it is collected: town by town, and in each town group by group, category by category. */
const unfinishedUnits = async (db: pg.Pool | Tx, categories: CategoryRow[], where: string, first: string, values: unknown[]): Promise<Unit[]> => (await db.query<Unit>(
  `select a.id as area_id, c.id as category, u.area_id is not null as planned
   from areas a cross join unnest($1::text[], $2::int[]) with ordinality as c(id, tier, n)
        left join units u on u.area_id = a.id and u.category = c.id
   where a.within is null and u.finished is not true and ${where} order by ${first} a.id, c.tier, c.n limit 50`,
  [categories.map((c) => c.id), categories.map((c) => c.tier), ...values])).rows;
const COUNTRY_ORDER = 'select name from countries where not skipped order by prioritized desc nulls last, position';

/** What a soldier does first. Without either it follows the campaign plan. */
export interface Preference { focus?: string | null; cluster?: string | null; categories?: string[] | null }
export interface Plan extends Required<Preference> { id: string; name: string; schedule: Schedule | null; ready: boolean }

/** The one place that decides the order: a soldier's own country, prioritized towns, then every country in turn. In each, its cluster or chosen categories go first. */
export async function* unitsInOrder(db: pg.Pool | Tx, categories: CategoryRow[], { focus, cluster, categories: chosen }: Preference = {}): AsyncGenerator<Unit[]> {
  const smallest = await smallestTown(db);
  const mix = chosen?.length ? chosen : cluster ? (await db.query<{ categories: string[] }>('select categories from clusters where id = $1', [cluster])).rows[0]?.categories ?? [] : [];
  const own = categories.filter((c) => mix.includes(c.id));
  const passes = own.length ? [own, categories] : [categories];
  if (focus) for (const pass of passes) yield unfinishedUnits(db, pass, 'a.country = $3 and a.population >= $4', '', [focus, smallest]);
  for (const pass of passes) yield unfinishedUnits(db, pass, 'a.prioritized is not null', 'a.prioritized desc,', []);
  for (const { name } of (await db.query<{ name: string }>(COUNTRY_ORDER)).rows) {
    for (const pass of passes) yield unfinishedUnits(db, pass, 'a.country = $3 and a.population >= $4', '', [name, smallest]);
  }
}

export class StaleLeaseError extends Error {}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export class Store {
  readonly pool: pg.Pool;

  constructor(pool: pg.Pool) { this.pool = pool; }

  async addWorker(name: string, egress: string): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await transaction(this.pool, async (tx) => {
      await tx.query('insert into egress (key) values ($1) on conflict do nothing', [egress]);
      await tx.query(
        `insert into workers (name, token_hash, egress_key) values ($1, $2, $3)
         on conflict (name) do update set token_hash = excluded.token_hash, egress_key = excluded.egress_key,
                -- A fresh installation gets another try at the cookie page. A pause by a person stays.
                paused = workers.paused and workers.pause_reason is distinct from 'consent', pause_reason = nullif(workers.pause_reason, 'consent')`,
        [name, hashToken(token), egress]);
    });
    return token;
  }

  async workerExists(name: string): Promise<boolean> {
    return Boolean((await this.pool.query('select 1 from workers where name = $1', [name])).rowCount);
  }

  async authenticate(token: string): Promise<Worker | null> {
    const { rows } = await this.pool.query<Worker>(
      'select w.name, w.egress_key, w.paused, p.schedule, p.focus, p.cluster, p.categories from workers w left join plans p on p.id = w.plan where w.token_hash = $1', [hashToken(token)]);
    return rows[0] ?? null;
  }

  /** Loads every category, country and town, once. */
  async loadWorld(world = planWorld): Promise<void> {
    if (!(await this.pool.query('select 1 from categories limit 1')).rowCount) {
      const groups = (await setting<{ tiers?: number[] }>(this.pool, 'collect'))?.tiers ?? [1];
      await this.pool.query('insert into categories (id, query, tier, position, enabled) select * from unnest($1::text[], $2::text[], $3::int[], $4::int[], $5::bool[])',
        [CATEGORIES.map((c) => c.id), CATEGORIES.map((c) => c.query), CATEGORIES.map((c) => c.tier), CATEGORIES.map((_, i) => i), CATEGORIES.map((c) => groups.includes(c.tier))]);
    }
    // Once only, so that removing them is final.
    if (!await setting(this.pool, 'first-clusters')) {
      for (const k of FIRST_CLUSTERS) {
        await this.pool.query('insert into clusters (id, name, categories) select $1, $2, array(select c.id from categories c where c.id = any($3::text[])) on conflict do nothing', [k.id, k.name, k.categories]);
      }
      await this.#set('first-clusters', true);
    }
    if (!await setting(this.pool, 'first-plans')) {
      for (const p of FIRST_PLANS) {
        await this.pool.query('insert into plans (id, name, cluster, schedule, ready) select $1, $2, $3, $4, true where $3::text is null or exists (select 1 from clusters where id = $3) on conflict do nothing',
          [p.id, p.name, p.cluster, p.schedule && JSON.stringify(p.schedule)]);
      }
      await this.#set('first-plans', true);
    }
    if ((await this.pool.query('select 1 from areas limit 1')).rowCount) return;
    const { countries, areas } = world();
    await transaction(this.pool, async (tx) => {
      await tx.query('insert into countries (name, position) select * from unnest($1::text[], $2::int[])', [countries, countries.map((_, i) => i)]);
      for (let i = 0; i < areas.length; i += 10_000) {
        await tx.query(
          `insert into areas (id, country, name, population, tiles, within)
           select id, country, name, population, array(select jsonb_array_elements_text(tiles)::int), within
           from jsonb_to_recordset($1::jsonb) as r(id int, country text, name text, population int, tiles jsonb, within int)`,
          [JSON.stringify(areas.slice(i, i + 10_000))]);
      }
    });
    await this.pool.query('analyze areas');
  }

  async #set(key: string, value: unknown): Promise<void> {
    if (value === null) await this.pool.query('delete from settings where key = $1', [key]);
    else await this.pool.query('insert into settings values ($1, $2) on conflict (key) do update set value = excluded.value', [key, JSON.stringify(value)]);
  }

  setSmallestTown(minPopulation: number): Promise<void> { return this.#set('collect', { minPopulation }); }

  /** Adds a category at the end of its group. Returns null when that search already exists. */
  async addCategory(query: string, tier: number): Promise<string | null> {
    const base = query.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'category';
    const { rows: [row] } = await this.pool.query<{ id: string }>(
      `insert into categories (id, query, tier, position)
       select case when exists (select 1 from categories where id = $1) or exists (select 1 from jobs where category = $1) then $1 || '_' || substr(md5(random()::text), 1, 4) else $1 end,
              $2, $3, coalesce(max(position), 0) + 1 from categories
       on conflict (query) do nothing returning id`, [base, query, tier]);
    if (row) await this.#event(this.pool, 'info', 'CATEGORY', `${query} was added`);
    return row?.id ?? null;
  }

  /** Changes a category. A new search phrase applies to searches that have not run yet. */
  async updateCategory(id: string, change: { query?: string | undefined; tier?: number | undefined; enabled?: boolean | undefined; before?: string | null | undefined }): Promise<boolean> {
    return transaction(this.pool, async (tx) => {
      const { rows: [old] } = await tx.query<CategoryRow>('select * from categories where id = $1 for update', [id]);
      if (!old) return false;
      const tier = change.tier ?? old.tier;
      let position = old.position;
      if (change.before !== undefined || tier !== old.tier) {
        const { rows: others } = await tx.query<{ id: string; position: number }>('select id, position from categories where tier = $1 and id <> $2 order by position', [tier, id]);
        const at = change.before ? others.findIndex((c) => c.id === change.before) : -1;
        const next = others[at]?.position;
        const previous = others[at < 0 ? others.length - 1 : at - 1]?.position;
        position = next === undefined ? (previous ?? 0) + 1 : previous === undefined ? next - 1 : (previous + next) / 2;
      }
      await tx.query('update categories set query = $2, tier = $3, enabled = $4, position = $5 where id = $1', [id, change.query ?? old.query, tier, change.enabled ?? old.enabled, position]);
      if (change.query && change.query !== old.query) {
        await tx.query(`update jobs set query = $2 where category = $1 and status in ('pending', 'failed')`, [id, change.query]);
        await this.#event(tx, 'info', 'CATEGORY', `${old.query} is now ${change.query}`);
      }
      if (change.enabled !== undefined && change.enabled !== old.enabled) await this.#event(tx, 'info', 'CATEGORY', `${old.query} ${change.enabled ? 'will be collected' : 'is switched off'}`);
      return true;
    });
  }

  /** Only a category without results can go. One with results can be switched off, which keeps them. Returns what is needed to undo it. */
  async removeCategory(id: string): Promise<CategoryRow | null> {
    return transaction(this.pool, async (tx) => {
      const { rows: [row] } = await tx.query<CategoryRow>(
        `delete from categories where id = $1 and not exists (select 1 from jobs where category = $1 and status in ('done', 'leased')) returning id, query, tier, position, enabled`, [id]);
      if (!row) return null;
      await tx.query('delete from jobs where category = $1', [id]);
      await tx.query('delete from units where category = $1', [id]);
      await this.#event(tx, 'info', 'CATEGORY', `${row.query} was removed`);
      return row;
    });
  }

  /** Puts a removed category back where it was. */
  async restoreCategory(row: CategoryRow): Promise<boolean> {
    const { rowCount } = await this.pool.query('insert into categories (id, query, tier, position, enabled) values ($1, $2, $3, $4, $5) on conflict do nothing', [row.id, row.query, row.tier, row.position, row.enabled]);
    if (rowCount) await this.#event(this.pool, 'info', 'CATEGORY', `${row.query} is back`);
    return Boolean(rowCount);
  }

  /** Switches several categories at once, as a cluster does. */
  async enableCategories(on: string[], off: string[]): Promise<boolean> {
    const { rows } = await this.pool.query<{ query: string; enabled: boolean }>(
      'update categories set enabled = id = any($1::text[]) where (id = any($1::text[]) and not enabled) or (id = any($2::text[]) and enabled and not id = any($1::text[])) returning query, enabled', [on, off]);
    for (const value of [true, false]) {
      const names = rows.filter((r) => r.enabled === value).map((r) => r.query);
      if (names.length) await this.#event(this.pool, 'info', 'CATEGORY', `${new Intl.ListFormat('en').format(names)} ${value ? 'will be collected' : names.length > 1 ? 'are switched off' : 'is switched off'}`);
    }
    return rows.length > 0;
  }

  /** Adds a cluster, or changes the one with this id. Null when another one has the name. */
  async saveCluster({ id, name, categories }: { id?: string | undefined; name: string; categories: string[] }): Promise<string | null> {
    const { rows: [known] } = await this.pool.query<{ n: number }>('select count(*) as n from categories where id = any($1::text[])', [categories]);
    if (known!.n !== new Set(categories).size) throw new Error('A category of this cluster is gone');
    const { rows: [taken] } = await this.pool.query('select 1 from clusters where lower(name) = lower($1) and id is distinct from $2', [name, id ?? null]);
    if (taken) return null;
    const { rows: [row] } = await this.pool.query<{ id: string }>(
      'insert into clusters (id, name, categories) values ($1, $2, $3) on conflict (id) do update set name = excluded.name, categories = excluded.categories returning id', [id ?? randomUUID().slice(0, 8), name, categories]);
    return row!.id;
  }

  /** Returns what was removed, to undo it. */
  async removeCluster(id: string): Promise<{ id: string; name: string; categories: string[] } | null> {
    return (await this.pool.query<{ id: string; name: string; categories: string[] }>('delete from clusters where id = $1 returning id, name, categories', [id])).rows[0] ?? null;
  }

  setFleetSchedule(schedule: Schedule | null): Promise<void> { return this.#set('schedule', schedule); }

  /** Adds a plan, or changes the one with this id for every soldier that has it. Null when another one has the name. */
  async savePlan({ id, name, cluster, categories, focus, schedule }: Omit<Plan, 'id' | 'ready' | 'categories'> & { id?: string | undefined; categories?: string[] }): Promise<string | null> {
    const { rows: [known] } = await this.pool.query<{ ok: boolean; taken: boolean }>(
      `select ($1::text is null or exists (select 1 from countries where name = $1)) and ($2::text is null or exists (select 1 from clusters where id = $2))
                and not exists (select 1 from unnest($5::text[]) x where not exists (select 1 from categories where id = x)) as ok,
              exists (select 1 from plans where lower(name) = lower($3) and id is distinct from $4) as taken`, [focus, cluster, name, id ?? null, categories ?? []]);
    if (!known!.ok) throw new Error('The country, cluster or a category of this plan is gone');
    if (known!.taken) return null;
    const { rows: [saved] } = await this.pool.query<{ id: string }>(
      `insert into plans (id, name, cluster, focus, schedule, categories) values ($1, $2, $3, $4, $5, $6)
       on conflict (id) do update set name = excluded.name, cluster = excluded.cluster, focus = excluded.focus, schedule = excluded.schedule, categories = excluded.categories returning id`,
      [id ?? randomUUID().slice(0, 8), name, cluster, focus, schedule && JSON.stringify(schedule), categories ?? []]);
    await this.#event(this.pool, 'info', 'PLAN', `The plan "${name}" was saved`);
    return saved!.id;
  }

  /** Its soldiers go back to the standard plan. Returns what is needed to undo it. */
  async removePlan(id: string): Promise<{ plan: Plan; soldiers: string[] } | null> {
    return transaction(this.pool, async (tx) => {
      const { rows: soldiers } = await tx.query<{ name: string }>('select name from workers where plan = $1 order by name for update', [id]);
      const { rows: [plan] } = await tx.query<Plan>('delete from plans where id = $1 returning id, name, cluster, categories, focus, schedule, ready', [id]);
      if (!plan) return null;
      await this.#event(tx, 'info', 'PLAN', `The plan "${plan.name}" was removed`);
      return { plan, soldiers: soldiers.map((w) => w.name) };
    });
  }

  async restorePlan(plan: Plan, soldiers: string[]): Promise<boolean> {
    return transaction(this.pool, async (tx) => {
      const { rowCount } = await tx.query('insert into plans (id, name, cluster, focus, schedule, ready, categories) values ($1, $2, $3, $4, $5, $6, $7) on conflict do nothing',
        [plan.id, plan.name, plan.cluster, plan.focus, plan.schedule && JSON.stringify(plan.schedule), plan.ready, plan.categories ?? []]);
      if (rowCount) await tx.query('update workers set plan = $1 where name = any($2::text[]) and plan is null', [plan.id, soldiers]);
      return Boolean(rowCount);
    });
  }

  /** Gives soldiers their plans, all or none. Null is the standard plan. */
  async givePlans(gives: { name: string; plan: string | null }[]): Promise<boolean> {
    return transaction(this.pool, async (tx) => {
      const { rows: [known] } = await tx.query<{ ok: boolean }>(
        `select not exists (select 1 from unnest($1::text[]) x where not exists (select 1 from workers where name = x))
            and not exists (select 1 from unnest($2::text[]) x where x is not null and not exists (select 1 from plans where id = x)) as ok`,
        [gives.map((g) => g.name), gives.map((g) => g.plan)]);
      if (!known?.ok) return false;
      for (const { name, plan } of gives) {
        const { rowCount } = await tx.query('update workers set plan = $2 where name = $1 and plan is distinct from $2', [name, plan]);
        if (rowCount) await this.#event(tx, 'info', 'PLAN', `${name} has a new plan`, name);
      }
      return true;
    });
  }

  async links(): Promise<{ name: string; link: Link }[]> {
    return (await this.pool.query<{ name: string; link: Link }>('select name, link from workers where link is not null')).rows;
  }

  async setLink(name: string, link: Link): Promise<void> {
    await this.pool.query('update workers set link = $2 where name = $1', [name, JSON.stringify(link)]);
  }

  /** The name of the limit an IP already falls under, if a worker browses from it. */
  async workersOn(egress: string): Promise<string[]> {
    return (await this.pool.query<{ name: string }>('select name from workers where egress_key = $1 order by name', [egress])).rows.map((r) => r.name);
  }

  async egressAt(address: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ key: string }>('select key from egress e where address = $1 and exists (select 1 from workers w where w.egress_key = e.key) limit 1', [address]);
    return rows[0]?.key ?? null;
  }

  async egressOf(name: string): Promise<string | null> {
    return (await this.pool.query<{ key: string }>('select egress_key as key from workers where name = $1', [name])).rows[0]?.key ?? null;
  }

  /** The limit of workers without a link of their own, which run next to the hub. Null when there are none, or several. */
  async onlyLocalEgress(): Promise<string | null> {
    const { rows } = await this.pool.query<{ key: string }>('select distinct egress_key as key from workers where link is null');
    return rows.length === 1 ? rows[0]!.key : null;
  }

  async isOnline(name: string): Promise<boolean> {
    return Boolean((await this.pool.query(`select 1 from workers where name = $1 and last_seen > now() - interval '30 seconds'`, [name])).rowCount);
  }

  async workerNames(): Promise<string[]> { return (await this.pool.query<{ name: string }>('select name from workers')).rows.map((w) => w.name); }

  /** Takes a worker out of the fleet. Its search goes back to the queue; everything it found stays. */
  async removeWorker(name: string): Promise<boolean> {
    return transaction(this.pool, async (tx) => {
      await tx.query(`update jobs set status = 'pending', worker = null, lease_token = null, lease_until = null where status = 'leased' and worker = $1`, [name]);
      const { rowCount } = await tx.query('delete from workers where name = $1', [name]);
      if (rowCount) await this.#event(tx, 'info', 'REMOVED', `${name} left the fleet`);
      return Boolean(rowCount);
    });
  }

  /** The latest prioritized country goes first. */
  async prioritizeCountry(name: string, on: boolean): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `update countries set prioritized = case when $2 then now() end, skipped = skipped and not $2 where name = $1`, [name, on]);
    if (rowCount) await this.#event(this.pool, 'info', 'PRIORITY', on ? `${name} moved to the front` : `${name} went back to its usual place`);
    return Boolean(rowCount);
  }

  /** Prioritized towns come before every country. One that shares its area moves the town it is collected with. */
  async prioritizeTown(id: number, on: boolean): Promise<boolean> {
    const { rows: [town] } = await this.pool.query<{ name: string }>(
      `update areas set prioritized = case when $2 then now() end where id = (select coalesce(within, id) from areas where id = $1) returning name`, [id, on]);
    if (town) await this.#event(this.pool, 'info', 'PRIORITY', on ? `${town.name} moved to the front` : `${town.name} went back to its usual place`);
    return Boolean(town);
  }

  async skipCountry(name: string, on: boolean): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `update countries set skipped = $2, prioritized = case when $2 then null else prioritized end where name = $1`, [name, on]);
    if (rowCount) await this.#event(this.pool, 'info', 'SKIP', on ? `${name} will be skipped` : `${name} will be collected`);
    return Boolean(rowCount);
  }

  async claim(worker: Worker, host: Host): Promise<ClaimResponse> {
    await this.reapExpired();
    return transaction(this.pool, async (tx) => {
      const wait = async (seconds: number, reason: string): Promise<ClaimResponse> => {
        await tx.query(
          `update workers set last_seen = now(), host = $2, state = $3, state_until = now() + make_interval(secs => $4) where name = $1`,
          [worker.name, JSON.stringify(host), reason, seconds]);
        return { job: null, waitSeconds: Math.min(Math.max(1, Math.ceil(seconds)), RULES.maxPollSeconds), reason, restart: false };
      };

      // A worker asking for work has none, so anything it still holds was lost in a restart.
      await tx.query(
        `update jobs set status = 'pending', attempts = greatest(0, attempts - 1), worker = null, lease_token = null, lease_until = null
         where status = 'leased' and worker = $1`, [worker.name]);

      const { rowCount: restart } = await tx.query('update workers set restart_requested = false where name = $1 and restart_requested', [worker.name]);
      if (restart) return { ...await wait(1, 'restarting'), restart: true };

      if (await this.#pausedReason(tx) !== null) return wait(RULES.maxPollSeconds, 'fleet_paused');
      if (worker.paused) return wait(RULES.maxPollSeconds, 'paused');
      if (host.network) worker = { ...worker, egress_key: await this.#placeBehindIp(tx, worker, host.network) };
      const schedule = worker.schedule ?? await fleetSchedule(tx);
      if (schedule && !isOpen(schedule, new Date())) return wait(secondsUntilOpen(schedule, new Date()), 'off_hours');

      if (memoryShare(host) >= RULES.holdAtMemory || share(host.swapUsedMb, host.swapTotalMb) >= RULES.holdAtSwap) return wait(RULES.maxPollSeconds, 'low_memory');

      // Locking the egress row serialises every worker behind the same IP.
      await tx.query('select 1 from egress where key = $1 for update', [worker.egress_key]);
      await tx.query(
        `update egress set day = current_date, used = 0 where key = $1 and day <> current_date`, [worker.egress_key]);
      await tx.query(
        `update egress e set daily_limit = least(max_limit, ceil(daily_limit * 1.1)::int), limit_raised_at = now()
         where key = $1 and limit_raised_at < now() - interval '7 days'
           and not exists (select 1 from blocks b where b.egress_key = e.key and b.at > now() - interval '7 days')`,
        [worker.egress_key]);
      const { rows: [egress] } = await tx.query<{ full: boolean; blocked: number; gap: number; midnight: number }>(
        `select used >= daily_limit as full,
                coalesce(extract(epoch from blocked_until - now()), 0)::float as blocked,
                extract(epoch from next_allowed_at - now())::float as gap,
                extract(epoch from (current_date + 1)::timestamptz - now())::float as midnight
         from egress where key = $1`, [worker.egress_key]);
      if (!egress) throw new Error(`Missing egress ${worker.egress_key}`);
      if (egress.blocked > 0) return wait(egress.blocked, 'blocked');
      if (egress.full) return wait(egress.midnight, 'limit_reached');
      if (egress.gap > 0) return wait(egress.gap, 'cooling_down');

      const job = await this.#leaseNext(tx, worker);
      if (!job) return wait(RULES.maxPollSeconds, 'no_jobs');

      const [min, max] = RULES.gapSeconds;
      await tx.query(
        `update egress set used = used + 1, next_allowed_at = now() + make_interval(secs => $2) where key = $1`,
        [worker.egress_key, min + Math.random() * (max - min)]);
      await tx.query(
        `update workers set last_seen = now(), host = $2, state = 'searching', state_until = null where name = $1`,
        [worker.name, JSON.stringify(host)]);
      return {
        job: {
          id: job.id, leaseToken: job.lease_token, category: job.category, query: job.query,
          city: job.city, country: job.country, tile: { z: job.z, x: job.x, y: job.y },
        },
        waitSeconds: 0,
        reason: null,
        restart: false,
      };
    });
  }

  /** Limits belong to public IPs, so a worker follows the IP it really has. Whatever it moves to starts no freer than where it was. */
  async #placeBehindIp(tx: Tx, worker: Worker, { ip, country }: { ip: string; country: string }): Promise<string> {
    // One home or server has a whole range of IPv6 addresses.
    const address = ip.includes(':') ? `${ip.split(':').slice(0, 4).join(':')}::` : ip;
    const { rows: [own] } = await tx.query<{ address: string | null; alone: boolean }>(
      'select address, not exists (select 1 from workers w where w.egress_key = e.key and w.name <> $2) as alone from egress e where key = $1 for update', [worker.egress_key, worker.name]);
    if (!own || own.address === address) return worker.egress_key;
    const { rows: [known] } = await tx.query<{ key: string }>(
      'select key from egress e where address = $1 and exists (select 1 from workers w where w.egress_key = e.key) order by key limit 1', [address]);
    if (!known && (!own.address || own.alone)) {
      await tx.query('update egress set address = $2, country = $3 where key = $1', [worker.egress_key, address, country]);
      return worker.egress_key;
    }
    let key = known?.key;
    if (key) {
      await tx.query('update egress set used = case when day = current_date then used else 0 end + (select case when day = current_date then used else 0 end from egress where key = $2), day = current_date where key = $1 and $3', [key, worker.egress_key, own.alone]);
    } else {
      const { rows: taken } = await tx.query<{ key: string }>('select key from egress');
      key = worker.name;
      for (let n = 2; taken.some((e) => e.key === key); n += 1) key = `${worker.name}-${n}`;
      await tx.query(
        `insert into egress (key, address, country, day, used, daily_limit, max_limit, blocked_until, limit_raised_at)
         select $1, $3, $4, day, used, daily_limit, max_limit, blocked_until, limit_raised_at from egress where key = $2`, [key, worker.egress_key, address, country]);
    }
    await tx.query('update workers set egress_key = $2 where name = $1', [worker.name, key]);
    await this.#event(tx, 'info', 'IP', known ? `${worker.name} browses from the same IP as "${key}", so it shares that daily limit` : `${worker.name} has a public IP of its own, so it gets a daily limit of its own`, worker.name);
    return key;
  }

  async heartbeat(worker: Worker, jobId: number, leaseToken: string, host: Host): Promise<void> {
    const { rowCount } = await this.pool.query(
      `update jobs set lease_until = now() + make_interval(secs => $4)
       where id = $1 and lease_token = $2 and worker = $3 and status = 'leased'`,
      [jobId, leaseToken, worker.name, RULES.leaseSeconds]);
    if (!rowCount) throw new StaleLeaseError();
    await this.pool.query('update workers set last_seen = now(), host = $2 where name = $1', [worker.name, JSON.stringify(host)]);
  }

  async complete(worker: Worker, result: Completion): Promise<{ added: number }> {
    return transaction(this.pool, async (tx) => {
      const job = await this.#lockLease(tx, worker, result.jobId, result.leaseToken);
      // Sorted so that two workers saving overlapping places lock rows in the same order.
      const places = [...new Map(result.places.map((p) => [p.placeId, p])).values()]
        .sort((a, b) => (a.placeId < b.placeId ? -1 : 1));
      const added = await this.#savePlaces(tx, places, job.category, worker.name);
      await tx.query(
        `update jobs set status = 'done', finished_at = now(), lease_token = null, lease_until = null, last_error = null,
                pages = $2, found = $3, added = $4, saturated = $5, done_by = $6 where id = $1`,
        [job.id, result.pages, places.length, added, result.saturated, worker.name]);
      if (result.saturated) {
        // Google stops at about 120 results, so a full tile hides places. Search its quarters too.
        for (const child of childTiles(job)) {
          await tx.query(
            `insert into jobs (area_id, category, query, z, x, y)
             select area_id, category, query, $2, $3, $4 from jobs where id = $1
             on conflict (category, z, x, y) do nothing`, [job.id, child.z, child.x, child.y]);
        }
      }
      await tx.query('update workers set last_seen = now() where name = $1', [worker.name]);
      return { added };
    });
  }

  async fail(worker: Worker, failure: Failure): Promise<void> {
    await transaction(this.pool, async (tx) => {
      const job = await this.#lockLease(tx, worker, failure.jobId, failure.leaseToken);
      // These say nothing about the job itself, so they do not use up one of its attempts.
      const blameless = ['BLOCKED', 'CONSENT_REQUIRED', 'SHUTDOWN'].includes(failure.code);
      const attempts = blameless ? Math.max(0, job.attempts - 1) : job.attempts;
      const giveUp = attempts >= RULES.maxAttempts;
      await tx.query(
        `update jobs set status = $2, attempts = $3, lease_token = null, lease_until = null, worker = null,
                last_error = $4, not_before = now() + make_interval(mins => $5) where id = $1`,
        [job.id, giveUp ? 'failed' : 'pending', attempts, `${failure.code}: ${failure.message}`, blameless ? 0 : RULES.retryMinutes]);
      await tx.query('update workers set last_seen = now() where name = $1', [worker.name]);
      if (failure.code === 'SHUTDOWN') return;
      await this.#event(tx, failure.code === 'BLOCKED' ? 'critical' : 'warning', failure.code, `${job.query} in ${job.city}: ${failure.message}`, worker.name);

      if (failure.code === 'BLOCKED') {
        await tx.query('insert into blocks (egress_key, worker) values ($1, $2)', [worker.egress_key, worker.name]);
        await tx.query(
          `update egress set blocked_until = now() + make_interval(hours => $2), limit_raised_at = now(),
                  daily_limit = greatest($3, daily_limit / 2) where key = $1`,
          [worker.egress_key, RULES.blockHours, RULES.minDailyLimit]);
        const { rows: [count] } = await tx.query<{ n: number }>(`select count(*) as n from blocks where at > now() - interval '7 days'`);
        if (count!.n >= RULES.blocksBeforePause) await this.#pause(tx, `${count!.n} blocks in 7 days`);
      } else if (failure.code === 'CONSENT_REQUIRED') {
        await tx.query(`update workers set paused = true, pause_reason = 'consent' where name = $1`, [worker.name]);
      } else if (failure.code === 'PARSER_DRIFT') {
        const { rows: [count] } = await tx.query<{ n: number }>(`select count(*) as n from events where code = 'PARSER_DRIFT' and at > now() - interval '1 hour'`);
        if (count!.n >= RULES.driftsBeforePause) await this.#pause(tx, `Google's results could not be read: ${failure.message.slice(0, 160)}`);
      }
    });
  }

  /** Puts jobs of dead workers back in the queue. */
  async reapExpired(): Promise<number> {
    const { rows } = await this.pool.query<{ worker: string | null; query: string; city: string }>(
      `with expired as (
         select id, worker from jobs where status = 'leased' and lease_until < now() for update skip locked)
       update jobs j set status = case when j.attempts >= $1 then 'failed' else 'pending' end,
              lease_token = null, lease_until = null, worker = null, last_error = 'LEASE_EXPIRED'
       from expired e, areas a where j.id = e.id and a.id = j.area_id returning e.worker, j.query, a.name as city`, [RULES.maxAttempts]);
    for (const row of rows) {
      await this.#event(this.pool, 'warning', 'LEASE_EXPIRED', `${row.query} in ${row.city} went back to the queue: the worker stopped responding`, row.worker);
    }
    return rows.length;
  }

  /** Gives searches that kept failing another round a day later, when a passing problem may be over. */
  async retryFailed(): Promise<number> {
    return transaction(this.pool, async (tx) => {
      const { rows } = await tx.query<{ area_id: number; category: string }>(
        `update jobs set status = 'pending', attempts = 0, retries = retries + 1
         where status = 'failed' and retries < $1 and not_before < now() - interval '1 day' returning area_id, category`, [RULES.retryRounds]);
      if (rows.length) {
        await tx.query('update units u set finished = false from unnest($1::int[], $2::text[]) as r(area_id, category) where u.area_id = r.area_id and u.category = r.category',
          [rows.map((r) => r.area_id), rows.map((r) => r.category)]);
      }
      return rows.length;
    });
  }

  async requestRestart(name: string): Promise<boolean> {
    const { rowCount } = await this.pool.query('update workers set restart_requested = true where name = $1 and not restart_requested', [name]);
    if (rowCount) await this.#event(this.pool, 'info', 'RESTART', `${name} restarts after its current search`, name);
    return Boolean(rowCount);
  }

  async setFleetPaused(paused: boolean, reason = 'Paused by you'): Promise<void> {
    await transaction(this.pool, async (tx) => {
      if (paused) await this.#pause(tx, reason, 'info');
      else {
        await tx.query(`delete from settings where key = 'paused'`);
        await this.#event(tx, 'info', 'RESUMED', 'Fleet resumed');
      }
    });
  }

  async setWorkerPaused(name: string, paused: boolean): Promise<boolean> {
    const { rowCount } = await this.pool.query('update workers set paused = $2, pause_reason = null where name = $1', [name, paused]);
    if (rowCount) await this.#event(this.pool, 'info', paused ? 'PAUSED' : 'RESUMED', `${name} ${paused ? 'paused' : 'resumed'}`, name);
    return Boolean(rowCount);
  }

  async setNotify(url: string | null): Promise<void> {
    await this.#set('notify', url);
  }

  async acknowledgeAlert(id: number): Promise<boolean> {
    return Boolean((await this.pool.query('update alerts set acknowledged = true where id = $1 and resolved_at is null', [id])).rowCount);
  }

  async setLimit(egress: string, limit: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'update egress set daily_limit = $2, limit_raised_at = now() where key = $1 and $2 between 1 and max_limit', [egress, limit]);
    return Boolean(rowCount);
  }

  /** Prioritized towns first, then country by country: every switched-on category in the largest town, then in the next town. */
  async #leaseNext(tx: Tx, worker: Worker) {
    const categories = (await categoryRows(tx)).filter((c) => c.enabled);
    const lease = async (candidates: Unit[]) => {
      for (const unit of candidates) {
        if (!unit.planned) await this.#createSearches(tx, unit.area_id, categories.find((c) => c.id === unit.category)!);
        const job = await this.#leaseIn(tx, worker.name, unit);
        if (job) return job;
        await tx.query(
          `update units set finished = true where area_id = $1 and category = $2
             and not exists (select 1 from jobs where area_id = $1 and category = $2 and status in ('pending', 'leased'))`, [unit.area_id, unit.category]);
      }
      return null;
    };
    for await (const units of unitsInOrder(tx, categories, worker)) {
      const job = await lease(units);
      if (job) return job;
    }
    return null;
  }

  async #createSearches(tx: Tx, areaId: number, category: CategoryRow): Promise<void> {
    await tx.query('insert into units (area_id, category) values ($1, $2) on conflict do nothing', [areaId, category.id]);
    await tx.query(
      `insert into jobs (area_id, category, query, z, x, y)
       select a.id, $2, $3, $4, a.tiles[i], a.tiles[i + 1] from areas a, generate_series(1, cardinality(a.tiles), 2) i
       where a.id = $1 order by i on conflict (category, z, x, y) do nothing`, [areaId, category.id, category.query, BASE_ZOOM]);
  }

  async #leaseIn(tx: Tx, worker: string, unit: { area_id: number; category: string }) {
    const { rows: [job] } = await tx.query<{ id: number; lease_token: string; category: string; query: string; city: string; country: string; z: number; x: number; y: number }>(
      `update jobs j set status = 'leased', attempts = attempts + 1, worker = $1, lease_token = $2, lease_until = now() + make_interval(secs => $3)
       from areas a
       where a.id = j.area_id and j.id = (select id from jobs where area_id = $4 and category = $5 and status = 'pending' and not_before <= now()
                                          order by z, id limit 1 for update skip locked)
       returning j.id, j.lease_token, j.category, j.query, a.name as city, a.country, j.z, j.x, j.y`,
      [worker, randomUUID(), RULES.leaseSeconds, unit.area_id, unit.category]);
    return job ?? null;
  }

  async #savePlaces(tx: Tx, places: Place[], category: string, worker: string): Promise<number> {
    if (!places.length) return 0;
    // The list on screen names no town, so it is worked out from the position.
    const brief = places.filter((p) => p.brief).map((p) => {
      const town = townAt(p.lat, p.lng);
      return { ...p, city: p.city ?? town?.name ?? null, countryCode: p.countryCode ?? countryCode(town) };
    });
    const addedBrief = await fillGaps(tx, brief, worker);
    const { rows } = await tx.query<{ inserted: boolean }>(
      `insert into places as p (place_id, cid, name, categories, address, street, city, postal_code, country_code,
              lat, lng, phone, website, rating, review_count, hours, timezone, image_url, amenities, closed, extra, found_by)
       select r."placeId", r.cid, r.name, r.categories, r.address, r.street, r.city, r."postalCode", r."countryCode",
              r.lat, r.lng, r.phone, r.website, r.rating, r."reviewCount", r.hours, r.timezone, r."imageUrl", r.amenities, r.closed, r.extra, $2
       from jsonb_to_recordset($1::jsonb) as r("placeId" text, cid text, name text, categories text[], address text, street text,
              city text, "postalCode" text, "countryCode" text, lat float8, lng float8, phone text, website text, rating real,
              "reviewCount" int, hours jsonb, timezone text, "imageUrl" text, amenities jsonb, closed text, extra jsonb)
       on conflict (place_id) do update set
              name = excluded.name, lat = excluded.lat, lng = excluded.lng, closed = excluded.closed, last_seen = now(),
              categories   = case when cardinality(excluded.categories) > 0 then excluded.categories else p.categories end,
              cid          = coalesce(excluded.cid, p.cid),
              address      = coalesce(excluded.address, p.address),
              street       = coalesce(excluded.street, p.street),
              city         = coalesce(excluded.city, p.city),
              postal_code  = coalesce(excluded.postal_code, p.postal_code),
              country_code = coalesce(excluded.country_code, p.country_code),
              phone        = coalesce(excluded.phone, p.phone),
              website      = coalesce(excluded.website, p.website),
              rating       = coalesce(excluded.rating, p.rating),
              review_count = coalesce(excluded.review_count, p.review_count),
              hours        = coalesce(excluded.hours, p.hours),
              timezone     = coalesce(excluded.timezone, p.timezone),
              image_url    = coalesce(excluded.image_url, p.image_url),
              amenities    = coalesce(excluded.amenities, p.amenities),
              extra        = case when excluded.extra is null then p.extra else coalesce(p.extra, '{}') || excluded.extra end
       returning (xmax = 0) as inserted`, [JSON.stringify(places.filter((p) => !p.brief)), worker]);
    await tx.query(
      `insert into place_categories (place_id, category) select unnest($1::text[]), $2 on conflict do nothing`,
      [places.map((p) => p.placeId), category]);
    return addedBrief + rows.filter((r) => r.inserted).length;
  }

  async #lockLease(tx: Tx, worker: Worker, jobId: number, leaseToken: string) {
    const { rows: [job] } = await tx.query<{ id: number; category: string; query: string; city: string; attempts: number; z: number; x: number; y: number }>(
      `select j.id, j.category, j.query, a.name as city, j.attempts, j.z, j.x, j.y from jobs j join areas a on a.id = j.area_id
       where j.id = $1 and j.lease_token = $2 and j.worker = $3 and j.status = 'leased' for update of j`, [jobId, leaseToken, worker.name]);
    if (!job) throw new StaleLeaseError();
    return job;
  }

  async #pausedReason(tx: Tx): Promise<string | null> {
    const { rows } = await tx.query<{ value: string }>(`select value from settings where key = 'paused'`);
    return rows[0]?.value ?? null;
  }

  async #pause(tx: Tx, reason: string, level: Level = 'critical'): Promise<void> {
    await tx.query(`insert into settings values ('paused', $1) on conflict (key) do update set value = excluded.value`, [JSON.stringify(reason)]);
    await this.#event(tx, level, 'FLEET_PAUSED', `Fleet paused: ${reason}`);
  }

  async #event(db: Tx | pg.Pool, level: Level, code: string, message: string, worker: string | null = null): Promise<void> {
    await db.query('insert into events (level, code, message, worker) values ($1, $2, $3, $4)', [level, code, message, worker]);
  }
}
