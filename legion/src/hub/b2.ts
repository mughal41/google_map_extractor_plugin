/** The few parts of Backblaze's B2 Native API (v4) that backups need. */
import { createHash } from 'node:crypto';
import { createReadStream, openAsBlob } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

export interface B2Key { keyId: string; key: string; bucketId: string; bucket: string; prefix: string }
export interface RemoteFile { name: string; bytes: number; at: Date }

interface Account {
  accountId: string; authorizationToken: string;
  apiInfo: { storageApi: { apiUrl: string; downloadUrl: string; allowed: { buckets?: { id: string; name: string | null }[] | null; capabilities: string[]; namePrefix?: string | null } } };
}
const HOME = 'https://api.backblazeb2.com';
const TRIES = 5;
const encode = (name: string) => name.split('/').map(encodeURIComponent).join('/');

export class B2Error extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function answer<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as (T & { message?: string; code?: string }) | null;
  if (response.ok && body) return body;
  throw new B2Error(response.status, `Backblaze answered ${response.status}: ${body?.message || body?.code || 'no reason given'}`);
}

async function authorize(keyId: string, key: string, home: string): Promise<Account> {
  const response = await fetch(`${home}/b2api/v4/b2_authorize_account`, { headers: { authorization: `Basic ${Buffer.from(`${keyId}:${key}`).toString('base64')}` }, signal: AbortSignal.timeout(20_000) });
  if (response.status === 401) throw new B2Error(401, 'Backblaze does not accept this key. Copy the key ID and the application key again.');
  return answer<Account>(response);
}

const call = async <T>(account: Account, name: string, body: object): Promise<T> => answer<T>(await fetch(`${account.apiInfo.storageApi.apiUrl}/b2api/v4/${name}`, {
  method: 'POST', headers: { authorization: account.authorizationToken, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
}));

/** Checks a key and finds its bucket. The bucket's name is needed only for a key that opens several. */
export async function findBucket(keyId: string, key: string, wanted: string, home = HOME): Promise<B2Key> {
  const account = await authorize(keyId, key, home);
  const { allowed } = account.apiInfo.storageApi;
  const lacking = ['listBuckets', 'listFiles', 'readFiles', 'writeFiles'].filter((c) => !allowed.capabilities.includes(c));
  if (lacking.length) throw new Error('This key may not read and write. Make one with "Read and Write" access.');
  const own = allowed.buckets ?? [];
  const only = wanted ? own.find((b) => b.name === wanted) : own.length === 1 ? own[0] : undefined;
  if (own.length && !only) throw new Error(wanted ? `This key does not open a bucket called "${wanted}"` : 'This key opens several buckets. Type the name of the one to use.');
  if (!only && !wanted) throw new Error('This key opens every bucket. Type the name of the one to use, or better, make a key for that bucket alone.');
  const { buckets } = await call<{ buckets: { bucketId: string; bucketName: string; bucketType: string }[] }>(account, 'b2_list_buckets', { accountId: account.accountId, ...(only ? { bucketId: only.id } : { bucketName: wanted }) });
  const bucket = buckets[0];
  if (!bucket) throw new Error(`There is no bucket called "${wanted}"`);
  if (bucket.bucketType !== 'allPrivate') throw new Error(`Anyone can read the bucket "${bucket.bucketName}". Set it to private on Backblaze first.`);
  return { keyId, key, bucketId: bucket.bucketId, bucket: bucket.bucketName, prefix: allowed.namePrefix ?? '' };
}

export class B2 {
  readonly #key: B2Key;
  readonly #home: string;
  #account: Account | null = null;
  #upload: { uploadUrl: string; authorizationToken: string } | null = null;

  constructor(key: B2Key, home = HOME) { this.#key = key; this.#home = home; }

  /** Runs again with a new token or address when Backblaze is busy or the old one ran out. */
  async #steady<T>(run: (account: Account) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        this.#account ??= await authorize(this.#key.keyId, this.#key.key, this.#home);
        return await run(this.#account);
      } catch (error) {
        const passing = !(error instanceof B2Error) || [401, 408, 429].includes(error.status) || error.status >= 500;
        if (!passing || attempt >= TRIES) throw error;
        this.#upload = null;
        if (error instanceof B2Error && error.status === 401) {
          if (attempt > 2) throw error;
          this.#account = null;
        }
        await sleep(500 * 2 ** (attempt - 1));
      }
    }
  }

  /** B2 checks the SHA-1 and refuses a file that was damaged on the way. */
  async upload(name: string, path: string, type: string): Promise<number> {
    const sha1 = createHash('sha1');
    for await (const chunk of createReadStream(path)) sha1.update(chunk as Buffer);
    const digest = sha1.digest('hex');
    const body = await openAsBlob(path);
    await this.#steady(async (account) => {
      this.#upload ??= await call<{ uploadUrl: string; authorizationToken: string }>(account, 'b2_get_upload_url', { bucketId: this.#key.bucketId });
      await answer(await fetch(this.#upload.uploadUrl, {
        method: 'POST', body, signal: AbortSignal.timeout(30 * 60_000),
        headers: { authorization: this.#upload.authorizationToken, 'x-bz-file-name': encode(this.#key.prefix + name), 'content-type': type, 'x-bz-content-sha1': digest },
      }));
    });
    return body.size;
  }

  async list(prefix: string): Promise<RemoteFile[]> {
    const found: RemoteFile[] = [];
    let startFileName: string | null = null;
    do {
      const page: { files: { fileName: string; contentLength: number; uploadTimestamp: number; action: string }[]; nextFileName: string | null } = await this.#steady((account) =>
        call(account, 'b2_list_file_names', { bucketId: this.#key.bucketId, prefix: this.#key.prefix + prefix, maxFileCount: 1000, ...(startFileName ? { startFileName } : {}) }));
      found.push(...page.files.filter((f) => f.action === 'upload').map((f) => ({ name: f.fileName.slice(this.#key.prefix.length), bytes: f.contentLength, at: new Date(f.uploadTimestamp) })));
      startFileName = page.nextFileName;
    } while (startFileName);
    return found;
  }

  async download(name: string, path: string): Promise<void> {
    await this.#steady(async (account) => {
      const response = await fetch(`${account.apiInfo.storageApi.downloadUrl}/file/${encodeURIComponent(this.#key.bucket)}/${encode(this.#key.prefix + name)}`,
        { headers: { authorization: account.authorizationToken }, signal: AbortSignal.timeout(30 * 60_000) });
      if (!response.ok || !response.body) await answer(response);
      const sha1 = createHash('sha1');
      const file = await open(path, 'w', 0o600);
      try { for await (const chunk of response.body!) { sha1.update(chunk); await file.write(chunk); } } finally { await file.close(); }
      const wanted = response.headers.get('x-bz-content-sha1')?.replace(/^unverified:/, '');
      if (wanted && wanted !== 'none' && wanted !== sha1.digest('hex')) { await rm(path); throw new Error(`${name} arrived damaged`); }
    });
  }
}
