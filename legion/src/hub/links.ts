/**
 * Links a VPS to the fleet over SSH: checks it, installs the worker, and keeps a tunnel open.
 * The worker talks to the hub through that tunnel, so it can be in any region and neither side opens a port to the internet.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { connect, isIP } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { publicNetwork } from '../host.ts';
import type { Link, Store } from './store.ts';

/** The worker reaches the hub on this port of its own machine. */
const TUNNEL_PORT = 8700;
const HOST_ALIAS = 'legion-vps';
const APP_ROOT = fileURLToPath(new URL('../../', import.meta.url));
/** Google shows visitors from here a cookie page first. */
const CONSENT_COUNTRIES = new Set('AT BE BG CH CY CZ DE DK EE ES FI FR GB GR HR HU IE IS IT LI LT LU LV MT NL NO PL PT RO SE SI SK'.split(' '));

export const targetSchema = z.object({
  address: z.string().trim().max(253).refine((a) => isIP(a) > 0 || /^(?=.*[a-z])[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(a), 'Use an IP address such as 203.0.113.7, or a host name'),
  port: z.number().int().min(1).max(65535).default(22),
  user: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/, 'Use a Linux user name, such as root').default('root'),
  /** Whether the worker gets a container of its own on the VPS, or runs straight on it. */
  container: z.boolean().default(true),
});
export type Target = Omit<z.infer<typeof targetSchema>, 'container'> & { container?: boolean };

export interface Step { id: string; label: string; state: 'waiting' | 'running' | 'ok' | 'warning' | 'failed'; detail: string }
export interface Task { id: string; kind: 'check' | 'setup'; name: string | null; state: 'running' | 'ok' | 'failed'; steps: Step[]; log: string[]; found: Found | null }
/** What the check learned about the VPS. */
export interface Found { fingerprint: string; hostKey: string; os: string; memoryMb: number; diskMb: number; ip: string | null; country: string | null; sharesLimitWith: string | null;
  /** The soldiers already behind that IP. */
  comrades: string[] }

class StepError extends Error {}

const CHECK_STEPS: [string, string][] = [['reach', 'Can be reached'], ['login', 'Lets the General in'], ['admin', 'Has admin rights'], ['system', 'System is supported'], ['size', 'Memory and disk'], ['internet', 'Reaches Google']];
const LXC_STEP: [string, string] = ['lxc', 'Can hold a container'];
const CONTAINER_STEP: [string, string] = ['container', 'Make its container'];
const checkSteps = (target: Target) => (target.container ? [...CHECK_STEPS, LXC_STEP] : CHECK_STEPS);
const SETUP_STEPS: [string, string][] = [['prepare', 'Prepare the system'], ['node', 'Install Node.js'], ['code', 'Copy Legion'], ['browser', 'Install the headless browser'], ['test', 'Test the browser'], ['join', 'Report for duty']];

const PROBE = String.raw`
echo "uid=$(id -u)"; sudo -n true 2>/dev/null && echo sudo=1
[ -r /etc/os-release ] && . /etc/os-release && echo "os=$ID" && echo "osname=$PRETTY_NAME"
echo "arch=$(uname -m)"; [ -d /run/systemd/system ] && echo systemd=1
awk '/^MemTotal/{print "memory=" int($2/1024)}' /proc/meminfo
df -Pm / | awk 'NR==2{print "disk=" $4}'
get() { if command -v curl >/dev/null; then curl -4fsS -m 10 "$1"; else wget -4qO- -T 10 "$1"; fi; } 2>/dev/null
command -v curl >/dev/null || command -v wget >/dev/null || echo notool=1
get https://www.google.com/generate_204 >/dev/null && echo google=1
get https://www.cloudflare.com/cdn-cgi/trace | grep -E '^(ip|loc)='
true`;

const PREPARE = String.raw`
set -eu; export DEBIAN_FRONTEND=noninteractive
echo "Updating the package list"; apt-get -o DPkg::Lock::Timeout=300 -qq update
echo "Installing curl and xz"; apt-get -o DPkg::Lock::Timeout=300 -qq install -y --no-install-recommends curl ca-certificates xz-utils iproute2 >/dev/null
id legion >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin legion
install -d -m 750 -o root -g legion /etc/legion; mkdir -p /opt/browsers
echo "Created the user legion, which has no password and no admin rights"`;

