/** Read-only queries behind the dashboard, the status command and the CSV export. */
import type pg from 'pg';
import { backupState } from './backup.ts';
import { GROUPS } from '../plan/categories.ts';
import { dailyCapacity, hoursPerDay, isOpen, type Schedule } from '../plan/schedule.ts';
import { BASE_ZOOM } from '../plan/tiles.ts';
import { codeOf } from '../plan/towns.ts';
import type { Host } from '../protocol.ts';
import { advise, type Advice } from './advice.ts';
import { categoryRows, fleetSchedule, RULES, smallestTown, unitsInOrder, type CategoryRow, type Plan, type Preference } from './store.ts';

const TOWNS_PER_PAGE = 10;
const SECONDS_PER_SEARCH = (RULES.gapSeconds[0] + RULES.gapSeconds[1]) / 2;
const NORMAL_LIMIT = 200;

export interface CountryRow {
  name: string; prioritized: boolean; skipped: boolean; active: boolean;
  towns: number; people: number; searches: number; done: number; failed: number; places: number;
  /** Days of searching at today's limits, and days until its turn. Null when nothing can run. */
  days: number | null; startsIn: number | null;
}
export interface TownRow {
  id: number; name: string; country: string; people: number; within: string | null; included: boolean;
  prioritized: boolean; active: boolean; searches: number; done: number; places: number;
}
export interface CategoryProgress extends CategoryRow {
  places: number; searches: number; done: number; failed: number;
  /** The same for the country being collected now. */
  here: { done: number; searches: number } | null;
}
export interface Suggestion { id: string; text: string; detail: string; action: Record<string, unknown> | null; button: string }

/** Which places to show or export. `category` is a category, or "cluster:" with the id of a cluster. `day` is the day they were first found, in the time zone of the General. */
export interface DataFilter { day?: string | undefined; worker?: string | undefined; category?: string | undefined; country?: string | undefined; feature?: string | undefined; search?: string | undefined;
  /** One file of a backup: every place is in exactly one, also when it was found under several categories. */
  part?: { country: string | null; category: string | null } | undefined }
export interface PlaceRow {
  id: string; name: string; category: string | null; address: string | null; city: string | null; country: string | null; phone: string | null; website: string | null;
  rating: number | null; reviews: number | null; hours: Record<string, string[]> | null; amenities: Record<string, string[]> | null; image: string | null; extra: Record<string, unknown> | null; closed: string | null; soldier: string | null; at: Date;
}
const PLACES_PER_PAGE = 12;

/** The categories meant by a filter, as SQL. */
const members = (n: string) => `coalesce((select k.categories from clusters k where 'cluster:' || k.id = ${n}), array[${n}::text])`;

function placeFilter(f: DataFilter): { where: string; values: unknown[] } {
  const values: unknown[] = [];
  const parts = ['true'];
  const add = (value: string | undefined, sql: (n: string) => string) => { if (value) { values.push(value); parts.push(sql(`$${values.length}`)); } };
  add(f.day, (n) => `p.first_seen >= ${n}::date and p.first_seen < ${n}::date + 1`);
  add(f.worker, (n) => `p.found_by = ${n}`);
  add(f.country, (n) => `p.country_code = ${n}`);
  add(f.category, (n) => `exists (select 1 from place_categories c where c.place_id = p.place_id and c.category = any(${members(n)}))`);
  add(f.feature, (n) => `exists (select 1 from jsonb_each(p.amenities) g where g.value ? ${n})`);
  add(f.search?.trim().toLowerCase(), (n) => `(strpos(lower(p.name), ${n}) > 0 or strpos(lower(coalesce(p.city, '')), ${n}) > 0 or strpos(coalesce(p.phone, ''), ${n}) > 0)`);
  if (f.part) {
    values.push(f.part.country, f.part.category);
    parts.push(`p.country_code is not distinct from $${values.length - 1} and (select min(c.category) from place_categories c where c.place_id = p.place_id) is not distinct from $${values.length}`);
  }
  return { where: parts.join(' and '), values };
}

export class Reports {
  readonly #pool: pg.Pool;
  /** Town counts change only with the smallest-town setting, so one slow count is enough. */
  readonly #sizes = new Map<number, Promise<Map<string, { towns: number; people: number; tiles: number }>>>();

  #kinds: { at: number; rows: { name: string; places: number }[] } | null = null;
  readonly #clusterCounts = new Map<string, { at: number; n: number }>();

