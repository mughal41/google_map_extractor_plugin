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
  own progress and export. Switches count for the whole fleet; **Give to…** lets chosen soldiers do a cluster or category
  first, as a plan. Suggestions come from what Google calls the places found so far.
- **Schedule**: plans, when each country should start, and the working hours. A plan says what is collected first (a
  cluster, a country or both) and when. Some are ready-made, and you can save your own; changing one changes it for all
  its soldiers. Without one, a soldier follows the standard plan: every switched-on category in
  one town, then the next town.
  **Plan ahead**, next to the country timeline, shows how much sooner countries finish with more VPSs.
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
| `legion import --check < old.csv` | Take over CSV files of the old extractor. Without `--check` it saves them. Never replaces what Legion has |
| `legion export searches --day 2026-12-28 > searches.csv` | What was searched, by whom |

## Enlisting a VPS

Needs Ubuntu or Debian, SSH, and root or a user with passwordless sudo. On the Soldiers page choose **Enlist a VPS**, or:

```bash
legion vps key                          # prints a command: run it on the VPS as root or a user with sudo, it lets the General in
legion vps check 203.0.113.7            # reachable, admin rights, memory, Google; changes nothing
legion vps add Falcon 203.0.113.7       # installs everything and starts it
legion vps repair Falcon                # installs again, which also updates it; --all: every soldier
legion vps remove Falcon
```

Compare the SSH fingerprint shown with the one printed on the VPS before going on. The soldier reaches the General
through an SSH tunnel that the General opens, so nothing has to be opened to the internet. The General's key has admin
access to every linked VPS: protect the General accordingly. In Europe Google shows a cookie page first: the soldier
clicks **Reject all** and goes on, and is paused if that fails.

Each soldier lives in an LXD container called `legion-worker`, apart from everything else on its VPS. The check looks for
LXD first: if it is there it is used and other containers are not touched, otherwise the setup installs it. Legion only
touches a container it marked as its own (`user.legion=worker`). `--direct`, or **Straight on the VPS** on the dashboard,
does without one. Removing a soldier also deletes its container, or all that was put straight on the VPS.

```bash
sudo /snap/bin/lxc exec legion-worker -- journalctl -u legion-worker -f     # what it is doing, on its VPS
```

If Docker runs on the same VPS, it may keep containers off the internet. The setup then says which two rules let them
through; they are gone after a restart, unless a service that runs after Docker adds them again.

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
- Google sends some replies encrypted. Legion leaves those alone and reads the list of results on screen instead
  (`src/maps/list.ts`). That shows less: no opening hours, one category, and a phone number or website for only some places.
  Such places fill gaps and never replace fuller data.
- Three searches within an hour that cannot be read either way pause the fleet, and the alert says why.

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

## The General on a VPS

In an LXD container on Ubuntu 24.04, with a domain. The domain's A record must point to the VPS, and its firewall must
let in ports 80 and 443. On the VPS:

```bash
sudo snap install lxd && sudo lxd init --auto
lxc launch ubuntu:24.04 legion-master -c limits.memory=2GiB -c boot.autostart=true
lxc config device add legion-master http proxy listen=tcp:0.0.0.0:80 connect=tcp:127.0.0.1:80 proxy_protocol=true
lxc config device add legion-master https proxy listen=tcp:0.0.0.0:443 connect=tcp:127.0.0.1:443 proxy_protocol=true
lxc exec legion-master -- bash
```

Then in the container. The same two lines update it later; data and settings stay.

```bash
curl -fsSLO https://raw.githubusercontent.com/mughal41/google_map_extractor_plugin/headless-fleet/legion/deploy/install-master.sh
LEGION_TZ=Asia/Karachi bash install-master.sh legion.example.com
legion password
```

Until there is a password the domain refuses everybody. Without a domain, leave it out and reach the dashboard with
`ssh -L 8700:127.0.0.1:8700 <vps>`.

To take over the data of another General: make a backup there and pause its fleet, then here `legion backup connect`,
`systemctl stop legion-hub`, `legion restore`, `systemctl start legion-hub`. Never let two Generals run the same
queue. Soldiers have to be enlisted again, because the new General has its own SSH key.

## Development

```bash
npm run typecheck
npm test
```

The queue tests need a throwaway PostgreSQL database in `LEGION_TEST_DATABASE_URL`; without it they are skipped.
City data: GeoNames, CC BY 4.0. Flags: flag-icons, MIT. Street map: OpenStreetMap contributors, loaded by the browser.
