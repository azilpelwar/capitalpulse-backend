import {
  DOWNLOAD_TIMEOUT_MS,
  MAX_DOWNLOAD_BYTES,
} from './tmx-source.js';

/**
 * Shared User-Agent for exchange downloads. api.nasdaq.com and niftyindices.com
 * hold the connection open (no response, 60 s timeout) for bot-style agents;
 * on 2026-12-21 both timed out from AWS with the old "compatible; …" UA while
 * TSX answered. Use a full desktop browser UA.
 */
export const SECTOR_FETCH_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export type FetchTextFn = (url: string) => Promise<string>;
export type FetchBytesFn = (url: string) => Promise<Buffer>;

export { DOWNLOAD_TIMEOUT_MS, MAX_DOWNLOAD_BYTES };

async function fetchResponse(
  url: string,
  accept: string,
): Promise<Response> {
  const response = await fetch(url, {
    headers: {
      'User-Agent': SECTOR_FETCH_USER_AGENT,
      Accept: accept,
      'Accept-Language': 'en-US,en;q=0.9',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} for ${url}`);
  }
  return response;
}

/**
 * Read the response body while enforcing MAX_DOWNLOAD_BYTES.
 * Streams chunk-by-chunk so a huge body is aborted before full buffering.
 */
export async function readBodyCapped(
  response: Response,
  maxBytes: number = MAX_DOWNLOAD_BYTES,
): Promise<Buffer> {
  const contentLength = response.headers.get('content-length');
  if (contentLength != null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(
        `response Content-Length ${declared} exceeds MAX_DOWNLOAD_BYTES (${maxBytes})`,
      );
    }
  }

  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`response exceeds MAX_DOWNLOAD_BYTES (${maxBytes})`);
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`response exceeds MAX_DOWNLOAD_BYTES (${maxBytes})`);
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  }

  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

export async function fetchText(url: string): Promise<string> {
  const response = await fetchResponse(url, 'text/csv,application/json,text/html,*/*');
  const buf = await readBodyCapped(response);
  return buf.toString('utf8');
}

export async function fetchBytes(url: string): Promise<Buffer> {
  const response = await fetchResponse(
    url,
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/octet-stream,*/*',
  );
  return readBodyCapped(response);
}
