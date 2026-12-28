/** Reads a machine's health from Linux itself. Used by workers and by the hub. */
import { readFile, stat, statfs } from 'node:fs/promises';
import { loadavg } from 'node:os';
import type { Host } from './protocol.ts';

const MB = 1024 * 1024;
const read = (path: string) => readFile(path, 'utf8').catch(() => '');
const mb = (bytes: number) => Math.round(bytes / MB);

/** `systemd` leaves this file behind when the kernel stops the service for using too much memory. */
const MEMORY_KILL_FILE = '/var/lib/legion/memory-kill';
let killsSeen = 0;
let lastKill: Date | null = null;

export function parseTable(text: string): Map<string, number> {
  return new Map([...text.matchAll(/^(\w+):?\s+(\d+)/gm)].map((m) => [m[1]!, Number(m[2])]));
}

/** What the service holds, without the file cache the kernel would give back on demand. */
export function serviceMemory(current: string, table: string, max: string): { used: number | null; limit: number | null } {
  const t = parseTable(table);
  if (!Number(current)) return { used: null, limit: null };
  return { used: Math.max(0, Number(current) - (t.get('inactive_file') ?? 0) - (t.get('active_file') ?? 0)), limit: Number(max) || null };
}

/** Public IP and country, asked at most every six hours. */
let network: { ip: string; country: string } | null = null;
let networkAskedAt = 0;
export function parseTrace(text: string): { ip: string; country: string } | null {
  const get = (key: string) => new RegExp(`^${key}=(.+)$`, 'm').exec(text)?.[1]?.trim();
  const ip = get('ip');
  return ip ? { ip, country: get('loc') ?? '' } : null;
}
export async function publicNetwork(): Promise<typeof network> {
  // Ask again soon while it is unknown, rarely once it is known.
  if (Date.now() - networkAskedAt < (network ? 6 * 3600_000 : 300_000)) return network;
  networkAskedAt = Date.now();
  try {
    network = parseTrace(await (await fetch('https://www.cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(8000) })).text()) ?? network;
  } catch { /* Not worth stopping for: it is only shown on the dashboard. */ }
  return network;
}

export async function hostStats(lastCleanupAt: Date | null = null): Promise<Host> {
  const group = /^0::(.+)$/m.exec(await read('/proc/self/cgroup'))?.[1] ?? '/';
  const inGroup = (file: string) => read(`/sys/fs/cgroup${group}/${file}`);
  const [meminfo, current, table, max, events, disk, killFile] = await Promise.all([
    read('/proc/meminfo'), inGroup('memory.current'), inGroup('memory.stat'), inGroup('memory.max'), inGroup('memory.events'),
    statfs('/'), stat(MEMORY_KILL_FILE).catch(() => null),
  ]);
  const kb = parseTable(meminfo);
  const get = (key: string) => (kb.get(key) ?? 0) * 1024;
  const service = serviceMemory(current, table, max);
  const kills = parseTable(events).get('oom_kill') ?? 0;
  if (kills > killsSeen) lastKill = new Date();
  killsSeen = kills;
  if (killFile && killFile.mtime > (lastKill ?? new Date(0))) lastKill = killFile.mtime;
  return {
    load: Math.round((loadavg()[0] ?? 0) * 100) / 100,
    memoryUsedMb: mb(get('MemTotal') - get('MemAvailable')), memoryTotalMb: mb(get('MemTotal')),
    serviceUsedMb: service.used === null ? null : mb(service.used), serviceLimitMb: service.limit === null ? null : mb(service.limit),
    swapUsedMb: mb(get('SwapTotal') - get('SwapFree')), swapTotalMb: mb(get('SwapTotal')),
    diskUsedMb: mb((disk.blocks - disk.bfree) * disk.bsize), diskTotalMb: mb((disk.blocks - disk.bfree + disk.bavail) * disk.bsize),
    lastCleanupAt: lastCleanupAt?.toISOString() ?? null,
    lastMemoryKillAt: lastKill?.toISOString() ?? null,
    network,
  };
}
