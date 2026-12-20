import { readBodyCapped } from '../sectors/http.js';
import type { LogoLookup } from './lookup.js';

export const LOGO_DEV_API = 'https://api.logo.dev/v2/brands/logo';
/** Square PNG; the UI draws it at 32-40px, so 128 covers 3x screens. */
export const LOGO_SIZE = 128;
export const MAX_LOGO_BYTES = 512 * 1024;
const TIMEOUT_MS = 15_000;
const ALLOWED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export type LogoResult =
  | { kind: 'found'; downloadUrl: string; etag: string }
  | { kind: 'not_found' }
  /** Brand is still being indexed (202). Not billed; try again next run. */
  | { kind: 'pending' }
  /** Stop the run: bad key, out of credits, or rate limited. */
  | { kind: 'stop'; status: number; code: string };

export type LogoDevClient = {
  lookup(lookup: LogoLookup): Promise<LogoResult>;
  download(url: string): Promise<{ body: Buffer; contentType: string }>;
};

type FetchFn = typeof fetch;

interface LogoResponseBody {
  data?: { url?: unknown; etag?: unknown; status?: unknown };
  error?: { code?: unknown };
}

export function createLogoDevClient(secretKey: string, fetchImpl: FetchFn = fetch): LogoDevClient {
  return {
    async lookup({ param, value }) {
      const url = `${LOGO_DEV_API}?${new URLSearchParams({ [param]: value }).toString()}`;
      const response = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${secretKey}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 202) {
        return { kind: 'pending' };
      }
      if (response.status === 404) {
        return { kind: 'not_found' };
      }
      const body = (await response.json().catch(() => ({}))) as LogoResponseBody;
      if (!response.ok) {
        const code = typeof body.error?.code === 'string' ? body.error.code : 'error';
        if ([401, 402, 403, 429].includes(response.status) || response.status >= 500) {
          return { kind: 'stop', status: response.status, code };
        }
        // 400 for one malformed identifier: treat as no logo for that identifier.
        return { kind: 'not_found' };
      }
      const downloadUrl = body.data?.url;
      const etag = body.data?.etag;
      if (typeof downloadUrl !== 'string' || !downloadUrl.startsWith('https://')) {
        return { kind: 'not_found' };
      }
      return { kind: 'found', downloadUrl, etag: typeof etag === 'string' ? etag : '' };
    },

    async download(signedUrl) {
      const url = new URL(signedUrl);
      url.searchParams.set('format', 'png');
      url.searchParams.set('size', String(LOGO_SIZE));
      // Signed URL: no key is sent with it.
      const response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!response.ok) {
        throw new Error(`logo download HTTP ${response.status}`);
      }
      const contentType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? '';
      // Raster only: an SVG served from our bucket could carry script.
      if (!ALLOWED_TYPES.has(contentType)) {
        throw new Error(`logo download has unexpected type (${contentType || 'none'})`);
      }
      const body = await readBodyCapped(response, MAX_LOGO_BYTES);
      return { body, contentType };
    },
  };
}