const NODE = String.raw`
set -eu
if [ "$(/usr/local/bin/node -v 2>/dev/null || true)" = "$VERSION" ]; then echo "Node $VERSION is already here"; exit 0; fi
case "$(uname -m)" in x86_64) arch=x64;; aarch64) arch=arm64;; esac
file="node-$VERSION-linux-$arch.tar.xz"; dir=$(mktemp -d); trap 'rm -rf "$dir"' EXIT; cd "$dir"
echo "Downloading $file from nodejs.org"
curl -fsSO "https://nodejs.org/dist/$VERSION/$file"; curl -fsSO "https://nodejs.org/dist/$VERSION/SHASUMS256.txt"
grep " $file\$" SHASUMS256.txt | sha256sum -c -
tar -xJf "$file" --strip-components=2 "node-$VERSION-linux-$arch/bin/node"
install -m 755 node /usr/local/bin/node; echo "Installed Node $(/usr/local/bin/node -v)"`;

const UNPACK = 'set -e; rm -rf /opt/legion.new; mkdir -p /opt/legion.new; tar -xz --no-same-owner -C /opt/legion.new; rm -rf /opt/legion; mv /opt/legion.new /opt/legion';

// Newer Ubuntu releases block the browser's own sandbox unless a profile allows it for this one program.
const BROWSER = String.raw`
set -eu; export DEBIAN_FRONTEND=noninteractive PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
cd /opt/legion; /usr/local/bin/node node_modules/playwright/cli.js install --with-deps --only-shell chromium 2>&1 | grep -vE '^(Get|Hit|Ign|Selecting|Preparing|Unpacking|\(Reading)' | tr '\r' '\n'
if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ] && command -v apparmor_parser >/dev/null; then
  printf 'abi <abi/4.0>,\ninclude <tunables/global>\nprofile legion-browser /opt/browsers/**/{chrome-headless-shell,headless_shell} flags=(unconfined) {\n  userns,\n}\n' > /etc/apparmor.d/legion-browser
  apparmor_parser -r /etc/apparmor.d/legion-browser && echo "Allowed the browser's sandbox"
fi`;

const TEST = String.raw`
set -eu; cd /opt/legion
runuser -u legion -- env PLAYWRIGHT_BROWSERS_PATH=/opt/browsers /usr/local/bin/node --input-type=module -e '
import { chromium } from "playwright"; const b = await chromium.launch({ chromiumSandbox: true }); const p = await b.newPage();
await p.setContent("<title>ready</title>"); console.log("Browser " + b.version() + " is " + await p.title()); await b.close();'`;

const JOIN = String.raw`
set -eu; umask 027
printf 'LEGION_HUB_URL=http://127.0.0.1:%s\nLEGION_WORKER_TOKEN=%s\nPLAYWRIGHT_BROWSERS_PATH=/opt/browsers\n' "$PORT" "$TOKEN" > /etc/legion/legion.env; chgrp legion /etc/legion/legion.env
install -m 644 /opt/legion/deploy/legion-worker.service /etc/systemd/system/; systemctl daemon-reload; systemctl enable -q legion-worker; systemctl restart legion-worker
echo "Started the worker service"`;

// A tunnel that broke can leave its old end holding the port. Only an SSH server is ever stopped here.
const FREE_PORT = String.raw`
for pid in $(ss -Hltnp "sport = :${TUNNEL_PORT}" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); do case "$(cat /proc/$pid/comm)" in sshd*) kill "$pid";; esac; done; true`;

/** Takes away all that the setup put straight on a VPS. The General itself may live there too; then only the worker goes. */
const RETIRE = String.raw`
systemctl disable --now legion-worker 2>/dev/null; rm -f /etc/systemd/system/legion-worker.service; systemctl daemon-reload
if [ ! -e /etc/systemd/system/legion-hub.service ]; then
  rm -rf /opt/legion /etc/legion /var/lib/legion /opt/browsers/chromium* /opt/browsers/ffmpeg* /opt/browsers/.links; rmdir /opt/browsers 2>/dev/null
  if [ -e /etc/apparmor.d/legion-browser ]; then apparmor_parser -R /etc/apparmor.d/legion-browser; rm -f /etc/apparmor.d/legion-browser; fi
  [ -e /usr/local/bin/npm ] || rm -f /usr/local/bin/node
  userdel -r legion 2>/dev/null
fi; true`;

/**
 * A worker's own LXD container. The user.legion mark says that Legion made it; a container without it is never touched.
 * These scripts arrive on standard input, which lxc and snap would read too, so each runs as a function without any.
 */
