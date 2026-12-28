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
/** Google shows a cookie consent page to visitors from here, which stops a worker. */
const CONSENT_COUNTRIES = new Set('AT BE BG CH CY CZ DE DK EE ES FI FR GB GR HR HU IE IS IT LI LT LU LV MT NL NO PL PT RO SE SI SK'.split(' '));

export const targetSchema = z.object({
  address: z.string().trim().max(253).refine((a) => isIP(a) > 0 || /^(?=.*[a-z])[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(a), 'Use an IP address such as 203.0.113.7, or a host name'),
  port: z.number().int().min(1).max(65535).default(22),
  user: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/, 'Use a Linux user name, such as root').default('root'),
});
export type Target = z.infer<typeof targetSchema>;

export interface Step { id: string; label: string; state: 'waiting' | 'running' | 'ok' | 'warning' | 'failed'; detail: string }
export interface Task { id: string; kind: 'check' | 'setup'; name: string | null; state: 'running' | 'ok' | 'failed'; steps: Step[]; log: string[]; found: Found | null }
/** What the check learned about the VPS. */
export interface Found { fingerprint: string; hostKey: string; os: string; memoryMb: number; diskMb: number; ip: string | null; country: string | null; sharesLimitWith: string | null;
  /** The soldiers already behind that IP. */
  comrades: string[] }

class StepError extends Error {}

const CHECK_STEPS: [string, string][] = [['reach', 'Can be reached'], ['login', 'Lets the General in'], ['admin', 'Has admin rights'], ['system', 'System is supported'], ['size', 'Memory and disk'], ['internet', 'Reaches Google']];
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

const RETIRE = String.raw`
systemctl disable --now legion-worker 2>/dev/null; rm -f /etc/systemd/system/legion-worker.service /etc/legion/legion.env; systemctl daemon-reload; true`;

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

  /** The one command a person runs on the VPS. It also prints the fingerprint to compare. */
  async command(): Promise<string> {
    return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${await this.publicKey()}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`;
  }

  task(id: string): Task | null { return this.#tasks.get(id) ?? null; }
  tunnel(name: string): { up: boolean; error: string | null } | null {
    const t = this.#tunnels.get(name);
    return t ? { up: t.up, error: t.error } : null;
  }

  startCheck(target: Target): Task {
    return this.#start('check', null, CHECK_STEPS, async (task) => { await this.#check(task, target); });
  }

  /** `hostKey` is the one the person saw during the check. A different one stops the setup. */
  startSetup(name: string, target: Target, hostKey: string): Task {
    const busy = [...this.#tasks.values()].find((t) => t.kind === 'setup' && t.name === name && t.state === 'running');
    if (busy) return busy;
    return this.#start('setup', name, [...CHECK_STEPS, ...SETUP_STEPS], async (task) => {
      const found = await this.#check(task, target, hostKey);
      await this.#setUp(task, name, { ...target, hostKey }, found);
    });
  }

  /** Removes a worker, and Legion's service from its VPS when that still answers. */
  async remove(name: string): Promise<{ removed: boolean; cleaned: boolean }> {
    const link = (await this.#store.links()).find((l) => l.name === name)?.link;
    let cleaned = false;
    if (link) {
      this.#stopTunnel(name);
      const key = (await this.publicKey()).split(' ')[1]!;
      cleaned = await this.#script(link, await this.#pin(name, link), RETIRE, true)
        .then(() => this.#script(link, this.#pinFile(name), `sed -i '\\#${key}#d' ~/.ssh/authorized_keys`)).then(() => true, () => false);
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
      if (info.get('uid') !== '0' && info.get('sudo') !== '1') throw new StepError(`${target.user} cannot use sudo without a password. Use root, or allow it for this user.`);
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
      if (country && CONSENT_COUNTRIES.has(country)) return { warning: `Works, but Google often shows visitors from ${countryName(country)} a cookie consent page. Legion then pauses this soldier. A VPS outside Europe is safer.` };
      return ip ? `Public IP ${ip}${country ? `, ${countryName(country)}` : ''}` : 'Google answers';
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
      this.#script(link, pin, `${Object.entries(env).map(([k, v]) => `${k}='${v}'`).join('\n')}\n${script}`, true, log);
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
      throw new StepError(`Installed, but ${name} has not reported in. ${this.tunnel(name)?.error ?? 'Run "journalctl -u legion-worker" on the VPS to see why.'}`);
    });
  }

  async #copyCode(link: Link, pin: string): Promise<void> {
    const tar = spawn('tar', ['-cz', '--exclude=./public', '--exclude=./test', '--exclude=./src/hub', '--exclude=./src/plan/places.json.gz', '--exclude=./node_modules/typescript', '--exclude=./node_modules/@typescript', '--exclude=./node_modules/@types', '--exclude=./node_modules/pg*', '.'], { cwd: APP_ROOT, stdio: ['ignore', 'pipe', 'ignore'] });
    const command = link.user === 'root' ? UNPACK : `sudo -n sh -c '${UNPACK}'`;
    const child = spawn('ssh', [...this.#sshArgs(link, pin), command], { stdio: ['pipe', 'ignore', 'pipe'] });
    tar.stdout.pipe(child.stdin);
    child.stdin.on('error', () => undefined);
    await finished(child);
  }

  /** Runs a shell script on the VPS, sent on standard input so that nothing in it needs quoting. */
  async #script(target: Target, pin: string, script: string, admin = false, onLine?: (line: string) => void): Promise<string> {
    const child = spawn('ssh', [...this.#sshArgs(target, pin), admin && target.user !== 'root' ? 'sudo -n sh -s' : 'sh -s'], { stdio: ['pipe', 'pipe', 'pipe'] });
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
