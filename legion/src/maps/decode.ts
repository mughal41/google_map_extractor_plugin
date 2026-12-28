import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from 'node:zlib';

/** Every Google Maps data response starts with this guard. */
const GUARD = ")]}'";
const DECODERS = [brotliDecompressSync, gunzipSync, zstdDecompressSync];
const MAX_BYTES = 32 * 1024 * 1024;

export class UnreadableResponseError extends Error {}

/** Chromium sometimes hands over a response still compressed, so unpack it here when the guard is missing. */
export function decodeResponse(body: Buffer, encoding = 'none'): string {
  const text = body.toString('utf8');
  if (text.startsWith(GUARD)) return text;
  for (const decode of DECODERS) {
    try {
      const unpacked = decode(body, { maxOutputLength: MAX_BYTES }).toString('utf8');
      if (unpacked.startsWith(GUARD)) return unpacked;
    } catch { /* Not this format. */ }
  }
  throw new UnreadableResponseError(`Unreadable response: ${body.length} bytes, encoding ${encoding}, starts with ${body.subarray(0, 12).toString('hex')}`);
}