const CONTAINER = 'legion-worker';
// Ubuntu has a stand-in called lxc that installs LXD as soon as it is called, so finding that name proves nothing.
const HAS_LXD = String.raw`
PATH="/snap/bin:$PATH"; export PATH
has_lxd() { [ -x /snap/bin/lxc ] || [ -S /var/lib/lxd/unix.socket ]; }
mark() { lxc config get ${CONTAINER} user.legion 2>/dev/null; }`;

const LXD_PROBE = `${HAS_LXD}
main() {
  systemd-detect-virt -c 2>/dev/null | grep -v none | sed 's/^/inside=/'
  has_lxd || { command -v lxc-ls >/dev/null && echo classic=1; return 0; }
  if ! said=$(timeout 60 lxc query /1.0 2>&1 >/dev/null); then
    if snap services lxd.daemon 2>/dev/null | grep -q disabled; then echo lxd=off; else echo lxd=broken; echo "said=$(echo "$said" | tail -1 | cut -c1-200)"; fi; return 0
  fi
  echo "lxd=$(lxc version 2>/dev/null | awk '/^Server version/{print $3}')"
  echo "others=$(lxc list -c n -f csv | grep -cvx ${CONTAINER})"
  if lxc info ${CONTAINER} >/dev/null 2>&1; then [ "$(mark)" = worker ] && echo own=1 || echo taken=1; fi
}
main </dev/null; true`;

const MAKE_CONTAINER = `set -eu; export DEBIAN_FRONTEND=noninteractive
${HAS_LXD}
main() {
  if has_lxd; then echo "LXD is already here"; else
    echo "Installing LXD, which runs the container"
    command -v snap >/dev/null || { apt-get -o DPkg::Lock::Timeout=300 -qq update; apt-get -o DPkg::Lock::Timeout=300 -qq install -y snapd >/dev/null; }
    systemctl enable -q --now snapd.socket; snap wait system seed.loaded
    # Debian's own snapd is too old for today's LXD until it has fetched its newer self.
    snap install lxd 2>/dev/null || { echo "Updating snap first"; snap install snapd; sleep 5; snap wait system seed.loaded; snap install lxd; }
  fi
  lxd waitready --timeout=120
  if [ -z "$(lxc storage list -f csv 2>/dev/null)" ]; then echo "Setting LXD up for the first time"; lxd init --auto --storage-backend=dir; fi
  if lxc info ${CONTAINER} >/dev/null 2>&1; then
    [ "$(mark)" = worker ] || { echo "There is already a container called ${CONTAINER} that Legion did not make. Rename it first." >&2; exit 1; }
    echo "Using the container ${CONTAINER} again"; lxc start ${CONTAINER} 2>/dev/null || true
  else
    echo "Downloading Ubuntu 24.04 and making the container ${CONTAINER}"
    lxc launch -q ubuntu:24.04 ${CONTAINER} -c user.legion=worker -c boot.autostart=true
  fi
  # Inside the container, this port leads to the General's tunnel, which ends on the VPS.
  lxc config device get ${CONTAINER} general listen >/dev/null 2>&1 || lxc config device add ${CONTAINER} general proxy bind=instance listen=tcp:127.0.0.1:${TUNNEL_PORT} connect=tcp:127.0.0.1:${TUNNEL_PORT}
  echo "Waiting for the container to start"
  timeout 180 lxc exec ${CONTAINER} -T -- cloud-init status --wait >/dev/null 2>&1 || true
  for i in 1 2 3 4 5 6; do lxc exec ${CONTAINER} -T -- curl -4fsS -m 8 -o /dev/null https://www.google.com/generate_204 2>/dev/null && { echo "The container has internet"; return 0; }; sleep 2; done
  if iptables -S DOCKER-USER >/dev/null 2>&1; then echo "Docker on this VPS keeps the container off the internet. Run this there, then try again: sudo iptables -I DOCKER-USER -i lxdbr0 -j ACCEPT && sudo iptables -I DOCKER-USER -o lxdbr0 -j ACCEPT" >&2
  else echo "The container has no internet. A firewall on this VPS, such as ufw, may be blocking the network lxdbr0." >&2; fi
  exit 1
}
main </dev/null`;

const DELETE_CONTAINER = `${HAS_LXD}
main() { if [ "$(mark)" = worker ]; then lxc delete --force ${CONTAINER}; fi; }
main </dev/null`;

