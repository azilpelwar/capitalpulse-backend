import type { GmailMessage } from '../../../src/agent/spending/gmail/mime';
import { aligned, heldReason, messageTrust, senderVerified } from '../../../src/agent/spending/gmail/trust';

function msg(auth: string[], labels: string[] = ['INBOX']): GmailMessage {
  return {
    id: 'm1',
    labelIds: labels,
    payload: { headers: [...auth.map((value) => ({ name: 'Authentication-Results', value })), { name: 'From', value: 'Bank <alerts@alerts.bank.example>' }] },
  };
}

describe('bank alert sender check', () => {
  it('passes on DMARC, or DKIM / SPF aligned with the From domain', () => {
    expect(senderVerified(msg(['mx.google.com; dmarc=pass (p=REJECT sp=REJECT) header.from=alerts.bank.example']), 'alerts.bank.example')).toBe(true);
    expect(senderVerified(msg(['mx.google.com; dkim=pass header.i=@bank.example header.s=k1; spf=fail']), 'alerts.bank.example')).toBe(true);
    expect(senderVerified(msg(['mx.google.com; spf=pass (google.com: domain of b@mail.bank.example) smtp.mailfrom=b@mail.bank.example']), 'bank.example')).toBe(true);
  });

  it('fails a spoof: wrong domain, failures, or no Gmail verdict', () => {
    // Signed, but by someone else's domain.
    expect(senderVerified(msg(['mx.google.com; dkim=pass header.i=@evil.example; spf=pass smtp.mailfrom=x@evil.example']), 'bank.example')).toBe(false);
    expect(senderVerified(msg(['mx.google.com; dkim=fail header.i=@bank.example; spf=softfail; dmarc=fail header.from=bank.example']), 'bank.example')).toBe(false);
    expect(senderVerified(msg([]), 'bank.example')).toBe(false);
    // Not written by Gmail.
    expect(senderVerified(msg(['evil.example; dmarc=pass header.from=bank.example']), 'bank.example')).toBe(false);
    // Only Gmail's own (top-most) result counts; a forged "pass" below it is ignored.
    expect(
      senderVerified(msg(['mx.google.com; dmarc=fail header.from=bank.example', 'mx.google.com; dmarc=pass header.from=bank.example']), 'bank.example'),
    ).toBe(false);
    // Look-alike domain is not aligned.
    expect(aligned('notbank.example', 'bank.example')).toBe(false);
    expect(aligned('alerts.bank.example', 'bank.example')).toBe(true);
  });

  it('Spam wins over a valid signature; held reasons round-trip', () => {
    const pass = ['mx.google.com; dmarc=pass header.from=alerts.bank.example'];
    expect(messageTrust(msg(pass), 'alerts@alerts.bank.example')).toBe('ok');
    expect(messageTrust(msg(pass, ['SPAM']), 'alerts@alerts.bank.example')).toBe('spam');
    expect(messageTrust(msg([]), 'alerts@alerts.bank.example')).toBe('unverified');
    expect(heldReason('held_spam')).toBe('spam');
    expect(heldReason('held_unverified')).toBe('unverified');
    expect(heldReason('rbc_v1')).toBeNull();
  });
});
