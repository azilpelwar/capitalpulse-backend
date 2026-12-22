/**
 * Gmail bank-alert parsing: MIME/HTML extraction, the bank catalog, and the
 * rule-based RBC / MBNA / SBI parsers. Fixtures copy the real alert layouts with
 * made-up values (card 1234, account 5678, example merchants).
 */
import { BankCatalog, senderAddress } from '../../../src/agent/spending/gmail/banks';
import { mapInstitutionRow, publicCatalog } from '../../../src/agent/institutions/catalog';
import { decodeEntities, extractEmail, htmlToText, type GmailMessage } from '../../../src/agent/spending/gmail/mime';
import {
  parseAlert,
  parseAmount,
  parseDayFirstDate,
  parseLongDate,
} from '../../../src/agent/spending/gmail/parsers';

function rbcHtml(sentence: string, rows: Array<[string, string]>): string {
  const table = rows
    .map(
      ([label, value]) => `<tr><td valign="top" width="45%"><p style="x"><strong>${label}</strong></p></td>
        <td width="30"></td><td valign="top"><p style="x">\r\n         ${value}\r\n            </p></td></tr>
        <tr aria-hidden="true"><td colspan="3"></td></tr>`,
    )
    .join('\n');
  return `<!DOCTYPE html><html><head><title></title><style> p { margin: 0 } </style></head>
<body><div style="display:none">&#847; &zwnj; &nbsp; &#8199; &shy;</div>
<table><tr><td><p>Hello,</p><p>${sentence}</p>
<p>If you don&rsquo;t recognize this transaction, please call us at 1&#8209;800&#8209;555&#8209;0100.</p></td></tr></table>
<table>${table}</table><p>Thank you!</p><!-- footer --></body></html>`;
}

function gmailMessage(id: string, from: string, subject: string, html: string, internalDate = '1797478595000'): GmailMessage {
  return {
    id,
    internalDate,
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'From', value: from },
        { name: 'Subject', value: subject },
      ],
      parts: [
        { mimeType: 'text/html', body: { data: Buffer.from(html).toString('base64url') } },
      ],
    },
  };
}

const RBC_FROM = 'RBC Royal Bank Alerts <rbcroyalbankalerts@alerts.rbc.com>';

const RBC_PURCHASE = rbcHtml(
  'As requested, we&rsquo;re letting you know that a purchase of $14.62 was made on your RBC Royal Bank credit card account ************1234 on December 16, 2026 towards EXAMPLE COFFEE CO.',
  [
    ['Account:', '************1234'],
    ['Purchase Amount:', '$14.62'],
    ['Transaction Date:', 'December 16, 2026'],
    ['Transaction Description:', 'EXAMPLE COFFEE CO.'],
  ],
);

const RBC_CREDIT = rbcHtml(
  'As requested, we&rsquo;re letting you know that your RBC Royal Bank credit card account ************1234  was credited for $250.00 on December 13, 2026 from EXAMPLE FUEL 00123.',
  [
    ['Account:', '************1234'],
    ['Transaction Date:', 'December 13, 2026'],
    ['Transaction Description:', 'EXAMPLE FUEL 00123'],
  ],
);

const RBC_WITHDRAWAL = rbcHtml(
  'A withdrawal of $1,201.44 was debited from your bank account ********5678. The full details of this transaction are below:',
  [
    ['Account:', '********5678'],
    ['Withdrawal Amount:', '$1,201.44'],
    ['Transaction Date:', 'December 12, 2026'],
  ],
);

function inst(over: Record<string, unknown>) {
  return mapInstitutionRow({
    name: String(over.id),
    group_key: 'ca-banks',
    connect_method: 'plaid-spending',
    country: 'CA',
    currency: 'CAD',
    aliases: [],
    statement_steps: [],
    gmail_senders: [],
    gmail_parser: null,
    ...over,
  });
}

const ROWS = [
  inst({ id: 'rbc', gmail_senders: ['rbcroyalbankalerts@alerts.rbc.com'], gmail_parser: 'rbc_v1' }),
  inst({ id: 'mbna', gmail_senders: ['NoReply@MBNA.ca '], gmail_parser: 'mbna_v1', statement_profile: 'mbna' }),
  inst({ id: 'td' }),
  inst({
    id: 'sbi',
    group_key: 'in-banks',
    connect_method: 'alerts',
    country: 'IN',
    currency: 'INR',
    gmail_senders: ['cbsalerts.sbi@alerts.sbi.bank.in', 'neftinfo.itps@alerts.sbi.bank.in'],
    gmail_parser: 'sbi_v1',
  }),
  inst({ id: 'hdfc', group_key: 'in-banks', connect_method: 'alerts', gmail_senders: ['alerts@hdfcbank.bank.in'] }),
];
const CATALOG = BankCatalog.fromInstitutions(ROWS);

