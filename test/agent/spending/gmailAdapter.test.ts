import {
  buildCardAlertQuery,
  extractBody,
  fetchCardAlertEmails,
  isSpendingEmailSyncEnabled,
  type GmailLike,
} from '../../../src/agent/spending/gmailAdapter';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

describe('gmail adapter', () => {
  it('is off unless the flag is exactly "true"', () => {
    expect(isSpendingEmailSyncEnabled({})).toBe(false);
    expect(isSpendingEmailSyncEnabled({ SPENDING_EMAIL_SYNC_ENABLED: 'false' })).toBe(false);
    expect(isSpendingEmailSyncEnabled({ SPENDING_EMAIL_SYNC_ENABLED: 'TRUE' })).toBe(false);
    expect(isSpendingEmailSyncEnabled({ SPENDING_EMAIL_SYNC_ENABLED: 'true' })).toBe(true);
  });

  it('builds the sender + age query and clamps days', () => {
    expect(buildCardAlertQuery(7)).toBe('from:(rbc.com OR mbna.ca) newer_than:7d');
    expect(buildCardAlertQuery(0)).toBe('from:(rbc.com OR mbna.ca) newer_than:1d');
    expect(buildCardAlertQuery(9999)).toBe('from:(rbc.com OR mbna.ca) newer_than:90d');
  });

  it('extracts text/plain from nested parts, else text/html', () => {
    const nested = {
      mimeType: 'multipart/mixed',
      parts: [
        {
          mimeType: 'multipart/alternative',
          parts: [
            { mimeType: 'text/html', body: { data: b64('<p>html</p>') } },
            { mimeType: 'text/plain', body: { data: b64('plain text') } },
          ],
        },
      ],
    };
    expect(extractBody(nested)).toBe('plain text');
    expect(extractBody({ mimeType: 'text/html', body: { data: b64('<b>only html</b>') } })).toBe('<b>only html</b>');
    expect(extractBody(null)).toBe('');
  });

  it('lists with includeSpamTrash and pages, then fetches each message', async () => {
    const listCalls: unknown[] = [];
    const gmail: GmailLike = {
      users: {
        messages: {
          list: async (params) => {
            listCalls.push(params);
            return params.pageToken
              ? { data: { messages: [{ id: 'm2' }] } }
              : { data: { messages: [{ id: 'm1' }], nextPageToken: 'p2' } };
          },
          get: async ({ id }) => ({
            data: {
              id,
              payload: {
                mimeType: 'text/plain',
                headers: [
                  { name: 'From', value: 'x@rbc.com' },
                  { name: 'Subject', value: 'You made a purchase.' },
                ],
                body: { data: b64(`body ${id}`) },
              },
            },
          }),
        },
      },
    };
    const out = await fetchCardAlertEmails(gmail, 3);
    expect(listCalls).toEqual([
      { userId: 'me', q: 'from:(rbc.com OR mbna.ca) newer_than:3d', includeSpamTrash: true, maxResults: 100 },
      { userId: 'me', q: 'from:(rbc.com OR mbna.ca) newer_than:3d', includeSpamTrash: true, maxResults: 100, pageToken: 'p2' },
    ]);
    expect(out).toEqual([
      { id: 'm1', from: 'x@rbc.com', subject: 'You made a purchase.', date: '', body: 'body m1' },
      { id: 'm2', from: 'x@rbc.com', subject: 'You made a purchase.', date: '', body: 'body m2' },
    ]);
  });
});
