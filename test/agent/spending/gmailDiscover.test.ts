import type { GmailApi } from '../../../src/agent/spending/gmail/api';
import { BankCatalog, parseBankSenders } from '../../../src/agent/spending/gmail/banks';
import { cleanSearchText, discoverSenders, discoveryQuery } from '../../../src/agent/spending/gmail/discover';
import type { Institution } from '../../../src/agent/institutions/catalog';

function inst(over: Partial<Institution>): Institution {
  return {
    id: 'x',
    name: 'X',
    group: 'ca-banks',
    method: 'plaid-spending',
    country: 'CA',
    currency: 'CAD',
    aliases: [],
    hint: null,
    fallback: null,
    statementProfile: null,
    statementSteps: [],
    statementNote: null,
    gmailSenders: [],
    gmailParser: null,
    gmailIgnoreSubjects: [],
    logoUrl: null,
    domain: null,
    ...over,
  };
}

describe('gmail bank list', () => {
  const catalog = BankCatalog.fromInstitutions([
    inst({ id: 'rbc', name: 'RBC', gmailSenders: ['alerts@rbc.example'] }),
    inst({ id: 'td', name: 'TD', domain: 'td.com' }),
    inst({ id: 'ws', name: 'Wealthsimple', group: 'brokers', method: 'plaid-investments' }),
  ]);

  it('offers every bank and card, not only ones with known senders; brokers stay out', () => {
    expect(catalog.list.map((b) => b.id)).toEqual(['rbc', 'td']);
  });

  it("searches and attributes a bank's user-confirmed senders", () => {
    const sel = { banks: ['rbc', 'td'], extraSenders: [], bankSenders: { td: ['alerts@td.example'], rbc: [] } };
    expect(catalog.selectedSenders(sel).sort()).toEqual(['alerts@rbc.example', 'alerts@td.example']);
    expect(catalog.bankForSender('alerts@td.example', sel)?.id).toBe('td');
    // Not searched once the bank is unpicked.
    expect(catalog.selectedSenders({ ...sel, banks: ['rbc'] })).toEqual(['alerts@rbc.example']);
    expect(catalog.buildSearchQuery({ banks: ['td'], extraSenders: [] }, 0)).toBeNull();
  });

  it('reads stored bank senders defensively', () => {
    expect(parseBankSenders({ td: ['A@B.example', 'bad', 'a@b.example'], x: 'nope' })).toEqual({ td: ['a@b.example'] });
    expect(parseBankSenders(null)).toEqual({});
    expect(parseBankSenders([])).toEqual({});
  });
});

describe('finding a sender in the mailbox', () => {
  it('builds a query from domain, name and aliases, or the user words only', () => {
    expect(discoveryQuery({ domain: 'td.com', name: 'TD Canada Trust', aliases: ['td', 'tdct'] }, null)).toBe(
      'from:(td.com OR "td canada trust" OR tdct) newer_than:1y',
    );
    expect(discoveryQuery({ domain: null, name: 'State Bank of India (SBI)', aliases: [] }, null)).toBe(
      'from:("state bank of india") newer_than:1y',
    );
    expect(discoveryQuery({ domain: 'td.com', name: 'TD', aliases: [] }, 'td bank')).toBe('from:("td bank") newer_than:1y');
  });

  it('strips Gmail operators from user words', () => {
    expect(cleanSearchText('x OR (in:anywhere) {a}')).toBe('x OR in anywhere a');
    expect(cleanSearchText('rbc" from:me')).toBe('rbc from me');
    expect(cleanSearchText('a')).toBeNull();
    expect(cleanSearchText(42)).toBeNull();
  });

  it('groups by sender from headers only, alert-like senders first', async () => {
    const msgs: Record<string, { from: string; subject: string; t: number }> = {
      m1: { from: 'Promo <offers@bank.example>', subject: 'Big savings', t: 3 },
      m2: { from: 'offers@bank.example', subject: 'More savings', t: 2 },
      m3: { from: 'offers@bank.example', subject: 'Even more', t: 1 },
      m4: { from: 'Bank Alerts <alerts@bank.example>', subject: 'Transaction alert', t: 5 },
      m5: { from: 'not an address', subject: 'x', t: 1 },
    };
    const metaCalls: string[] = [];
    const api = {
      listMessages: async () => ({ ids: Object.keys(msgs), nextPageToken: null }),
      getMetadata: async (id: string) => {
        metaCalls.push(id);
        const m = msgs[id]!;
        return { id, internalDate: String(m.t * 1000), payload: { headers: [{ name: 'From', value: m.from }, { name: 'Subject', value: m.subject }] } };
      },
      getMessage: async () => {
        throw new Error('bodies must not be fetched');
      },
    } as unknown as GmailApi;
    const out = await discoverSenders(api, 'from:(bank.example)');
    expect(out.map((s) => [s.address, s.count, s.looksLikeAlerts])).toEqual([
      ['alerts@bank.example', 1, true],
      ['offers@bank.example', 3, false],
    ]);
    expect(out[1]!.latestSubject).toBe('Big savings');
    expect(metaCalls).toHaveLength(5);
  });
});