describe('mime', () => {
  test('decodes entities including numeric, named and padding characters', () => {
    expect(decodeEntities('we&rsquo;re &amp; 1&#8209;800 &#x41;')).toBe("we're & 1-800 A");
  });

  test('htmlToText drops style/head/comments and keeps one block per line', () => {
    const text = htmlToText(RBC_PURCHASE);
    expect(text).not.toMatch(/margin/);
    expect(text).toContain('Transaction Description:\nEXAMPLE COFFEE CO.');
    expect(text.split('\n')[0]).toBe('Hello,');
  });

  test('extractEmail reads headers, date and HTML body', () => {
    const email = extractEmail(gmailMessage('m1', RBC_FROM, 'You made a purchase.', RBC_PURCHASE));
    expect(email.subject).toBe('You made a purchase.');
    expect(email.receivedAt).toBe(1797478595000);
    expect(email.text).toContain('purchase of $14.62');
  });
});

describe('banks', () => {
  test('senderAddress handles display names and case', () => {
    expect(senderAddress(RBC_FROM)).toBe('rbcroyalbankalerts@alerts.rbc.com');
    expect(senderAddress('ALERTS@Example.COM')).toBe('alerts@example.com');
    expect(senderAddress('not an address')).toBeNull();
  });

  test('search query lists only the selected senders', () => {
    const q = CATALOG.buildSearchQuery({ banks: ['rbc', 'sbi'], extraSenders: ['Alerts@MyBank.example'] }, 1_700_000_000);
    expect(q).toBe(
      'from:(rbcroyalbankalerts@alerts.rbc.com OR cbsalerts.sbi@alerts.sbi.bank.in OR neftinfo.itps@alerts.sbi.bank.in OR alerts@mybank.example) after:1700000000',
    );
    expect(CATALOG.buildSearchQuery({ banks: [], extraSenders: [] }, 0)).toBeNull();
    expect(CATALOG.selectedSenders({ banks: ['rbc'], extraSenders: ['bad'] })).toEqual(['rbcroyalbankalerts@alerts.rbc.com']);
    expect(CATALOG.bankForSender('neftinfo.itps@alerts.sbi.bank.in', { banks: ['sbi'], extraSenders: [] })?.id).toBe('sbi');
    expect(CATALOG.bankForSender('alerts@mybank.example', { banks: ['sbi'], extraSenders: ['alerts@mybank.example'] })).toBeNull();
  });

  test('catalog comes from institution rows; unknown or removed banks are skipped', () => {
    // Every bank and card is offered; TD has no known sender (found in the mailbox instead).
    expect(CATALOG.list.map((b) => b.id)).toEqual(['rbc', 'mbna', 'td', 'sbi', 'hdfc']);
    expect(CATALOG.get('td')?.senders).toEqual([]);
    expect(CATALOG.get('mbna')).toMatchObject({ parserKey: 'mbna_v1', parser: true, senders: ['noreply@mbna.ca'] });
    expect(CATALOG.get('hdfc')).toMatchObject({ parserKey: null, parser: false });
    expect(CATALOG.selectedSenders({ banks: ['gone'], extraSenders: [] })).toEqual([]);
  });

  test('a parser key the code does not know counts as no parser', () => {
    const c = BankCatalog.fromInstitutions([inst({ id: 'newbank', gmail_senders: ['a@new.example'], gmail_parser: 'newbank_v1' })]);
    expect(c.get('newbank')?.parser).toBe(false);
  });

  test('public catalog hides Gmail sender addresses', () => {
    const out = publicCatalog(ROWS);
    const mbna = out.find((i) => i.id === 'mbna')!;
    expect(mbna).toMatchObject({ gmail: true, gmailParser: true, statementProfile: 'mbna', group: 'ca-banks' });
    expect(JSON.stringify(out)).not.toContain('@');
    expect(out.find((i) => i.id === 'td')).toMatchObject({ gmail: true, gmailKnownSenders: false, gmailParser: false });
  });

  test('logo url: https only, else null', () => {
    expect(inst({ id: 'a', logo_url: 'https://logos.example.com/logos/inst-a-1.png' }).logoUrl).toBe(
      'https://logos.example.com/logos/inst-a-1.png',
    );
    expect(inst({ id: 'b', logo_url: 'http://x/y.png' }).logoUrl).toBeNull();
    expect(inst({ id: 'c' }).logoUrl).toBeNull();
    expect(publicCatalog([inst({ id: 'd', logo_url: 'https://l/x.png' })])[0]).toMatchObject({ logoUrl: 'https://l/x.png' });
  });
});

