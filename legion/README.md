# Legion

Collects places from Google Maps searches with a small fleet of headless workers.

- **The General** (master): PostgreSQL, the job queue, the daily limits and the dashboard.
- **Soldiers** (workers): claim one search at a time, run it in headless Chromium, send the places back. They keep no
  places, only up to five raw samples per category in `samples/`, for finding new fields without extra searches.

A job is one category on one map tile. A tile that returns 100+ local places is split into four. Places are unique by
Google place ID; one found under several categories is a single row.

## Everyday commands

The dashboard is at <http://localhost:8700>:

- **Overview**: what is being collected, suggestions, figures and the latest places.
- **Places**: every country and town with its progress. The fleet works down the list by itself; **Prioritize** moves
  one to the front, and a country can be skipped.
- **Categories**: what is searched for, in what order, collected and left. Clusters are mixes of categories with their
  own progress and export. Suggestions come from what Google calls the places found so far.
- **Schedule**: plans, when each country should start, and the working hours. A plan says what is collected first (a
  cluster, a country or both) and when. Some are ready-made, and you can save your own; changing one changes it for all
  its soldiers. Without one, a soldier follows the standard plan: town by town, category by category.
- **Data**: places by day, soldier, category, cluster or feature, with CSV export.
- **Soldiers**: health, advice, each soldier's plan and next searches, daily limits, and enlisting a VPS.
- **Alerts**: open problems, what Legion did about them, and phone alerts through ntfy.

The question mark at the top explains each page and shows how to do everyday tasks. The tour is offered on the first
visit and after two weeks away.

The same from a terminal on the General (`lxc exec legion-general -- legion ...`; `legion help` lists everything):

| Command | Does |
|---|---|
| `legion status` | One-screen summary with advice |
| `legion prioritize Pakistan Quetta` | Collect a town next; without a town, the country |
| `legion pause [soldier]`, `legion resume [soldier]` | Whole fleet, or one soldier |
| `legion limit <egress> 200` | Daily searches for one IP |
| `legion export --day 2026-12-28 --soldier Viper > places.csv` | Places; also `--country PK`, `--category pharmacies` |
| `legion export searches --day 2026-12-28 > searches.csv` | What was searched, by whom |

## Enlisting a VPS

Needs Ubuntu or Debian, SSH, and root or a user with passwordless sudo. On the Soldiers page choose **Enlist a VPS**, or:

```bash
legion vps key                          # prints a command: run it on the VPS, it lets the General in
legion vps check 203.0.113.7            # reachable, admin rights, memory, Google; changes nothing
legion vps add Falcon 203.0.113.7       # installs everything and starts it
legion vps repair Falcon                # installs again, which also updates it
legion vps remove Falcon
```

Compare the SSH fingerprint shown with the one printed on the VPS before going on. The soldier reaches the General
through an SSH tunnel that the General opens, so nothing has to be opened to the internet. The General's key has admin
access to every linked VPS: protect the General accordingly. A VPS in Europe may be shown Google's consent page; this
has not been tried.

## What is saved

Name, categories, address, coordinates, phone, website, rating, hours, features (such as wheelchair access), photos,
a review line, and whether the profile is unclaimed. Google leaves out many of these for many places. Price and busy
hours are read if Google sends them, but no recorded reply has had them, so that part is unproven.

Categories and the first countries are in `src/plan/categories.ts`; other countries follow by population.
Searches are created only when the fleet reaches a town, so loading the whole world costs almost nothing.

## Limits

Counted per **egress**, one for each public IP. A soldier is moved to the egress of the IP it really has, so two behind
one IP share its limit.

- 200 searches a day to start, 500 at most, 60–90 seconds apart. Google publishes no safe number; these are guesses.
- A week without a block raises the limit 10%.
- A block rests that IP for 24 hours, halves its limit and returns the job. Two blocks in 7 days pause the fleet.
- Three unreadable responses within an hour pause the fleet: Google changed its format and `src/maps/parser.ts` needs an update.

There is no CAPTCHA solving, proxy rotation or browser disguise. Google's terms do not allow bulk collection, so
limits lower the chance of a block but cannot rule it out.

## Health

Workers report memory, swap and disk with every request. Their browser holds nearly all the memory, so it is closed
hourly, whenever the worker is idle, and sooner when memory passes 80% or swap 50%. No new search starts above 95%
memory or 80% swap. The rules are in `src/hub/alerts.ts` and listed on the Alerts page. An alert closes by itself.

## Password and backups

Both are under **Settings** at the top of the dashboard.

- **Password**: kept only as a scrypt hash. Each browser stays signed in for 30 days. Without one, only private networks
  may open the dashboard. Forgotten: `legion password` on the General.
- **Backups** go to a private Backblaze B2 bucket every night after midnight, and at once with **Back up now**. The key
  should open that bucket alone, with Read and Write access. It is kept in `/var/lib/legion/backblaze.json`.

```
places/2026/12/28/Pakistan/hospitals.csv    places by the day they were first found, each in one file
database/2026/12/28/legion.dump             everything else too: queue, plans, limits, settings
```

A CSV is as it was on its day; later changes to a place are only in the database copy. Legion never deletes from the
bucket: set a lifecycle rule there if old copies should go. The SSH key for linked VPSs is not in a backup, so after
losing the General they have to be linked again.

```bash
legion backup connect                     # the same from a terminal; asks for the key
legion backup list
systemctl stop legion-hub && legion restore 2026-12-28 && systemctl start legion-hub
```

## Local containers

Needs LXD, Node 24+ and membership of the `lxd` group.

```bash
npm ci
./deploy/lxc.sh master legion-general
./deploy/lxc.sh worker legion-maverick home legion-general
./deploy/lxc.sh update legion-general legion-maverick     # after changing code
```

If containers have no internet (Docker's firewall rules often block LXD), put `LEGION_UPLINK=<network card>` in front.

## Moving the General to a VPS

Soldiers on VPSs are enlisted as above. To move the General itself (not tried yet):

1. Pause the fleet, stop the container, remove its `uplink` device, and copy it with `lxc export` and `lxc import`.
   The archive holds all data and the SSH key, so treat it as a secret.
2. The dashboard speaks plain HTTP: never open port 8700 to the internet. Reach it with
   `ssh -L 8700:127.0.0.1:8700 <vps>` or a private network, put `LEGION_HOST=127.0.0.1` in `/etc/legion/legion.env`,
   and set a password.

## Development

```bash
npm run typecheck
npm test
```

The queue tests need a throwaway PostgreSQL database in `LEGION_TEST_DATABASE_URL`; without it they are skipped.
City data: GeoNames, CC BY 4.0. Flags: flag-icons, MIT. Street map: OpenStreetMap contributors, loaded by the browser.
