/**
 * Page-3 tool trace labels (fixed strings for the UI progress line).
 * Source of truth: Notion page 3 — API Contract.
 *
 * Includes Phase 1 tools and Phase 1.5 `search_*` labels so the pin test
 * covers every page-3 progress string. Real tools register in #33–#35.
 */

export const TOOL_LABELS = {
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
  /** Phase 1.5 (page 3). */
  search_transactions: 'Searching transactions',
  /** Phase 1.5 (page 3). */
  search_knowledge: 'Searching the help library',
  get_supported_institutions: 'Checking supported banks and brokers',
  get_connection_status: 'Checking your connections',
} as const;

export type ToolName = keyof typeof TOOL_LABELS;

/** Shared label for every `propose_*` tool (page 3). */
export const PROPOSE_TOOL_LABEL = 'Preparing a change for you to confirm' as const;

export function labelFor(toolName: ToolName): string {
  return TOOL_LABELS[toolName];
}