describe('value parsing', () => {
  test('dates and amounts', () => {
    expect(parseLongDate('December 16, 2026')).toBe('2026-12-16');
    expect(parseLongDate('Feb 30, 2026')).toBeNull();
    expect(parseDayFirstDate('19/12/26')).toBe('2026-12-19');
    expect(parseDayFirstDate('15/10/2026')).toBe('2026-10-15');
    expect(parseAmount('1,01579.40')).toBe(101579.4);
    expect(parseAmount('26,966.75')).toBe(26966.75);
    expect(parseAmount('0.00')).toBeNull();
    expect(parseAmount('abc')).toBeNull();
  });
});

function rbc(subject: string, html: string) {
  const email = extractEmail(gmailMessage('m', RBC_FROM, subject, html));
  return parseAlert('rbc_v1', { subject, text: email.text, receivedAt: email.receivedAt });
}

describe('RBC parser', () => {
  test('card purchase', () => {
    const r = rbc('You made a purchase.', RBC_PURCHASE);
    expect(r).toEqual({
      status: 'parsed',
      parser: 'rbc_v1',
      alert: {
        accountType: 'credit_card',
        last4: '1234',
        amount: 14.62,
        currency: 'CAD',
        direction: 'debit',
        kind: 'purchase',
        date: '2026-12-16',
        merchant: 'EXAMPLE COFFEE CO',
        description: 'EXAMPLE COFFEE CO',
      },
    });
  });

  test('card credit is a refund; a payment credit is a payment', () => {
    const refund = rbc('You received a credit.', RBC_CREDIT);
    expect(refund.status === 'parsed' && refund.alert).toMatchObject({
      direction: 'credit',
      kind: 'refund',
      amount: 250,
      date: '2026-12-13',
      merchant: 'EXAMPLE FUEL 00123',
    });
    const payment = rbc(
      'You received a credit.',
      RBC_CREDIT.replace(/EXAMPLE FUEL 00123/g, 'PAYMENT - THANK YOU'),
    );
    expect(payment.status === 'parsed' && payment.alert.kind).toBe('payment');
  });

  test('chequing withdrawal has no merchant and is not counted as spend', () => {
    const r = rbc('Withdrawal Warning', RBC_WITHDRAWAL);
    expect(r.status === 'parsed' && r.alert).toMatchObject({
      accountType: 'checking',
      last4: '5678',
      amount: 1201.44,
      kind: 'other',
      merchant: null,
      date: '2026-12-12',
    });
  });

  test('low balance is ignored; unknown layouts are unmatched', () => {
    expect(rbc('Low Balance Warning', rbcHtml('the balance of your account is below your set limit of $100.00 .', [])).status).toBe('ignored');
    expect(rbc('Something new', rbcHtml('A brand new alert format.', [])).status).toBe('unmatched');
  });
});

function sbi(subject: string, text: string) {
  return parseAlert('sbi_v1', { subject, text, receivedAt: Date.UTC(2026, 9, 15) });
}

describe('MBNA parser', () => {
  const sentence = (amount: string, merchant: string, time: string, date: string, last4 = '1234') =>
    ` MBNA - Transaction Alert\n\n| |\n| A purchase of $${amount} from ${merchant} was made at ${time} UTC on ${date} through your MBNA credit card ending in ${last4} (the "Account"). This message has been automatically generated to notify you of this transaction. |\n| If you did not authorize this transaction, please contact MBNA. |`;
  const parse = (text: string, subject = 'MBNA - Transaction Alert') =>
    parseAlert('mbna_v1', { subject, text, receivedAt: Date.UTC(2026, 11, 21, 0, 35) });

  test('purchase alert: amount, merchant, card, date as written (the "UTC" label is local time)', () => {
    const r = parse(sentence('30.26', 'Example Store.ca', '7:35 PM', '2026-12-20'));
    expect(r).toEqual({
      status: 'parsed',
      parser: 'mbna_v1',
      alert: {
        accountType: 'credit_card',
        last4: '1234',
        amount: 30.26,
        currency: 'CAD',
        direction: 'debit',
        kind: 'purchase',
        date: '2026-12-20',
        merchant: 'Example Store.ca',
        description: 'Example Store.ca',
      },
    });
  });

  test('marketplace merchant, thousands separator, late-night time', () => {
    const r = parse(sentence('1,045.19', 'EXMPL Mktp CA', '11:16 PM', '2026-03-09'));
    expect(r.status).toBe('parsed');
    if (r.status !== 'parsed') return;
    expect(r.alert).toMatchObject({ amount: 1045.19, merchant: 'EXMPL Mktp CA', date: '2026-03-09' });
  });

  test('statement, limit and profile emails are ignored; anything else goes to review', () => {
    expect(parse('Your most recent account statement is now available', 'Your eStatement is available now').status).toBe('ignored');
    expect(parse('Your request has been approved.', 'Request a credit limit increase confirmation').status).toBe('ignored');
    expect(parse('Your update is now in effect.', 'Update profile confirmation').status).toBe('ignored');
    expect(parse('A credit of $5.00 was applied to your account.').status).toBe('unmatched');
  });

  test('a bad date is not guessed', () => {
    expect(parse(sentence('10.00', 'Shop', '1:00 PM', '2026-13-40')).status).toBe('unmatched');
  });
});