  constructor(pool: pg.Pool) { this.#pool = pool; }

  async #all<T extends pg.QueryResultRow>(sql: string, values: unknown[] = []): Promise<T[]> { return (await this.#pool.query<T>(sql, values)).rows; }

  #countrySizes(minPopulation: number) {
    let rows = this.#sizes.get(minPopulation);
    if (!rows) {
      rows = this.#all<{ country: string; towns: number; people: number; tiles: number }>(
        `select country, count(*) as towns, sum(population) as people, coalesce(sum(cardinality(tiles)), 0) / 2 as tiles from areas where population >= $1 group by country`, [minPopulation])
        .then((all) => new Map(all.map((r) => [r.country, r])));
      if (this.#sizes.size > 20) this.#sizes.clear();
      this.#sizes.set(minPopulation, rows);
      const forget = () => { this.#sizes.delete(minPopulation); };
      rows.then((r) => { if (!r.size) forget(); }, forget);
    }
    return rows;
  }

  /** Searches an average day allows: the limits of the IPs in use, or less where working hours are short. */
  async #capacity(): Promise<number> {
    const [fleet, rows] = await Promise.all([fleetSchedule(this.#pool), this.#all<{ limit: number; schedules: (Schedule | null)[] }>(
      `select e.daily_limit as limit, json_agg(p.schedule) as schedules from egress e join workers w on w.egress_key = e.key and not w.paused left join plans p on p.id = w.plan
       where coalesce(e.blocked_until < now(), true) group by e.key`)]);
    return Math.round(rows.reduce((sum, e) => sum + Math.max(...e.schedules.map((s) => dailyCapacity(e.limit, s ?? fleet, SECONDS_PER_SEARCH))), 0));
  }

