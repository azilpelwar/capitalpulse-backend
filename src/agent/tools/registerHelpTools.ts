/**
 * Register the live product-help tools. Idempotent after clearTools().
 */
import { getConnectionStatusTool } from './get_connection_status.js';
import { getSupportedInstitutionsTool } from './get_supported_institutions.js';
import { listTools, registerTool } from './registry.js';

export function registerHelpTools(): void {
  const existing = new Set(listTools().map((tool) => tool.name));
  if (!existing.has(getSupportedInstitutionsTool.name)) registerTool(getSupportedInstitutionsTool);
  if (!existing.has(getConnectionStatusTool.name)) registerTool(getConnectionStatusTool);
}
