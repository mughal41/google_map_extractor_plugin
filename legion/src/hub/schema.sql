create table if not exists settings (
  key   text primary key,
  value jsonb not null
);

-- One row per public IP. Workers that share an IP share its limits.
create table if not exists egress (
  key             text primary key,
  day             date not null default current_date,
  used            int  not null default 0,
  daily_limit     int  not null default 200,
  max_limit       int  not null default 500,
  next_allowed_at timestamptz not null default now(),
  blocked_until   timestamptz,
  limit_raised_at timestamptz not null default now()
);

create table if not exists workers (
  name       text primary key,
  token_hash text not null unique,
  egress_key text not null references egress(key),
  paused     boolean not null default false,
  pause_reason text,
  restart_requested boolean not null default false,
  state      text not null default 'never_connected',
  state_until timestamptz,
  last_seen  timestamptz,
  host       jsonb,
  created_at timestamptz not null default now()
);
-- What soldiers do first and when they work. Null hours follow the fleet. A worker without a plan follows the standard one.
create table if not exists plans (
  id         text primary key,
  name       text not null,
  cluster    text,
  focus      text,
  schedule   jsonb,
  ready      boolean not null default false,
  created_at timestamptz not null default now()
);
-- Used instead of a cluster when it is not empty.
alter table plans add column if not exists categories text[] not null default '{}';
create unique index if not exists plans_name on plans (lower(name));
alter table workers add column if not exists plan text references plans(id) on delete set null;
alter table workers drop column if exists schedule, drop column if exists focus, drop column if exists cluster;
-- How the master reaches a VPS it set up itself: address, port, user and pinned host key.
alter table workers add column if not exists link jsonb;
-- The public IP and country the workers behind it report.
alter table egress add column if not exists address text;
alter table egress add column if not exists country text;

-- Every country and town is loaded once at first start. Ids follow the default collecting order:
-- countries by position, and towns in each country from the largest down.
create table if not exists countries (
  name        text primary key,
  position    int not null,
  prioritized timestamptz,
  skipped     boolean not null default false
);

create table if not exists areas (
  id          int primary key,
  country     text not null references countries(name),
  name        text not null,
  population  int not null,
  -- Base tiles as x1, y1, x2, y2, ... Each tile belongs to one town only, so nothing is searched twice.
  tiles       int[] not null,
  -- A town whose tiles all belong to a larger neighbour is collected together with it.
  within      int references areas(id),
  prioritized timestamptz
);
create index if not exists areas_country on areas (country, id);
create index if not exists areas_prioritized on areas (prioritized) where prioritized is not null;

-- What is collected. Edited on the dashboard; the id never changes, so data stays attached when a name does.
create table if not exists categories (
  id       text primary key,
  query    text not null unique,
  tier     int  not null check (tier between 1 and 4),
  position double precision not null,
  enabled  boolean not null default true
);

-- Older databases kept one row per group of categories.
do $$ begin
  if exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'units' and column_name = 'tier') then
    drop table units;
    drop index if exists jobs_next;
    alter table jobs drop column tier;
  end if;
end $$;

-- One category in one town. A row appears when its searches are created, just before they are needed.
create table if not exists units (
  area_id  int  not null references areas(id),
  category text not null,
  finished boolean not null default false,
  primary key (area_id, category)
);

create table if not exists jobs (
  id           bigint generated always as identity primary key,
  area_id      int  not null references areas(id),
  category     text not null,
  query        text not null,
  z int not null, x int not null, y int not null,
  status       text not null default 'pending' check (status in ('pending','leased','done','failed')),
  attempts     int  not null default 0,
  retries      int  not null default 0,
  not_before   timestamptz not null default now(),
  worker       text references workers(name) on update cascade on delete set null,
  lease_token  uuid,
  lease_until  timestamptz,
  finished_at  timestamptz,
  pages        int,
  found        int,
  added        int,
  saturated    boolean,
  last_error   text,
  unique (category, z, x, y)
);
create index if not exists jobs_next on jobs (area_id, category, z, id) where status = 'pending';
create index if not exists jobs_area on jobs (area_id);
create index if not exists jobs_leased on jobs (lease_until) where status = 'leased';
create index if not exists jobs_finished on jobs (finished_at) where status = 'done';

create table if not exists places (
  place_id     text primary key,
  cid          text,
  name         text not null,
  categories   text[] not null,
  address      text,
  street       text,
  city         text,
  postal_code  text,
  country_code text,
  lat          double precision not null,
  lng          double precision not null,
  phone        text,
  website      text,
  rating       real,
  review_count int,
  hours        jsonb,
  timezone     text,
  image_url    text,
  amenities    jsonb,
  closed       text,
  first_seen   timestamptz not null default now(),
  last_seen    timestamptz not null default now()
);
create index if not exists places_position on places (lat, lng);
create index if not exists places_first_seen on places (first_seen);
create index if not exists places_country on places (country_code);

-- A place found under several categories stays one row in places.
create table if not exists place_categories (
  place_id text not null references places(place_id) on delete cascade,
  category text not null,
  primary key (place_id, category)
);
create index if not exists place_categories_category on place_categories (category);

create table if not exists blocks (
  id         bigint generated always as identity primary key,
  at         timestamptz not null default now(),
  egress_key text not null,
  worker     text not null
);

create table if not exists events (
  id      bigint generated always as identity primary key,
  at      timestamptz not null default now(),
  level   text not null check (level in ('info','warning','critical')),
  worker  text,
  code    text not null,
  message text not null
);
create index if not exists events_code_at on events (code, at);

-- One open row per problem. It closes by itself when the problem is gone.
create table if not exists alerts (
  id           bigint generated always as identity primary key,
  key          text not null,
  level        text not null check (level in ('warning','critical')),
  worker       text,
  title        text not null,
  response     text not null,
  opened_at    timestamptz not null default now(),
  acknowledged boolean not null default false,
  resolved_at  timestamptz
);
create unique index if not exists alerts_open on alerts (key) where resolved_at is null;

insert into units (area_id, category) select distinct area_id, category from jobs on conflict do nothing;

-- Which soldier found a place, and did a search. Plain names, so the record outlives a soldier that leaves.
do $$ begin
  if not exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'places' and column_name = 'found_by') then
    alter table places add column found_by text;
    alter table jobs add column done_by text;
    update jobs set done_by = worker where status = 'done';
    -- A search and its new places are saved in one transaction, so they carry the same time.
    update places p set found_by = j.done_by from jobs j where j.status = 'done' and j.finished_at = p.first_seen;
  end if;
end $$;
create index if not exists places_found_by on places (found_by, first_seen);

-- Mixes of categories that are followed and exported together. A category can be in several.
create table if not exists clusters (
  id         text primary key,
  name       text not null unique,
  categories text[] not null,
  created_at timestamptz not null default now()
);
-- What only some kinds of places have: services, separate delivery hours, a price, busy hours.
alter table places add column if not exists extra jsonb;

-- Signed-in browsers. Only a hash of each cookie is kept.
create table if not exists sessions (
  hash       text primary key,
  expires_at timestamptz not null
);
