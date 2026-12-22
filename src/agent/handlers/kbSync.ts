/**
 * Keeps the chat's help library in step with the kb/ folder in this deploy.
 * Invoked by `yarn deploy:dev` right after the deploy, and once a day as a
 * safety net. Costs nothing when no article changed. No HTTP route.
 */
import path from 'node:path';
import { getAgentPool } from '../db.js';
import { ingestKnowledge, type IngestResult } from '../kb/ingest.js';

export const handler = async (): Promise<IngestResult> => {
  // Lambda runs from the package root, where kb/ sits next to dist/.
  const dir = path.join(process.env.LAMBDA_TASK_ROOT ?? process.cwd(), 'kb');
  const result = await ingestKnowledge(getAgentPool(), dir);
  console.log('help library synced', result);
  return result;
};