describe('SBI parser', () => {
  test('account credit (has credit for ...)', () => {
    const r = sbi(
      'CBSSBI ALERT',
      'Greetings from SBI ! Your A/C XXXXX005678 has credit for C2610000000000000000000PA of Rs 78.75 on 19/12/26. Avl Bal Rs 26,966.75.-SBI प्रिय ग्राहक, खाते XXXXX005678 में',
    );
    expect(r.status === 'parsed' && r.alert).toMatchObject({
      accountType: 'savings',
      last4: '5678',
      amount: 78.75,
      currency: 'INR',
      direction: 'credit',
      kind: 'income',
      date: '2026-12-19',
    });
  });

  test('Credited INR ... -Deposit by transfer', () => {
    const r = sbi('CBSSBI ALERT', 'Your A/C XXXXX005678 Credited INR 5627.89 on 04/07/26 -Deposit by transfer from EXAMPLE SECURITIES LT. Avl Bal INR 81854.47-SBI');
    expect(r.status === 'parsed' && r.alert).toMatchObject({ direction: 'credit', amount: 5627.89, date: '2026-07-04', kind: 'income' });
  });

  test('debit to a merchant counts; a transfer does not', () => {
    const shop = sbi('CBSSBI ALERT', 'Your A/C XXXXX005678 Debited INR 450.00 on 10/12/26 -UPI/EXAMPLE STORE. Avl Bal INR 1000.00');
    expect(shop.status === 'parsed' && shop.alert).toMatchObject({ direction: 'debit', kind: 'purchase', merchant: 'UPI/EXAMPLE STORE' });
    const transfer = sbi('CBSSBI ALERT', 'Your A/C XXXXX005678 Debited INR 450.00 on 10/12/26 -Transfer to EXAMPLE PERSON. Avl Bal INR 1000.00');
    expect(transfer.status === 'parsed' && transfer.alert.kind).toBe('other');
  });

  test('NEFT debit is a transfer; the beneficiary confirmation is ignored', () => {
    const debit = sbi(
      'NEFT Transaction',
      'Dear Customer, The details of the NEFT transaction originated by you are given below. A/c Debited: XX5678 Date: 15/10/2026 UTR No.: SBIN000000000000 Beneficiary Name: EXAMPLE Amount Remitted: INR 25,000.00',
    );
    expect(debit.status === 'parsed' && debit.alert).toMatchObject({ direction: 'debit', kind: 'other', amount: 25000, date: '2026-10-15' });
    expect(
      sbi('NEFT Transaction', 'The NEFT transaction originated by you has been credited to Beneficiary at Beneficiary Bank').status,
    ).toBe('ignored');
  });

  test('TDS notices are ignored', () => {
    expect(sbi('CBSSBI ALERT', 'Dear Customer, TDS of INR 169.00 deducted for interest paid on A/C No XXXXX005678.').status).toBe('ignored');
  });
});

describe('banks without a parser', () => {
  test('statements are ignored, other mail goes to review', () => {
    expect(parseAlert(null, { subject: 'Your Smart Statement', text: '', receivedAt: null }).status).toBe('ignored');
    expect(parseAlert(null, { subject: 'Alert : Update on your card', text: 'Rs.500 spent', receivedAt: null }).status).toBe('unmatched');
    expect(parseAlert(null, { subject: 'Hello', text: 'x', receivedAt: null }).status).toBe('unmatched');
  });
});