/** Lets a user other than root use sudo without a password, which the General cannot type. Goes away with the worker. */
const SUDOERS = '/etc/sudoers.d/90-legion';
// With -k, sudo does not count a password that was typed a moment ago.
const ALLOW_SUDO = `[ "$(id -u)" = 0 ] || sudo -kn true 2>/dev/null || { echo "$(id -un) ALL=(ALL) NOPASSWD:ALL" | sudo tee ${SUDOERS} >/dev/null && sudo chmod 440 ${SUDOERS}; }`;

/** The same cleaning for a person to paste on a VPS that the General cannot reach. The scripts hold no single quote. */
export const cleanByHand = (link: { container?: boolean }): string =>
  `${link.container ? `sudo /snap/bin/lxc delete --force ${CONTAINER}` : `sudo sh -c '${RETIRE.trim()}'`}\nsed -i '/ legion-general$/d' ~/.ssh/authorized_keys\nsudo rm -f ${SUDOERS}`;

const fields = (text: string) => new Map([...text.matchAll(/^(\w+)=(.*)$/gm)].map((m) => [m[1]!, m[2]!.trim()]));

export class Links {
  readonly #store: Store;
  readonly #dir: string;
  readonly #hubPort: number;
  readonly #tasks = new Map<string, Task>();
  readonly #tunnels = new Map<string, { child: ChildProcess | null; key: string; stopped: boolean; error: string | null; up: boolean }>();
  #publicKey: Promise<string> | null = null;

