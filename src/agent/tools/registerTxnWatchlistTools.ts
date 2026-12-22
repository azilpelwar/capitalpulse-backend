/**
 * Register #34 tools on the zod registry (page-3 labels).
 * Idempotent after `clearTools()` in tests.
 */
import { getSpendingTool } from './get_spending.js';
import { getSpendingTrendTool } from './get_spending_trend.js';
import { getTransactionsTool } from './get_transactions.js';
import { getWatchlistTool } from './get_watchlist.js';
import {
  proposeAddToWatchlistTool,
  proposeRemoveFromWatchlistTool,
} from './propose_watchlist.js';
import { listTools, registerTool } from './registry.js';

export const TXN_WATCHLIST_TOOL_NAMES = [
  getTransactionsTool.name,
  getSpendingTool.name,
  getSpendingTrendTool.name,
  getWatchlistTool.name,
  proposeAddToWatchlistTool.name,
  proposeRemoveFromWatchlistTool.name,
] as const;

/** Idempotent registration of transaction + watchlist tools. */
export function registerTxnWatchlistTools(): void {
  const existing = new Set(listTools().map((t) => t.name));
  if (!existing.has(getTransactionsTool.name)) {
    registerTool(getTransactionsTool);
  }
  if (!existing.has(getSpendingTool.name)) {
    registerTool(getSpendingTool);
  }
  if (!existing.has(getSpendingTrendTool.name)) {
    registerTool(getSpendingTrendTool);
  }
  if (!existing.has(getWatchlistTool.name)) {
    registerTool(getWatchlistTool);
  }
  if (!existing.has(proposeAddToWatchlistTool.name)) {
    registerTool(proposeAddToWatchlistTool);
  }
  if (!existing.has(proposeRemoveFromWatchlistTool.name)) {
    registerTool(proposeRemoveFromWatchlistTool);
  }
}
