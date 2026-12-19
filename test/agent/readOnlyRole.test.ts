/**
 * Read-only DB role for agent tools: read queries go to `db`, the
 * pending_actions insert goes to `writeDb`, and the read pool falls back to
 * the normal pool until AGENT_DB_RO_USER is set. No database needed.
 */
import { closeAgentPool, hasAgentReadOnlyUser } from '../../src/agent/db.js';
import { proposeSaveMemoryHandler } from '../../src/agent/tools/propose_memory.js';
import type { ToolContext, ToolDb } from '../../src/agent/tools/registry.js';

function fakeDb(rows: unknown[]): ToolDb & { query: jest.Mock } {
  return { query: jest.fn(async () => ({ rows })) };
}

describe('agent read-only role', () => {
  afterEach(async () => {
    await closeAgentPool();
  });

  it('propose_save_memory reads with db and inserts with writeDb', async () => {
    const readDb = fakeDb([{ n: 0 }]);
    const writeDb = fakeDb([{ id: 'pending-1' }]);
    const ctx: ToolContext = {
      userId: 'user_a',
      conversationId: '00000000-0000-0000-0000-000000000001',
      displayCurrency: 'CAD',
      db: readDb,
      writeDb,
    };
    const result = await proposeSaveMemoryHandler({ text: 'Show amounts in CAD' }, ctx);
    expect(result).toEqual({ pendingActionId: 'pending-1', summary: 'Remember: Show amounts in CAD' });
    expect(readDb.query).toHaveBeenCalledTimes(1);
    expect(String(readDb.query.mock.calls[0][0])).toContain('SELECT count(*)');
    expect(writeDb.query).toHaveBeenCalledTimes(1);
    expect(String(writeDb.query.mock.calls[0][0])).toContain('INSERT INTO pending_actions');
  });

  it('falls back to db when writeDb is not set', async () => {
    const db: ToolDb & { query: jest.Mock } = {
      query: jest.fn(async (text: string) =>
        text.includes('INSERT') ? { rows: [{ id: 'pending-2' }] } : { rows: [{ n: 0 }] },
      ),
    };
    const result = await proposeSaveMemoryHandler(
      { text: 'Prefer short answers' },
      { userId: 'user_a', conversationId: '00000000-0000-0000-0000-000000000001', displayCurrency: 'CAD', db },
    );
    expect(result).toMatchObject({ pendingActionId: 'pending-2' });
    expect(db.query).toHaveBeenCalledTimes(2);
  });

  it('hasAgentReadOnlyUser is off unless AGENT_DB_RO_USER is set', () => {
    expect(hasAgentReadOnlyUser({})).toBe(false);
    expect(hasAgentReadOnlyUser({ AGENT_DB_RO_USER: '  ' })).toBe(false);
    expect(hasAgentReadOnlyUser({ AGENT_DB_RO_USER: 'capitalpulse_agent_ro' })).toBe(true);
  });
});
