import {
  PROPOSE_TOOL_LABEL,
  TOOL_LABELS,
  labelFor,
} from '../../src/agent/tools/labels';

describe('tool labels (page 3 verbatim)', () => {
  it('pins every page-3 progress label exactly', () => {
    expect(TOOL_LABELS).toEqual({
      get_portfolio_summary: 'Summarizing your portfolio',
      get_holdings: 'Reading your holdings',
      get_price_history: 'Fetching price history',
      get_net_worth_history: 'Loading net worth history',
      get_fx_rates: 'Checking exchange rates',
      get_transactions: 'Reading transactions',
      get_spending: 'Reading your spending',
      get_spending_trend: 'Reading spending by month',
      get_watchlist: 'Reading your watchlist',
      propose_add_to_watchlist: 'Preparing a change for you to confirm',
      propose_remove_from_watchlist: 'Preparing a change for you to confirm',
      propose_save_memory: 'Preparing a change for you to confirm',
      propose_forget_memory: 'Preparing a change for you to confirm',
      render_chart: 'Drawing a chart',
      search_transactions: 'Searching transactions',
      search_knowledge: 'Searching the help library',
      get_supported_institutions: 'Checking supported banks and brokers',
      get_connection_status: 'Checking your connections',
    });
  });

  it('maps every propose_* tool to the shared confirm label', () => {
    const proposeNames = Object.keys(TOOL_LABELS).filter((n) =>
      n.startsWith('propose_'),
    );
    expect(proposeNames.length).toBeGreaterThanOrEqual(4);
    for (const name of proposeNames) {
      expect(TOOL_LABELS[name as keyof typeof TOOL_LABELS]).toBe(
        PROPOSE_TOOL_LABEL,
      );
      expect(PROPOSE_TOOL_LABEL).toBe('Preparing a change for you to confirm');
    }
  });

  it('labelFor returns the pinned string', () => {
    expect(labelFor('get_holdings')).toBe('Reading your holdings');
    expect(labelFor('render_chart')).toBe('Drawing a chart');
  });
});
