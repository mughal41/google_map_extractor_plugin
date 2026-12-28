import { setTimeout as sleep } from 'node:timers/promises';
import { claimResponseSchema, type ClaimResponse, type Completion, type Failure, type Host } from '../protocol.ts';

export class LeaseLostError extends Error {}

export class HubClient {
  readonly #base: string;
  readonly #token: string;

  constructor(base: string, token: string) {
    this.#base = base.replace(/\/$/, '');
    this.#token = token;
  }

  async claim(host: Host): Promise<ClaimResponse> {
    return claimResponseSchema.parse(await this.#post('claim', { host }, 1));
  }

  heartbeat(jobId: number, leaseToken: string, host: Host) { return this.#post('heartbeat', { jobId, leaseToken, host }, 1); }
  /** Results are worth keeping, so ride out a hub restart. */
  complete(result: Completion) { return this.#post('complete', result, 6); }
  fail(failure: Failure) { return this.#post('fail', failure, 3); }

  async #post(action: string, body: unknown, tries: number): Promise<unknown> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const response = await fetch(`${this.#base}/api/worker/${action}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.#token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20_000),
        });
        if (response.status === 409) throw new LeaseLostError('Lease lost');
        if (response.ok) return await response.json();
        const message = `Hub answered ${response.status}: ${(await response.text()).slice(0, 200)}`;
        if (response.status < 500) throw Object.assign(new Error(message), { permanent: true });
        throw new Error(message);
      } catch (error) {
        const permanent = error instanceof LeaseLostError || (error as { permanent?: boolean }).permanent;
        if (permanent || attempt >= tries) throw error;
        await sleep(2 ** attempt * 1000);
      }
    }
  }
}
