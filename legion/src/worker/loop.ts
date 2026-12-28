import { setTimeout as sleep } from 'node:timers/promises';
import { hostStats, publicNetwork } from '../host.ts';
import type { Host, Job } from '../protocol.ts';
import { LeaseLostError, type HubClient } from './hub-client.ts';
import { SearchError, type MapsSearcher } from './search.ts';

const HEARTBEAT_MS = 30_000;
const HUB_DOWN_SECONDS = 15;
const CLEANUP_EVERY_MS = 3600_000;
/** Above these shares the browser is restarted before the next search, at most every ten minutes. */
const CLEAN_AT_MEMORY = 80;
const CLEAN_AT_SWAP = 50;
const PRESSURE_CLEANUP_MS = 600_000;

const log = (message: string) => console.log(message);
const full = (used: number | null, total: number | null) => (used && total ? (used / total) * 100 : 0);

export function needsCleanup(host: Host, sinceMs: number): boolean {
  if (sinceMs >= CLEANUP_EVERY_MS) return true;
  const pressed = full(host.memoryUsedMb, host.memoryTotalMb) >= CLEAN_AT_MEMORY || full(host.serviceUsedMb, host.serviceLimitMb) >= CLEAN_AT_MEMORY
    || full(host.swapUsedMb, host.swapTotalMb) >= CLEAN_AT_SWAP;
  return pressed && sinceMs >= PRESSURE_CLEANUP_MS;
}

/** Chromium holds nearly all the memory, so closing it is the cleanup. The next search opens a new one. */
async function cleanUp(searcher: MapsSearcher): Promise<Date> {
  await searcher.close();
  (globalThis as { gc?: () => void }).gc?.();
  return new Date();
}

async function runJob(hub: HubClient, searcher: MapsSearcher, job: Job, signal: AbortSignal, cleanedAt: Date): Promise<void> {
  const lease = { jobId: job.id, leaseToken: job.leaseToken };
  const heartbeat = setInterval(() => { hostStats(cleanedAt).then((host) => hub.heartbeat(job.id, job.leaseToken, host)).catch(() => undefined); }, HEARTBEAT_MS);
  try {
    const result = await searcher.run(job);
    await hub.complete({ ...lease, ...result });
    log(`${job.query} in ${job.city}: ${result.places.length} places, ${result.pages} pages${result.saturated ? ', tile is full and will be split' : ''}`);
  } catch (error) {
    if (error instanceof LeaseLostError) { log('Job was reassigned while this worker was away'); return; }
    if (!(error instanceof SearchError)) throw error;
    const code = signal.aborted ? 'SHUTDOWN' : error.code;
    log(`${job.query} in ${job.city}: ${code} ${error.message}`);
    await hub.fail({ ...lease, code, message: error.message.slice(0, 1000) });
  } finally {
    clearInterval(heartbeat);
  }
}

export async function workLoop(hub: HubClient, searcher: MapsSearcher, signal: AbortSignal): Promise<void> {
  let lastReason: string | null = null;
  let cleanedAt = new Date();
  // Closing the browser makes a running search fail at once, which hands its job back.
  signal.addEventListener('abort', () => { void searcher.close(); }, { once: true });
  while (!signal.aborted) {
    let wait = 1;
    try {
      await publicNetwork();
      let host = await hostStats(cleanedAt);
      if (needsCleanup(host, Date.now() - cleanedAt.getTime())) {
        cleanedAt = await cleanUp(searcher);
        log('Memory cleaned: the browser was closed');
        host = await hostStats(cleanedAt);
      }
      const claim = await hub.claim(host);
      if (claim.restart) { log('Restarting, as the master asked'); break; }
      if (claim.job) await runJob(hub, searcher, claim.job, signal, cleanedAt);
      else {
        wait = claim.waitSeconds;
        // An idle browser would hold a few hundred MB for nothing.
        if (claim.reason !== 'cooling_down') await searcher.close();
        if (claim.reason !== lastReason && claim.reason !== 'cooling_down') log(`Waiting: ${claim.reason}`);
      }
      lastReason = claim.reason;
    } catch (error) {
      log(`Hub problem: ${(error as Error).message}`);
      wait = HUB_DOWN_SECONDS;
    }
    await sleep(wait * 1000, undefined, { signal }).catch(() => undefined);
  }
  await searcher.close();
}
