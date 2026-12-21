/**
 * Calls the casParser Lambda (Python, casparser). Synchronous invoke; the PDF
 * and passwords go in the payload, which stays inside AWS.
 */
import type { ParserResult } from './types.js';

export type CasParser = (input: { pdf: Buffer; passwords: string[]; pan: string }) => Promise<ParserResult>;

export function lambdaCasParser(functionName = process.env.CAS_PARSER_FUNCTION ?? ''): CasParser {
  return async ({ pdf, passwords, pan }) => {
    if (!functionName) return { ok: false, error: 'unavailable' };
    const { LambdaClient, InvokeCommand } = await import('@aws-sdk/client-lambda');
    const client = new LambdaClient({});
    const res = await client.send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify({ pdf: pdf.toString('base64'), passwords, pan })),
      }),
    );
    if (res.FunctionError || !res.Payload) return { ok: false, error: 'parse_failed' };
    try {
      const body = JSON.parse(Buffer.from(res.Payload).toString('utf8')) as ParserResult;
      return body && typeof body === 'object' && 'ok' in body ? body : { ok: false, error: 'parse_failed' };
    } catch {
      return { ok: false, error: 'parse_failed' };
    }
  };
}
