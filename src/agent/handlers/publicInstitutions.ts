/**
 * GET /public/institutions -> { institutions: [{ name, logoUrl }] }
 *
 * The logos behind the marketing page's "Connects to" row. No authorizer (the
 * signed-out landing page calls it), so it gives out nothing but the display
 * name and public https logo URL of enabled institutions that have a logo:
 * no ids, no counts, no user data, no input read from the request.
 *
 * The list comes from the same per-container cache as the signed-in catalog
 * (institutions/catalog.ts), so a burst of anonymous requests costs at most
 * one small query per five minutes, and browsers and proxies may keep the
 * response for a day.
 */
import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { getAgentPool } from '../db.js';
import { loadInstitutions, type Institution } from '../institutions/catalog.js';
import type { SpendingDb } from '../spending/db.js';
import { corsHeaders, errorBody, INTERNAL_MESSAGE, json } from '../spending/http.js';

export const PUBLIC_INSTITUTIONS_MAX = 24;
const CACHE_CONTROL = 'public, max-age=86400, stale-while-revalidate=604800';

const CORS = corsHeaders('GET,OPTIONS');

/**
 * Name and logo only, in the catalog's display order (sort_order, then name),
 * one entry per name, at most PUBLIC_INSTITUTIONS_MAX.
 */
export function publicLogoList(rows: readonly Institution[]): Array<{ name: string; logoUrl: string }> {
  const seen = new Set<string>();
  const out: Array<{ name: string; logoUrl: string }> = [];
  for (const row of rows) {
    const name = row.name.trim();
    const key = name.toLowerCase();
    if (!name || !row.logoUrl || seen.has(key)) continue;
    seen.add(key);
    out.push({ name, logoUrl: row.logoUrl });
    if (out.length >= PUBLIC_INSTITUTIONS_MAX) break;
  }
  return out;
}

export async function handlePublicInstitutions(
  event: APIGatewayProxyEvent,
  deps: { db?: SpendingDb } = {},
): Promise<APIGatewayProxyResult> {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: CORS, body: '' };
  if (event.httpMethod !== 'GET') {
    return json(CORS, 405, errorBody(event, 'METHOD_NOT_ALLOWED', 'Method not allowed'));
  }
  try {
    const rows = await loadInstitutions(deps.db ?? getAgentPool());
    return json(CORS, 200, { institutions: publicLogoList(rows) }, { 'Cache-Control': CACHE_CONTROL });
  } catch (error) {
    console.error('public institutions handler failed', {
      requestId: event.requestContext?.requestId,
      name: (error as Error)?.name,
    });
    return json(CORS, 500, errorBody(event, 'INTERNAL', INTERNAL_MESSAGE));
  }
}

export const handler = (event: APIGatewayProxyEvent) => handlePublicInstitutions(event);
