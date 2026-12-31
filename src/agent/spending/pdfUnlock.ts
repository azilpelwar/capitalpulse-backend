/**
 * Opens a password-protected statement PDF. The work is done by the Python
 * casParser Lambda (pypdfium2), invoked synchronously, so the password and
 * the PDF stay inside AWS. The password is used for this one call and is
 * never stored or logged.
 *
 * Many banks lock a statement against editing or copying only: it opens with
 * no password, but is still an encrypted file. An empty password asks for
 * that, so the user is only asked for a password when one is really needed.
 */
export type UnlockResult = { ok: true; pdf: Buffer } | { ok: false; error: 'wrong_password' | 'failed' | 'unavailable' };
export type PdfUnlocker = (pdf: Buffer, password: string) => Promise<UnlockResult>;

export function lambdaPdfUnlocker(functionName = process.env.CAS_PARSER_FUNCTION ?? ''): PdfUnlocker {
  return async (pdf, password) => {
    if (!functionName) return { ok: false, error: 'unavailable' };
    const { LambdaClient, InvokeCommand } = await import('@aws-sdk/client-lambda');
    const client = new LambdaClient({});
    const res = await client.send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify({ action: 'unlock', pdf: pdf.toString('base64'), password })),
      }),
    );
    if (res.FunctionError || !res.Payload) return { ok: false, error: 'failed' };
    try {
      const body = JSON.parse(Buffer.from(res.Payload).toString('utf8')) as { ok?: boolean; pdf?: string; error?: string };
      if (body.ok && typeof body.pdf === 'string') {
        const unlocked = Buffer.from(body.pdf, 'base64');
        if (unlocked.subarray(0, 5).toString('latin1') === '%PDF-') return { ok: true, pdf: unlocked };
      }
      return { ok: false, error: body.error === 'wrong_password' ? 'wrong_password' : 'failed' };
    } catch {
      return { ok: false, error: 'failed' };
    }
  };
}