  /** Every country in the order it will be collected. `smallest` tries out another town size. */
  async countries(smallest?: number): Promise<CountryRow[]> {
    const [minPopulation, categories] = [smallest ?? await smallestTown(this.#pool), (await categoryRows(this.#pool)).filter((c) => c.enabled)];
    const [sizes, capacity, countries, progress, found] = await Promise.all([
      this.#countrySizes(minPopulation), this.#capacity(),
      this.#all<{ name: string; prioritized: boolean; skipped: boolean }>('select name, prioritized is not null as prioritized, skipped from countries order by skipped, countries.prioritized desc nulls last, position'),
      this.#all<{ country: string; extra: number; done: number; failed: number; active: number }>(
        `select a.country, count(*) filter (where j.z > $2) as extra, count(*) filter (where j.status = 'done') as done,
                count(*) filter (where j.status = 'failed') as failed, count(*) filter (where j.status = 'leased') as active
         from jobs j join areas a on a.id = j.area_id where j.category = any($1::text[]) and a.population >= $3 group by a.country`, [categories.map((c) => c.id), BASE_ZOOM, minPopulation]),
      // Every place there, also the imported ones, which no search has found.
      this.#all<{ code: string; n: number }>('select country_code as code, count(*) as n from places where country_code is not null group by 1'),
    ]);
    const byCountry = new Map(progress.map((p) => [p.country, p]));
    const places = new Map(found.map((f) => [f.code, f.n]));
    let before = 0;
    return countries.map((c) => {
      const size = sizes.get(c.name);
      const p = byCountry.get(c.name);
      const searches = (size?.tiles ?? 0) * categories.length + (p?.extra ?? 0);
      const left = Math.max(0, searches - (p?.done ?? 0) - (p?.failed ?? 0));
      const row = {
        name: c.name, prioritized: c.prioritized, skipped: c.skipped, active: Boolean(p?.active),
        towns: size?.towns ?? 0, people: size?.people ?? 0, searches, done: p?.done ?? 0, failed: p?.failed ?? 0, places: places.get(codeOf(c.name) ?? '') ?? 0,
        days: capacity ? left / capacity : null, startsIn: capacity && !c.skipped ? before / capacity : null,
      };
      if (!c.skipped) before += left;
      return row;
    });
  }

  /** What another smallest town would mean, before it is saved. */
  async preview(minPopulation: number) {
    const countries = (await this.countries(minPopulation)).filter((c) => !c.skipped);
    const first = countries.find((c) => c.done + c.failed < c.searches);
    return { towns: countries.reduce((sum, c) => sum + c.towns, 0), searches: countries.reduce((sum, c) => sum + c.searches, 0), first: first ? { name: first.name, days: first.days } : null };
  }

  /** How far every category is, in the whole world and in one country. Switched-off ones show what they would need. */
  async categories(here: string | null = null): Promise<CategoryProgress[]> {
    const minPopulation = await smallestTown(this.#pool);
    const [rows, sizes, skipped, progress, places] = await Promise.all([
      categoryRows(this.#pool), this.#countrySizes(minPopulation), this.#all<{ name: string }>('select name from countries where skipped'),
      this.#all<{ category: string; here: boolean; extra: number; done: number; failed: number }>(
        `select j.category, a.country is not distinct from $1 as here, count(*) filter (where j.z > $2) as extra, count(*) filter (where j.status = 'done') as done,
                count(*) filter (where j.status = 'failed') as failed
         from jobs j join areas a on a.id = j.area_id where a.population >= $3 group by 1, 2`, [here, BASE_ZOOM, minPopulation]),
      this.#all<{ category: string; n: number }>('select category, count(*) as n from place_categories group by 1'),
    ]);
    const hidden = new Set(skipped.map((c) => c.name));
    const tiles = [...sizes].reduce((sum, [name, size]) => sum + (hidden.has(name) ? 0 : size.tiles), 0);
    const found = new Map(places.map((p) => [p.category, p.n]));
    return rows.map((c) => {
      const mine = progress.filter((p) => p.category === c.id);
      const total = (key: 'extra' | 'done' | 'failed') => mine.reduce((sum, p) => sum + p[key], 0);
      const local = mine.find((p) => p.here);
      return {
        ...c, places: found.get(c.id) ?? 0, searches: tiles + total('extra'), done: total('done'), failed: total('failed'),
        here: here ? { done: local?.done ?? 0, searches: (sizes.get(here)?.tiles ?? 0) + (local?.extra ?? 0) } : null,
      };
    });
  }

  /** Towns of one country, or of the whole world when only searching. Busy and prioritized ones come first. */
  async towns(filter: { country?: string | undefined; search?: string | undefined; page?: number }): Promise<{ towns: TownRow[]; total: number; pageSize: number }> {
    const minPopulation = await smallestTown(this.#pool);
    const categories = (await categoryRows(this.#pool)).filter((c) => c.enabled).map((c) => c.id);
    const search = filter.search?.trim() ? `%${filter.search.trim().replace(/[\\%_]/g, '\\$&')}%` : null;
    const where = '($1::text is null or a.country = $1) and ($2::text is null or a.name ilike $2)';
    const [[count], towns] = await Promise.all([
      this.#all<{ n: number }>(`select count(*) as n from areas a where ${where}`, [filter.country ?? null, search]),
      this.#all<TownRow>(
        `with busy as (
           select area_id, count(*) filter (where z > $4) as extra, count(*) filter (where status = 'done') as done,
                  bool_or(status = 'leased') as active, coalesce(sum(added), 0) as places
           from jobs where category = any($3::text[]) group by area_id),
         page as (select a.id, a.name, a.country, a.population as people, case when a.within is not null then o.name end as within,
                o.population >= $5 or o.prioritized is not null as included, o.prioritized is not null as prioritized, coalesce(b.active, false) as active,
                cardinality(o.tiles) / 2 * $6::int + coalesce(b.extra, 0) as searches, coalesce(b.done, 0) as done, coalesce(b.places, 0) as places,
                o.id as owner, row_number() over (order by a.within is null and coalesce(b.active, false) desc, a.within is null and o.prioritized is not null desc, ${filter.country ? '' : 'a.population desc,'} a.id) as row
         from areas a join areas o on o.id = coalesce(a.within, a.id) left join busy b on b.area_id = o.id
         where ${where}
         order by row limit ${TOWNS_PER_PAGE} offset $7)
         select id, name, country, people, within, included, prioritized, active, searches, done,
                -- Imported places belong to no search, so they count for the town whose squares they lie in.
                places + (select count(*) from areas t, generate_series(1, cardinality(t.tiles), 2) i, places p
                          where t.id = page.owner and p.found_by = 'Import'
                            and p.lng >= t.tiles[i] * 360.0 / $8::float8 - 180 and p.lng < (t.tiles[i] + 1) * 360.0 / $8::float8 - 180
                            and p.lat <= degrees(atan(sinh(pi() * (1 - 2.0 * t.tiles[i + 1] / $8::float8)))) and p.lat > degrees(atan(sinh(pi() * (1 - 2.0 * (t.tiles[i + 1] + 1) / $8::float8))))) as places
         from page order by row`,
        [filter.country ?? null, search, categories, BASE_ZOOM, minPopulation, categories.length, (filter.page ?? 0) * TOWNS_PER_PAGE, 2 ** BASE_ZOOM]),
    ]);
    return { towns, total: count!.n, pageSize: TOWNS_PER_PAGE };
  }

  async status(master: Host | null = null) {
    const one = async (sql: string) => (await this.#pool.query(sql)).rows[0];
    const all = (sql: string) => this.#all<any>(sql);
    const minPopulation = await smallestTown(this.#pool);
    const [paused, places, jobs, egress, workers, schedule, hourly, events, recent, alerts, notify, urgent, last, countries, capacity] = await Promise.all([
      one(`select value as reason from settings where key = 'paused'`),
      one(`select count(*) as total, count(phone) as phone, count(website) as website, count(hours) as hours,
                  count(*) filter (where first_seen >= current_date) as today from places`),
      one(`select count(*) filter (where status = 'done') as done, count(*) filter (where status = 'failed') as failed from jobs`),
      all(`select key, address, country, case when day = current_date then used else 0 end as used, daily_limit as limit, max_limit as max,
                  case when blocked_until > now() then blocked_until end as "blockedUntil", limit_raised_at + interval '7 days' as "raisesAt",
                  exists (select 1 from blocks b where b.egress_key = e.key and b.at > now() - interval '7 days') as "blockedLately",
                  -- Yesterday counts only when the limit and the soldiers were already there.
                  case when limit_raised_at < current_date - 1 and exists (select 1 from workers w where w.egress_key = e.key and w.created_at < current_date - 1) then
                    (select count(*) from jobs j join workers w on w.name = j.worker where w.egress_key = e.key and j.status = 'done' and j.finished_at >= current_date - 1 and j.finished_at < current_date) end as yesterday
           from egress e
           where exists (select 1 from workers w where w.egress_key = e.key) order by key`),
      all(`select w.name, w.egress_key as egress, w.paused, w.state, w.state_until as "stateUntil", w.last_seen as "lastSeen", w.host, w.restart_requested as restarting, p.schedule, p.focus, p.cluster, p.categories, w.plan, w.link - 'hostKey' as link, w.created_at as "createdAt",
                  coalesce(w.last_seen > now() - interval '90 seconds', false) as online,
                  (select json_build_object('query', j.query, 'town', a.name, 'country', a.country) from jobs j join areas a on a.id = j.area_id
                    where j.worker = w.name and j.status = 'leased' limit 1) as job,
                  coalesce(t.searches, 0) as searches, coalesce(t.today, 0) as "searchesToday", coalesce(t.added, 0) as added,
                  coalesce(t.day, 0) as "dayDone", (select count(*) from events v where v.worker = w.name and v.level <> 'info' and v.at > now() - interval '24 hours') as "dayFailed",
                  (select count(*) from jobs g where g.worker = w.name and g.status = 'done' and g.finished_at > (select max(v.at) from events v where v.worker = w.name and v.level <> 'info')) as "sinceFailure",
                  coalesce(t.week, 0) as "weekDone", coalesce(t."weekAdded", 0) as "weekAdded"
           from workers w left join (
             select worker, count(*) as searches, count(*) filter (where finished_at >= current_date) as today, sum(added) as added,
                    count(*) filter (where finished_at > now() - interval '24 hours') as day, count(*) filter (where finished_at > now() - interval '7 days') as week,
                    sum(added) filter (where finished_at > now() - interval '7 days') as "weekAdded"
             from jobs where status = 'done' group by worker) t on t.worker = w.name left join plans p on p.id = w.plan
           order by w.name`),
      fleetSchedule(this.#pool),
      all(`select h as hour, coalesce(sum(j.added), 0) as added, count(j.id) as searches
           from generate_series(date_trunc('hour', now()) - interval '23 hours', date_trunc('hour', now()), interval '1 hour') h
           left join jobs j on j.status = 'done' and j.finished_at >= h and j.finished_at < h + interval '1 hour'
           group by h order by h`),
      all(`select at, level, worker, code, message from events order by id desc limit 12`),
      all(`select name, categories[1] as category, city, country_code as country, phone, first_seen as "at" from places order by first_seen desc, place_id limit 8`),
      all(`select id, key, level, worker, title, response, opened_at as "openedAt", acknowledged, resolved_at as "resolvedAt" from alerts
           where resolved_at is null or resolved_at > now() - interval '7 days' order by resolved_at desc nulls first, level, opened_at desc limit 30`),
      one(`select 1 as set from settings where key = 'notify'`),
      this.#urgentTowns(),
      one(`select a.id, a.country from jobs j join areas a on a.id = j.area_id where j.status = 'leased' or j.finished_at is not null
           order by j.status = 'leased' desc, j.finished_at desc nulls last limit 1`),
      this.countries(minPopulation),
      this.#capacity(),
    ]);
    const unfinished = countries.filter((c) => !c.skipped && c.done + c.failed < c.searches);
    const town = urgent.find((t) => t.id === last?.id) ?? null;
    const now = town ? null : unfinished.find((c) => c.active) ?? unfinished[0] ?? null;
    const country = town?.country ?? now?.name ?? null;
    const [categories, clusters, plans] = await Promise.all([this.categories(country), this.clusters(),
      this.#all<Plan>('select id, name, cluster, categories, focus, schedule, ready from plans order by ready desc, created_at, name')]);
    const at = new Date();
    const advice = advise(workers, egress, schedule, SECONDS_PER_SEARCH);
    return {
      now: at, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, day: at.getDay(), hour: at.getHours() + at.getMinutes() / 60,
      paused: paused ? (paused.reason as string) : null,
      places, jobs, egress, hourly, schedule,
      workers: workers.map((w) => ({ ...w, open: isOpen(w.schedule ?? schedule, at), hours: hoursPerDay(w.schedule ?? schedule), advice: advice.get(w.name)! })), events, recent, capacity, master,
      minPopulation, categories, clusters, plans,
      groups: Object.entries(GROUPS).map(([tier, name]) => ({ tier: Number(tier), name })),
      alerts: alerts.filter((a) => !a.resolvedAt), resolved: alerts.filter((a) => a.resolvedAt),
      phoneAlerts: Boolean(notify),
      current: town ? { kind: 'town' as const, ...town } : now ? { kind: 'country' as const, ...now } : null,
      next: [
        ...urgent.filter((t) => t.id !== town?.id).map((t) => ({ name: t.name, country: t.country, prioritized: true, searches: t.searches, done: t.done, startsIn: null })),
        ...unfinished.filter((c) => c !== now).map((c) => ({ name: c.name, country: null, prioritized: c.prioritized, searches: c.searches, done: c.done, startsIn: c.startsIn })),
      ].slice(0, 7),
      world: { countries: countries.length, towns: countries.reduce((sum, c) => sum + c.towns, 0), finished: countries.filter((c) => c.searches && c.done + c.failed >= c.searches).length,
        searches: countries.reduce((sum, c) => sum + (c.skipped ? 0 : c.searches), 0), done: countries.reduce((sum, c) => sum + c.done, 0) },
      suggestions: suggest({ egress, workers, advice, phoneAlerts: Boolean(notify), backedUp: Boolean(await backupState(this.#pool)), current: now, capacity }),
    };
  }

  /** Every day with work on it, newest first. */
  async days() {
    return this.#all<{ day: string; searches: number; found: number; added: number; soldiers: number }>(
      `select to_char(finished_at, 'YYYY-MM-DD') as day, count(*) as searches, coalesce(sum(found), 0) as found, coalesce(sum(added), 0) as added, count(distinct done_by) as soldiers
       from jobs where status = 'done' group by 1 order by 1 desc`);
  }

  /** What was collected in one day, or ever, with one row for each soldier and one page of the places. */
  async data(filter: DataFilter, page = 0) {
    const [from, to] = filter.day ? ['$1::date', '$1::date + 1'] : ['coalesce($1::date, \'-infinity\')', '\'infinity\''];
    const day = [filter.day ?? null];
    const { where, values } = placeFilter(filter);
    const [soldiers, categories, hourly, places, count, imported] = await Promise.all([
      this.#all<{ name: string | null; searches: number; found: number; added: number; first: Date; last: Date; phone: number; website: number; failed: number }>(
        `select j.*, coalesce(p.phone, 0) as phone, coalesce(p.website, 0) as website,
                (select count(*) from events e where e.worker = j.name and e.level <> 'info' and e.at >= ${from} and e.at < ${to}) as failed
         from (select done_by as name, count(*) as searches, coalesce(sum(found), 0) as found, coalesce(sum(added), 0) as added, min(finished_at) as first, max(finished_at) as last
               from jobs where status = 'done' and finished_at >= ${from} and finished_at < ${to} group by 1) j
         left join (select found_by, count(phone) as phone, count(website) as website from places where first_seen >= ${from} and first_seen < ${to} group by 1) p on p.found_by = j.name
         order by j.added desc, j.name`, day),
      this.#all<{ id: string; query: string; searches: number; added: number }>(
        `select j.category as id, coalesce(c.query, j.category) as query, count(*) as searches, coalesce(sum(j.added), 0) as added from jobs j left join categories c on c.id = j.category
         where j.status = 'done' and j.finished_at >= ${from} and j.finished_at < ${to} group by 1, 2 order by added desc, 2`, day),
      filter.day ? this.#all<{ hour: number; added: number; searches: number }>(
        `select h as hour, coalesce(sum(j.added), 0) as added, count(j.id) as searches from generate_series(0, 23) h
         left join jobs j on j.status = 'done' and j.finished_at >= $1::date and j.finished_at < $1::date + 1 and extract(hour from j.finished_at) = h group by h order by h`, day) : Promise.resolve([]),
      this.#all<PlaceRow>(
        `select place_id as id, name, categories[1] as category, address, city, country_code as country, phone, website, rating, review_count as reviews, hours, amenities, image_url as image, extra, closed, found_by as soldier, first_seen as at
         from places p where ${where} order by first_seen desc, place_id limit ${PLACES_PER_PAGE} offset ${page * PLACES_PER_PAGE}`, values),
      this.#all<{ total: number }>(`select count(*) as total from places p where ${where}`, values),
      this.#all<{ places: number; phone: number }>(`select count(*) as places, count(phone) as phone from places where found_by = 'Import' and first_seen >= ${from} and first_seen < ${to}`, day),
    ]);
    return { day: filter.day ?? null, soldiers, categories, hourly, places, imported: imported[0]!, total: count[0]!.total, pageSize: PLACES_PER_PAGE };
  }

  /** Where the fleet goes on: the squares of the map it has searched and has left, and what follows. */
  async coverage(plan: Preference & { on?: string[] } = {}) {
    // `on` are categories a plan would switch on.
    const categories = (await categoryRows(this.#pool)).filter((c) => c.enabled || plan.on?.includes(c.id));
    const seen = new Set<string>();
    const coming: { town: string; country: string; category: string; left: number }[] = [];
    let map: { z: number; x: number; y: number; status: string; found: number | null; by: string | null }[] = [];
    for await (const units of unitsInOrder(this.#pool, categories, plan)) {
      for (const unit of units) {
        if (coming.length >= 4) break;
        const key = `${unit.area_id} ${unit.category}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const category = categories.find((c) => c.id === unit.category)!;
        const { rows: [area] } = await this.#pool.query<{ name: string; country: string; tiles: number[] }>('select name, country, tiles from areas where id = $1', [unit.area_id]);
        const tiles = unit.planned
          ? await this.#all<(typeof map)[number]>('select z, x, y, status, found, done_by as by from jobs where area_id = $1 and category = $2 order by z, id', [unit.area_id, unit.category])
          : Array.from({ length: area!.tiles.length / 2 }, (_, i) => ({ z: BASE_ZOOM, x: area!.tiles[i * 2]!, y: area!.tiles[i * 2 + 1]!, status: 'pending', found: null, by: null }));
        const left = tiles.filter((t) => t.status === 'pending' || t.status === 'leased').length;
        if (!left) continue;
        if (!coming.length) map = tiles;
        coming.push({ town: area!.name, country: area!.country, category: category.query, left });
      }
      if (coming.length >= 4) break;
    }
    // The places found there, in the same units as the largest squares, to draw them as dots.
    const base = map.filter((t) => t.z === BASE_ZOOM);
    const dots = !base.length ? [] : (await this.#all<{ lat: number; lng: number }>(
      `select p.lat, p.lng from place_categories pc join places p using (place_id) join categories c on c.id = pc.category
       where c.query = $1 and p.lat is not null and p.lng is not null`, [coming[0]!.category])).map((p) => {
      const rad = (p.lat * Math.PI) / 180;
      return { x: ((p.lng + 180) / 360) * 2 ** BASE_ZOOM, y: ((1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2) * 2 ** BASE_ZOOM };
    }).filter((d) => base.some((t) => t.x === Math.floor(d.x) && t.y === Math.floor(d.y))).slice(0, 1500);
    return { coming, map, dots };
  }

  /** What Google calls the places found so far, most common first. The categories to add next can be read from it. */
  async kinds() {
    if (!this.#kinds || Date.now() - this.#kinds.at > 60_000) {
      this.#kinds = { at: Date.now(), rows: await this.#all<{ name: string; places: number }>('select c as name, count(*) as places from places, unnest(categories) c group by 1 having count(*) >= 5 order by 2 desc, 1 limit 80') };
    }
    return this.#kinds.rows;
  }

  async place(id: string) {
    return (await this.#all(`select place_id as id, name, categories, address, city, country_code as country, lat, lng, phone, website, rating, review_count as reviews, hours, amenities, extra, closed, image_url as image,
                                    found_by as soldier, first_seen as at, last_seen as seen, array(select category from place_categories c where c.place_id = p.place_id order by 1) as "foundUnder"
                             from places p where place_id = $1`, [id]))[0] ?? null;
  }

  /** What Google tells about a kind of place, and for how many of them. */
  async features(category?: string | undefined) {
    const { where, values } = placeFilter({ category });
    const [[known], labels] = await Promise.all([
      this.#all<{ total: number; hours: number; phone: number; website: number; rating: number; services: number; price: number; busy: number; photo: number; unclaimed: number }>(
        `select count(*) as total, count(image_url) as photo, count(extra->'unclaimed') as unclaimed, count(hours) as hours, count(phone) as phone, count(website) as website, count(rating) as rating, count(extra->'services') as services, count(extra->'price') as price, count(extra->'busy') as busy
         from places p where ${where}`, values),
      this.#all<{ group: string; label: string; places: number }>(
        `select g.key as "group", l.label, count(*) as places from places p, jsonb_each(p.amenities) g, jsonb_array_elements_text(g.value) l(label) where ${where} group by 1, 2 order by places desc, 2 limit 60`, values),
    ]);
    return { ...known!, labels };
  }

  /** Counting a mix without counting places twice is slow on a large database, so the numbers may be a minute old. */
  async clusters() {
    const rows = await this.#all<{ id: string; name: string; categories: string[] }>('select id, name, array(select c.id from categories c where c.id = any(k.categories) order by c.tier, c.position) as categories from clusters k order by created_at');
    return Promise.all(rows.map(async (k) => {
      const key = k.categories.join();
      let count = this.#clusterCounts.get(key);
      if (!count || Date.now() - count.at > 60_000) {
        const [row] = await this.#all<{ n: number }>('select count(distinct place_id) as n from place_categories where category = any($1::text[])', [k.categories]);
        count = { at: Date.now(), n: row!.n };
        if (this.#clusterCounts.size > 200) this.#clusterCounts.clear();
        this.#clusterCounts.set(key, count);
      }
      return { ...k, places: count.n };
    }));
  }

  async #urgentTowns() {
    const categories = (await categoryRows(this.#pool)).filter((c) => c.enabled).map((c) => c.id);
    return this.#all<{ id: number; name: string; country: string; searches: number; done: number; places: number }>(
      `select * from (
         select a.id, a.name, a.country, a.prioritized, cardinality(a.tiles) / 2 * $2::int + count(j.id) filter (where j.z > $3) as searches,
                count(j.id) filter (where j.status in ('done', 'failed')) as done, coalesce(sum(j.added), 0) as places
         from areas a left join jobs j on j.area_id = a.id and j.category = any($1::text[]) where a.prioritized is not null group by a.id) t
       where done < searches order by prioritized desc limit 20`, [categories, categories.length, BASE_ZOOM]);
  }
}
export type FleetStatus = Awaited<ReturnType<Reports['status']>>;

const span = (days: number) => (days < 60 ? `${Math.ceil(days)} days` : days < 700 ? `${Math.round(days / 30)} months` : `${(days / 365).toFixed(1)} years`);

/** What would help most right now, each with a button that does it. */
function suggest({ egress, workers, advice, phoneAlerts, backedUp, current, capacity }: {
  egress: { key: string; address: string | null; limit: number; blockedLately: boolean }[]; workers: { name: string; egress: string }[]; advice: Map<string, Advice>;
  phoneAlerts: boolean; backedUp: boolean; current: CountryRow | null; capacity: number;
}): Suggestion[] {
  const tips: Suggestion[] = [];
  if (!backedUp) tips.push({ id: 'backup', text: 'Back up what you collect', detail: 'Everything is on one disk now. A free Backblaze bucket keeps a copy every night.', action: null, button: 'Set up' });
  const left = current ? current.searches - current.done - current.failed : 0;
  // A soldier in trouble comes before making the healthy ones faster.
  for (const w of workers) {
    const a = advice.get(w.name)!;
    if (a.verdict === 'burdened' || a.verdict === 'lacking') tips.push({ id: `${a.verdict}-${w.name}`, text: `${w.name}: ${a.title}`, detail: `${a.detail} ${a.todo}`.trim(), action: a.action, button: a.action && a.button ? a.button : 'See soldiers' });
  }
  for (const e of egress) {
    if (e.limit >= NORMAL_LIMIT || e.blockedLately) continue;
    const faster = capacity + NORMAL_LIMIT - e.limit;
    tips.push({
      id: `limit-${e.key}`, text: `Raise the daily limit of ${new Intl.ListFormat('en').format(workers.filter((w) => w.egress === e.key).map((w) => w.name))} to ${NORMAL_LIMIT}`,
      detail: `${e.address ?? 'Its IP'} is set to ${e.limit}, with no block in the last week.${current && capacity ? ` ${current.name} would take ${span(left / faster)} instead of ${span(left / capacity)}.` : ''}`,
      action: { action: 'limit', egress: e.key, limit: NORMAL_LIMIT }, button: `Set to ${NORMAL_LIMIT}`,
    });
  }
  if (!phoneAlerts) tips.push({ id: 'phone', text: 'Get alerts on your phone', detail: 'So you hear about a CAPTCHA, full memory or a dead VPS without opening this page.', action: null, button: 'Set up' });
  if (current && capacity && left / capacity > 30) {
    tips.push({ id: 'vps', text: 'Enlist a VPS with its own IP', detail: `Each one adds ${NORMAL_LIMIT} searches a day. ${current.name} would take ${span(left / (capacity + NORMAL_LIMIT))} instead of ${span(left / capacity)}.`, action: null, button: 'Enlist' });
  }
  return tips.slice(0, 3);
}

const EXPORT_COLUMNS = ['place_id', 'cid', 'name', 'found_under', 'categories', 'address', 'street', 'city', 'postal_code', 'country_code',
  'lat', 'lng', 'phone', 'website', 'rating', 'review_count', 'hours', 'timezone', 'image_url', 'amenities', 'services', 'delivery_and_other_hours', 'price', 'busy_hours', 'photos', 'photo_count', 'review_quote', 'unclaimed', 'closed', 'found_by', 'first_seen', 'last_seen'] as const;

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = value instanceof Date ? value.toISOString()
    : Array.isArray(value) ? value.join(' | ')
      : typeof value === 'object' ? JSON.stringify(value) : String(value);
  // Names come from strangers. Stop spreadsheets from running one as a formula.
  if (/^[=@\t\r]/.test(text) || (/^[+-]/.test(text) && !/^[+-][\d\s().-]+$/.test(text))) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Streams in batches, so memory stays flat with millions of rows. */
export async function* exportCsv(pool: pg.Pool, filter: DataFilter = {}): AsyncGenerator<string> {
  yield `\ufeff${EXPORT_COLUMNS.join(',')}\r\n`;
  const { where, values } = placeFilter(filter);
  let after = '';
  for (;;) {
    const { rows } = await pool.query(
      `select p.*, p.extra->'services' as services, p.extra->'otherHours' as delivery_and_other_hours, p.extra->>'price' as price, p.extra->'busy' as busy_hours, p.extra->'photos' as photos, p.extra->'photoCount' as photo_count, p.extra->>'quote' as review_quote, p.extra->'unclaimed' as unclaimed, array(select category from place_categories c where c.place_id = p.place_id order by 1) as found_under
       from places p where ${where} and p.place_id > $${values.length + 1} order by p.place_id limit 2000`, [...values, after]);
    if (!rows.length) return;
    yield rows.map((row) => `${EXPORT_COLUMNS.map((c) => csvCell(row[c])).join(',')}\r\n`).join('');
    after = rows.at(-1).place_id;
  }
}

const RUN_COLUMNS = ['finished_at', 'soldier', 'category', 'query', 'town', 'country', 'found', 'added', 'pages', 'full_tile'] as const;

/** One line for every search, so a day can be checked soldier by soldier. */
export async function* exportRuns(pool: pg.Pool, filter: Pick<DataFilter, 'day' | 'worker'> = {}): AsyncGenerator<string> {
  yield `\ufeff${RUN_COLUMNS.join(',')}\r\n`;
  let after = 0;
  for (;;) {
    const { rows } = await pool.query(
      `select j.id, j.finished_at, j.done_by as soldier, j.category, j.query, a.name as town, a.country, j.found, j.added, j.pages, j.saturated as full_tile
       from jobs j join areas a on a.id = j.area_id where j.status = 'done' and j.id > $1
         and ($2::date is null or (j.finished_at >= $2::date and j.finished_at < $2::date + 1)) and ($3::text is null or j.done_by = $3)
       order by j.id limit 2000`, [after, filter.day ?? null, filter.worker ?? null]);
    if (!rows.length) return;
    yield rows.map((row) => `${RUN_COLUMNS.map((c) => csvCell(row[c])).join(',')}\r\n`).join('');
    after = rows.at(-1).id;
  }
}

/** A file name that says what is inside. */
export const exportName = (kind: 'places' | 'searches', f: DataFilter): string =>
  ['legion', kind, f.day ?? 'all-days', f.worker, f.category, f.country].filter(Boolean).join('-').replace(/[^\w.-]+/g, '_') + '.csv';