  /** `hubPort` answers workers only, on this machine only. */
  constructor(store: Store, dir: string, hubPort: number) { this.#store = store; this.#dir = dir; this.#hubPort = hubPort; }

  get #keyFile() { return join(this.#dir, 'id_ed25519'); }

  publicKey(): Promise<string> {
    this.#publicKey ??= (async () => {
      await mkdir(this.#dir, { recursive: true, mode: 0o700 });
      if (!existsSync(this.#keyFile)) await this.#run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'legion-general', '-f', this.#keyFile]);
      return readFileSync(`${this.#keyFile}.pub`, 'utf8').trim();
    })();
    return this.#publicKey;
  }

  /** The one command a person runs on the VPS, as any user. It also prints the fingerprint to compare. */
  async command(): Promise<string> {
    return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${await this.publicKey()}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && { ${ALLOW_SUDO}; }; ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`;
  }

  task(id: string): Task | null { return this.#tasks.get(id) ?? null; }
  tunnel(name: string): { up: boolean; error: string | null } | null {
    const t = this.#tunnels.get(name);
    return t ? { up: t.up, error: t.error } : null;
  }

  startCheck(target: Target): Task {
    return this.#start('check', null, checkSteps(target), async (task) => { await this.#check(task, target); });
  }

  /** `hostKey` is the one the person saw during the check. A different one stops the setup. */
  startSetup(name: string, target: Target, hostKey: string): Task {
    const busy = [...this.#tasks.values()].find((t) => t.kind === 'setup' && t.name === name && t.state === 'running');
    if (busy) return busy;
    return this.#start('setup', name, [...checkSteps(target), ...(target.container ? [CONTAINER_STEP] : []), ...SETUP_STEPS], async (task) => {
      const found = await this.#check(task, target, hostKey);
      await this.#setUp(task, name, { ...target, hostKey }, found);
    });
  }

  /**
   * Cleans the VPS and then removes the worker. When the VPS cannot be cleaned the worker stays, because the General would
   * lose its way back to what is left there, unless `anyway` says so. `problem` tells why.
   */
  async remove(name: string, anyway = false): Promise<{ removed: boolean; cleaned: boolean; problem?: string; byHand?: string }> {
    const link = (await this.#store.links()).find((l) => l.name === name)?.link;
    let cleaned = false;
    if (link) {
      this.#stopTunnel(name);
      try {
        const key = (await this.publicKey()).split(' ')[1]!;
        const pin = await this.#pin(name, link);
        await this.#script(link, pin, link.container ? DELETE_CONTAINER : RETIRE, true);
        // Last, because after this the General has no way in.
        await this.#script(link, pin, `${link.user === 'root' ? '' : 'sudo -n '}rm -f ${SUDOERS}\nsed -i '\\#${key}#d' ~/.ssh/authorized_keys`);
        cleaned = true;
      } catch (error) {
        if (!anyway) { await this.sync(); return { removed: false, cleaned, problem: (error as Error).message, byHand: cleanByHand(link) }; }
      }
    }
    return { removed: await this.#store.removeWorker(name), cleaned };
  }

  /** Opens tunnels for new links and closes those of removed ones. */
  async sync(): Promise<void> {
    const links = await this.#store.links();
    for (const name of this.#tunnels.keys()) if (!links.some((l) => l.name === name)) this.#stopTunnel(name);
    for (const { name, link } of links) {
      const key = JSON.stringify(link);
      if (this.#tunnels.get(name)?.key === key) continue;
      this.#stopTunnel(name);
      const tunnel = { child: null, key, stopped: false, error: null, up: false };
      this.#tunnels.set(name, tunnel);
      void this.#keepTunnel(name, link, tunnel);
    }
  }

  close(): void { for (const name of [...this.#tunnels.keys()]) this.#stopTunnel(name); }

  #stopTunnel(name: string): void {
    const tunnel = this.#tunnels.get(name);
    if (!tunnel) return;
    tunnel.stopped = true;
    tunnel.child?.kill();
    this.#tunnels.delete(name);
  }

  async #keepTunnel(name: string, link: Link, tunnel: { child: ChildProcess | null; stopped: boolean; error: string | null; up: boolean }): Promise<void> {
    for (let failures = 0; !tunnel.stopped;) {
      const startedAt = Date.now();
      try {
        const pin = await this.#pin(name, link);
        await this.#script(link, pin, FREE_PORT, true);
        if (tunnel.stopped) return;
        const child = spawn('ssh', ['-N', '-o', 'ExitOnForwardFailure=yes', '-R', `127.0.0.1:${TUNNEL_PORT}:127.0.0.1:${this.#hubPort}`, ...this.#sshArgs(link, pin)], { stdio: ['ignore', 'ignore', 'pipe'] });
        tunnel.child = child;
        let complaint = '';
        child.stderr.on('data', (chunk: Buffer) => { complaint = `${complaint}${chunk}`.slice(-500); });
        const opened = setTimeout(() => { tunnel.up = true; tunnel.error = null; }, 3000);
        await new Promise<void>((resolve) => { child.once('close', () => resolve()); child.once('error', (e) => { complaint = e.message; resolve(); }); });
        clearTimeout(opened);
        tunnel.error = explain(complaint) || 'The connection closed';
      } catch (error) { tunnel.error = (error as Error).message; }
      tunnel.up = false;
      tunnel.child = null;
      failures = Date.now() - startedAt > 120_000 ? 0 : failures + 1;
      if (!tunnel.stopped) await sleep(Math.min(60, 5 * 2 ** Math.min(failures, 4)) * 1000, undefined, { ref: false });
    }
  }

  #start(kind: Task['kind'], name: string | null, steps: [string, string][], run: (task: Task) => Promise<void>): Task {
    const task: Task = { id: randomUUID(), kind, name, state: 'running', steps: steps.map(([id, label]) => ({ id, label, state: 'waiting', detail: '' })), log: [], found: null };
    this.#tasks.set(task.id, task);
    for (const old of [...this.#tasks.keys()].slice(0, -20)) if (this.#tasks.get(old)?.state !== 'running') this.#tasks.delete(old);
    run(task).then(() => { task.state = 'ok'; }, (error: Error) => {
      if (!(error instanceof StepError)) console.error(error);
      const step = task.steps.find((s) => s.state === 'running');
      if (step) { step.state = 'failed'; step.detail = error.message; }
      task.log.push(error.message);
      task.state = 'failed';
    });
    return task;
  }

  async #step(task: Task, id: string, run: () => Promise<string | { warning: string }>): Promise<void> {
    const step = task.steps.find((s) => s.id === id)!;
    step.state = 'running';
    task.log.push(step.label);
    const result = await run();
    step.state = typeof result === 'string' ? 'ok' : 'warning';
    step.detail = typeof result === 'string' ? result : result.warning;
    task.log.push(step.detail);
  }

  async #check(task: Task, target: Target, expectedKey?: string): Promise<Found> {
    const pin = this.#pinFile(`check-${task.id}`);
    let info = new Map<string, string>();
    let hostKey = '';
    let fingerprint = '';
    await this.#step(task, 'reach', async () => {
      await canConnect(target);
      hostKey = await this.#scan(target);
      if (expectedKey && !sameKey(hostKey, expectedKey)) throw new StepError('This is not the machine that was checked: its identity changed. Check it again, and compare the fingerprint.');
      await writeFile(pin, hostKey, { mode: 0o600 });
      fingerprint = /SHA256:\S+/.exec(await this.#run('ssh-keygen', ['-lf', pin]))?.[0] ?? '';
      return `${target.address} answers on port ${target.port}`;
    });
    await this.#step(task, 'login', async () => {
      info = fields(await this.#script(target, pin, PROBE));
      return `Logged in as ${target.user}`;
    });
    await this.#step(task, 'admin', async () => {
      if (info.get('uid') !== '0' && info.get('sudo') !== '1') throw new StepError(`${target.user} cannot use sudo without a password. Go back a step, and run the command there again as ${target.user}: it allows this. If it fails, use root.`);
      return info.get('uid') === '0' ? 'Is root' : 'Can use sudo';
    });
    await this.#step(task, 'system', async () => {
      const name = info.get('osname')?.replaceAll('"', '') ?? 'an unknown system';
      if (!['ubuntu', 'debian'].includes(info.get('os')?.replaceAll('"', '') ?? '')) throw new StepError(`It runs ${name}. Legion needs Ubuntu or Debian.`);
      if (!['x86_64', 'aarch64'].includes(info.get('arch') ?? '')) throw new StepError(`Its processor (${info.get('arch')}) is not supported.`);
      if (info.get('systemd') !== '1') throw new StepError('It has no systemd, which keeps the worker running.');
      return `${name}, ${info.get('arch')}`;
    });
    const memoryMb = Number(info.get('memory') ?? 0);
    const diskMb = Number(info.get('disk') ?? 0);
    await this.#step(task, 'size', async () => {
      const text = `${(memoryMb / 1024).toFixed(1)} GB of memory, ${(diskMb / 1024).toFixed(1)} GB of disk free`;
      if (diskMb < 2500) throw new StepError(`Only ${text}. Legion needs 2.5 GB of disk.`);
      if (memoryMb < 700) throw new StepError(`Only ${text}. The browser needs at least 1 GB of memory.`);
      return memoryMb < 960 ? { warning: `${text}. It may run out; 1 GB or more is safer.` } : text;
    });
    const ip = info.get('ip') ?? null;
    const country = info.get('loc') ?? null;
    await this.#step(task, 'internet', async () => {
      if (info.get('notool')) return { warning: 'Not known yet: the VPS has neither curl nor wget. The setup installs curl.' };
      if (info.get('google') !== '1') throw new StepError('It cannot open www.google.com. Check its firewall and DNS.');
      if (country && CONSENT_COUNTRIES.has(country)) return { warning: `Works, but Google often shows visitors from ${countryName(country)} a cookie page first. Legion declines the cookies and goes on. If that fails, it pauses this soldier and tells you.` };
      return ip ? `Public IP ${ip}${country ? `, ${countryName(country)}` : ''}` : 'Google answers';
    });
    if (target.container) await this.#step(task, 'lxc', async () => {
      const lxd = fields(await this.#script(target, pin, LXD_PROBE, true));
      const others = Number(lxd.get('others') ?? 0);
      if (lxd.get('taken')) throw new StepError(`It already has a container called ${CONTAINER} that Legion did not make. Rename that one first.`);
      if (lxd.get('lxd') === 'broken') throw new StepError(`LXD is installed, but does not answer${lxd.get('said') ? `: ${lxd.get('said')}` : ''}. "sudo snap logs lxd" on the VPS shows more.`);
      if (lxd.get('lxd') === 'off') throw new StepError('LXD is there, but switched off. Turn it on with "sudo snap start --enable lxd" on the VPS, then check again. Containers it already has may start with it.');
      if (lxd.get('own')) return `LXD ${lxd.get('lxd')} is there, and so is Legion’s container, which is used again`;
      if (lxd.get('lxd')) return `LXD ${lxd.get('lxd')} is there already. ${others ? `Its ${others === 1 ? 'other container stays' : `${others} other containers stay`} as ${others === 1 ? 'it is' : 'they are'}.` : 'It has no other containers.'}`;
      if (diskMb < 4500) throw new StepError('LXD is not there yet, and with it Legion needs 4.5 GB of free disk.');
      if (lxd.get('inside')) return { warning: `LXD is not there yet, and this VPS is itself a container (${lxd.get('inside')}), which often cannot hold another. If the setup fails, choose "Straight on the VPS".` };
      return `LXD is not there yet${lxd.get('classic') ? ', only the older LXC tools' : ''}. The setup installs it.`;
    });
    const sharesLimitWith = ip ? await this.#sharedWith(ip) : null;
    task.found = { fingerprint, hostKey, os: info.get('osname')?.replaceAll('"', '') ?? '', memoryMb, diskMb, ip, country, sharesLimitWith, comrades: sharesLimitWith ? await this.#store.workersOn(sharesLimitWith) : [] };
    return task.found;
  }

  /** Two workers behind one public IP must share its daily limit. */
  async #sharedWith(ip: string): Promise<string | null> {
    const known = await this.#store.egressAt(ip);
    if (known) return known;
    // A worker that has not reported its IP yet may sit next to the hub.
    return (await publicNetwork())?.ip === ip ? this.#store.onlyLocalEgress() : null;
  }

  async #setUp(task: Task, name: string, link: Link, found: Found): Promise<void> {
    const pin = await this.#pin(name, link);
    const log = (line: string) => { if (line.trim()) { task.log.push(line.trim().slice(0, 300)); if (task.log.length > 400) task.log.splice(0, 100); } };
    const remote = (script: string, env: Record<string, string> = {}) =>
      this.#script(link, pin, `${Object.entries(env).map(([k, v]) => `${k}='${v}'`).join('\n')}\n${script}`, true, log, link.container);
    if (link.container) await this.#step(task, 'container', async () => { await this.#script(link, pin, MAKE_CONTAINER, true, log); return `${CONTAINER}, with Ubuntu 24.04`; });
    await this.#step(task, 'prepare', async () => { await remote(PREPARE); return 'Up to date'; });
    await this.#step(task, 'node', async () => { await remote(NODE, { VERSION: process.version }); return `Node ${process.version}`; });
    await this.#step(task, 'code', async () => { await this.#copyCode(link, pin); return 'Copied over SSH'; });
    await this.#step(task, 'browser', async () => { await remote(BROWSER); return 'Chromium, without a screen'; });
    await this.#step(task, 'test', async () => (await remote(TEST)).trim().split('\n').at(-1) ?? 'Works');
    await this.#step(task, 'join', async () => {
      const token = await this.#store.addWorker(name, found.sharesLimitWith ?? await this.#store.egressOf(name) ?? name);
      await this.#store.setLink(name, link);
      await this.sync();
      await remote(JOIN, { PORT: String(TUNNEL_PORT), TOKEN: token });
      for (let i = 0; i < 45; i += 1) {
        if (await this.#store.isOnline(name)) return `${name} is on duty`;
        await sleep(2000);
      }
      throw new StepError(`Installed, but ${name} has not reported in. ${this.tunnel(name)?.error ?? `Run "sudo ${link.container ? `/snap/bin/lxc exec ${CONTAINER} -- ` : ''}journalctl -u legion-worker" on the VPS to see why.`}`);
    });
  }

  async #copyCode(link: Link, pin: string): Promise<void> {
    const tar = spawn('tar', ['-cz', '--exclude=./public', '--exclude=./test', '--exclude=./src/hub', '--exclude=./src/plan/places.json.gz', '--exclude=./node_modules/typescript', '--exclude=./node_modules/@typescript', '--exclude=./node_modules/@types', '--exclude=./node_modules/pg*', '.'], { cwd: APP_ROOT, stdio: ['ignore', 'pipe', 'ignore'] });
    const command = asAdmin(link, link.container ? inContainer(`sh -c "${UNPACK}"`) : UNPACK);
    const child = spawn('ssh', [...this.#sshArgs(link, pin), command], { stdio: ['pipe', 'ignore', 'pipe'] });
    tar.stdout.pipe(child.stdin);
    child.stdin.on('error', () => undefined);
    await finished(child);
  }

  /** Runs a shell script on the VPS, sent on standard input so that nothing in it needs quoting. */
  async #script(target: Target, pin: string, script: string, admin = false, onLine?: (line: string) => void, inside = false): Promise<string> {
    const child = spawn('ssh', [...this.#sshArgs(target, pin), inside ? asAdmin(target, inContainer('sh -s')) : admin && target.user !== 'root' ? 'sudo -n sh -s' : 'sh -s'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    createInterface({ input: child.stdout }).on('line', (line) => { output += `${line}\n`; onLine?.(line); });
    child.stdin.on('error', () => undefined);
    child.stdin.end(script);
    await finished(child);
    return output;
  }

  #sshArgs(target: Target, pin: string): string[] {
    const options = { IdentitiesOnly: 'yes', BatchMode: 'yes', StrictHostKeyChecking: 'yes', UserKnownHostsFile: pin, GlobalKnownHostsFile: 'none', HostKeyAlias: HOST_ALIAS, ConnectTimeout: '10', ServerAliveInterval: '15', ServerAliveCountMax: '3', LogLevel: 'ERROR' };
    return ['-F', 'none', '-i', this.#keyFile, ...Object.entries(options).flatMap(([k, v]) => ['-o', `${k}=${v}`]), '-p', String(target.port), `${target.user}@${target.address}`];
  }

  #pinFile(name: string) { return join(this.#dir, `host-${name}`); }
  async #pin(name: string, link: Link): Promise<string> {
    await this.publicKey();
    await writeFile(this.#pinFile(name), link.hostKey, { mode: 0o600 });
    return this.#pinFile(name);
  }

  async #scan(target: Target): Promise<string> {
    await this.publicKey();
    const text = await this.#run('ssh-keyscan', ['-T', '8', '-t', 'ed25519', '-p', String(target.port), target.address]).catch(() => '')
      || await this.#run('ssh-keyscan', ['-T', '8', '-t', 'ecdsa,rsa', '-p', String(target.port), target.address]).catch(() => '');
    const keys = text.split('\n').filter((line) => line && !line.startsWith('#')).map((line) => `${HOST_ALIAS} ${line.split(' ').slice(1).join(' ')}`);
    if (!keys.length) throw new StepError(`Something answers on port ${target.port}, but it is not SSH.`);
    return `${keys[0]}\n`;
  }

  async #run(command: string, args: string[]): Promise<string> {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk; });
    await finished(child);
    return output;
  }
}

