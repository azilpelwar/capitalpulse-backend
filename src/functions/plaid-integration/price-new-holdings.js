/**
 * Start the nightly market-data + snapshot job right after a link or Sync
 * brings in holdings (or past trades) that no security is matched to yet.
 * Without this, a portfolio linked on a Friday night or weekend has no prices,
 * no history and no snapshot until the next weekday 7:30 PM run.
 *
 * At most one start per 30-minute window for the whole app: the execution
 * name is the window, and Step Functions refuses a second execution with the
 * same name. The job's own advisory lock already stops overlapping runs.
 * Never throws: a failed start only means waiting for the scheduled run.
 */
const { SFNClient, StartExecutionCommand } = require('@aws-sdk/client-sfn');

const WINDOW_MINUTES = 30;

let sfnClient = null;
function defaultSfn() {
  if (!sfnClient) sfnClient = new SFNClient({});
  return sfnClient;
}

/**
 * Newest holding or transaction of this user still waiting for a security,
 * unless a market-data run started after it (that run picks it up, or has
 * already decided it cannot be priced, e.g. a cash line).
 */
const WAITING_SQL = `
WITH last_run AS (
  SELECT max(started_at) AS started_at FROM job_runs WHERE job_name = 'market_data_sync'
),
waiting AS (
  SELECT h.created_at::timestamptz AS at
  FROM holdings h
  WHERE h.user_id = $1 AND h.shares > 0 AND h.security_id IS NULL
  UNION ALL
  SELECT t.created_at
  FROM investment_transactions t
  WHERE t.user_id = $1 AND t.security_id IS NULL AND t.symbol IS NOT NULL AND t.quantity <> 0
)
SELECT count(*)::int AS n
FROM waiting, last_run
WHERE last_run.started_at IS NULL OR waiting.at > last_run.started_at
`;

function windowName(now) {
  const slot = Math.floor(now.getTime() / (WINDOW_MINUTES * 60 * 1000));
  const start = new Date(slot * WINDOW_MINUTES * 60 * 1000);
  // e.g. on-sync-2026-12-20T2330 (UTC); names allow letters, digits, - and _.
  return `on-sync-${start.toISOString().slice(0, 16).replace(':', '')}`;
}

/**
 * @returns {Promise<{started: boolean, reason?: string, name?: string}>}
 */
async function startPricingIfNeeded(client, userId, opts = {}) {
  const stateMachineArn = opts.stateMachineArn ?? process.env.NIGHTLY_JOBS_STATE_MACHINE_ARN;
  if (!stateMachineArn) return { started: false, reason: 'not_configured' };
  const now = opts.now || new Date();

  try {
    const waiting = await client.query(WAITING_SQL, [userId]);
    if (!(waiting.rows[0]?.n > 0)) return { started: false, reason: 'nothing_new' };

    const name = windowName(now);
    await (opts.sfn || defaultSfn()).send(new StartExecutionCommand({
      stateMachineArn,
      name,
      input: '{}',
    }));
    console.log('Started market-data job for new holdings', { name });
    return { started: true, name };
  } catch (error) {
    if (error?.name === 'ExecutionAlreadyExists') {
      return { started: false, reason: 'already_started_this_window' };
    }
    console.error('Could not start market-data job (scheduled run will price it):', {
      name: error?.name,
      code: error?.code,
    });
    return { started: false, reason: 'error' };
  }
}

module.exports = { startPricingIfNeeded, windowName, WINDOW_MINUTES };
