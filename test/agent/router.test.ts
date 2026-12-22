import { selectChatModel, shouldEscalateMessage } from '../../src/agent/loop/router';

describe('model router', () => {
  const base = { enabled: true, previousEscalated: false };

  it('stays on the configured model when the router is off', () => {
    expect(
      selectChatModel({ enabled: false, message: 'Why AAPL and MSFT?', previousEscalated: true }),
    ).toBe('us.anthropic.claude-sonnet-5-6');
  });

  it('uses Haiku for a plain question', () => {
    expect(selectChatModel({ ...base, message: "What's my net worth?" })).toContain('haiku');
  });

  it('uses Sonnet for why/compare/explain/impact/trend', () => {
    for (const message of ['Why did this fall?', 'Compare them', 'Explain the drop', 'What is the impact?', 'Show the trend']) {
      expect(shouldEscalateMessage(message)).toBe(true);
    }
  });

  it('uses Sonnet when two symbols are named', () => {
    expect(shouldEscalateMessage('AAPL and MSFT')).toBe(true);
    expect(shouldEscalateMessage('How is AAPL?')).toBe(false);
  });

  it('uses Sonnet for a date range plus a currency', () => {
    expect(shouldEscalateMessage('net worth last month in INR')).toBe(true);
    expect(shouldEscalateMessage('net worth last month')).toBe(false);
    expect(shouldEscalateMessage('price in CAD')).toBe(false);
  });

  it('keeps Sonnet when the previous turn escalated', () => {
    expect(
      selectChatModel({ enabled: true, message: 'and now?', previousEscalated: true }),
    ).toContain('sonnet');
  });
});