/** Neither may contain a single quote. */
const asAdmin = (target: Target, command: string) => (target.user === 'root' ? command : `sudo -n sh -c '${command}'`);
const inContainer = (command: string) => `PATH="/snap/bin:$PATH" lxc exec ${CONTAINER} -T -- ${command}`;

const sameKey = (a: string, b: string) => a.trim() === b.trim();
const countryName = (code: string) => { try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? code; } catch { return code; } };

async function finished(child: ChildProcess): Promise<void> {
  let complaint = '';
  child.stderr?.on('data', (chunk: Buffer) => { complaint = `${complaint}${chunk}`.slice(-2000); });
  const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  if (code !== 0) throw new StepError(explain(complaint) || `The command stopped with code ${code}`);
}

/** Turns what SSH says into what to do about it. */
export function explain(text: string): string {
  if (/Permission denied/i.test(text)) return 'It refused the General’s key. Run the command from step 2 on the VPS, as the same user you entered here.';
  if (/Host key verification failed|IDENTIFICATION HAS CHANGED/i.test(text)) return 'Its identity changed since it was linked. If you reinstalled the VPS, link it again.';
  if (/timed out/i.test(text)) return 'It stopped answering.';
  if (/remote port forwarding failed/i.test(text)) return `Port ${TUNNEL_PORT} on the VPS is taken by another program.`;
  if (/administratively prohibited|forwarding.*disabled/i.test(text)) return 'Its SSH server forbids tunnels. Set "AllowTcpForwarding yes" in /etc/ssh/sshd_config.';
  return text.trim().split('\n').at(-1)?.trim() ?? '';
}

async function canConnect({ address, port }: Target): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = connect({ host: address, port, timeout: 8000 });
    const stop = (message: string) => { socket.destroy(); reject(new StepError(message)); };
    socket.once('connect', () => { socket.destroy(); resolve(); });
    socket.once('timeout', () => stop(`No answer from ${address} on port ${port}. Check the address, that the VPS is on, and that its firewall allows port ${port}.`));
    socket.once('error', (error: NodeJS.ErrnoException) => stop({
      ECONNREFUSED: `${address} is on, but no SSH server listens on port ${port}. Check the port, or install openssh-server.`,
      ENOTFOUND: `No machine is called ${address}. Check the spelling, or use its IP address.`,
      EHOSTUNREACH: `There is no route to ${address}. Check the address, and that the General has internet.`,
      ENETUNREACH: 'The General itself has no internet connection.',
    }[error.code ?? ''] ?? error.message));
  });
}
