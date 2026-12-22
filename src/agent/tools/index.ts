export {
  assertStrictToolInput,
  clearTools,
  listTools,
  registerTool,
  runTool,
  toBedrockToolSpecs,
  TOOL_FAILED_MESSAGE,
  TOOL_HANDLER_TIMEOUT_MS,
  type BedrockToolSpec,
  type RunToolOptions,
  type ToolContext,
  type ToolDb,
  type ToolDefinition,
  type ToolErrorCode,
  type ToolErrorResult,
} from './registry.js';
export {
  TOOL_RESULT_ROW_CAP,
  toolResult,
  type ToolResultOptions,
  type ToolResultPayload,
} from './result.js';
export {
  labelFor,
  PROPOSE_TOOL_LABEL,
  TOOL_LABELS,
  type ToolName,
} from './labels.js';
export {
  addUtcDays,
  convertAmountSql,
  DEFAULT_DISPLAY_CURRENCY,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  downsampleSeries,
  FOOTNOTE_COST_BASIS_UNAVAILABLE,
  FOOTNOTE_NET_WORTH_SHARE_COUNTS,
  FX_LOOKBACK_DAYS,
  fxRateSql,
  HISTORY_RANGE_VALUES,
  NET_WORTH_SHARE_COUNT_CUTOFF,
  normalizeSymbolInput,
  resolveDisplayCurrency,
  resolveSymbol,
  retryAsForSecurity,
  roundDisplay,
  roundDisplayOrNull,
  withReadOnlyTx,
  SERIES_POINT_CAP,
  startDateForRange,
  todayUtc,
  toIsoDate,
  type DownsampleResult,
  type HistoryRange,
  type ResolvedSecurity,
  type SymbolResolveError,
  type SymbolResolveOk,
  type SymbolResolveOption,
  type SymbolResolveResult,
} from './shared/index.js';
export {
  READ_TOOL_NAMES,
  registerReadTools,
} from './registerReadTools.js';
export {
  getTransactionsHandler,
  getTransactionsInput,
  getTransactionsTool,
  type GetTransactionsInput,
  type TransactionRow,
} from './get_transactions.js';
export { getSpendingInput, getSpendingTool, type GetSpendingInput } from './get_spending.js';
export {
  getSpendingTrendInput,
  getSpendingTrendTool,
  type GetSpendingTrendInput,
} from './get_spending_trend.js';
export {
  getWatchlistHandler,
  getWatchlistInput,
  getWatchlistTool,
  type GetWatchlistInput,
  type WatchlistRow,
} from './get_watchlist.js';
export {
  proposeAddToWatchlistHandler,
  proposeAddToWatchlistInput,
  proposeAddToWatchlistTool,
  proposeRemoveFromWatchlistHandler,
  proposeRemoveFromWatchlistInput,
  proposeRemoveFromWatchlistTool,
  type ProposeAddToWatchlistInput,
  type ProposeRemoveFromWatchlistInput,
} from './propose_watchlist.js';
export {
  registerTxnWatchlistTools,
  TXN_WATCHLIST_TOOL_NAMES,
} from './registerTxnWatchlistTools.js';
export {
  CHART_TOOL_NAMES,
  registerChartTools,
} from './registerChartTools.js';
export { renderChartTool, renderChartInput } from './render_chart.js';
export { buildChart, chartPointCount } from '../charts/buildChart.js';
export { registerSearchTools } from './registerSearchTools.js';
export { registerHelpTools } from './registerHelpTools.js';
export { searchKnowledgeTool } from './search_knowledge.js';
export { searchTransactionsTool } from './search_transactions.js';
export { registerMemoryTools } from './registerMemoryTools.js';
export {
  proposeForgetMemoryTool,
  proposeSaveMemoryTool,
} from './propose_memory.js';

import { registerChartTools } from './registerChartTools.js';
import { registerHelpTools } from './registerHelpTools.js';
import { registerMemoryTools } from './registerMemoryTools.js';
import { registerReadTools } from './registerReadTools.js';
import { registerSearchTools } from './registerSearchTools.js';
import { registerTxnWatchlistTools } from './registerTxnWatchlistTools.js';

// Production load path: register tools when the package is imported.
registerReadTools();
registerTxnWatchlistTools();
registerChartTools();
registerSearchTools();
registerHelpTools();
registerMemoryTools();
