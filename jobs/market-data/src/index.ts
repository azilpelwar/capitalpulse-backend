import { parseArgs } from './cli.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { log, safeError } from './logger.js';
import { runSecurityLogos } from './logos/run.js';
import { run } from './run.js';
import { ensureSectorSnapshots } from './sectors/ensure-snapshots.js';
import { runFetchSources } from './sectors/fetch-sources.js';
import { runSectorClassify } from './sectors/sector-classify.js';
import { runPortfolioSnapshot } from './snapshot/run.js';

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    log('error', { event: 'cli', message: parsed.message });
    return 1;
  }

  if (parsed.command === 'logos') {
    const pool = createPool(loadConfig(process.env));
    try {
      const { code } = await runSecurityLogos(pool, parsed.options);
      return code;
    } finally {
      await pool.end();
    }
  }

  if (parsed.command === 'fetch-sources' || parsed.command === 'classify') {
    const config = loadConfig(process.env);
    const pool = createPool(config);
    try {
      if (parsed.command === 'fetch-sources') {
        const { code } = await runFetchSources(pool, parsed.options);
        return code;
      }
      if (!parsed.options.dryRun) {
        await ensureSectorSnapshots(pool);
      }
      const { code } = await runSectorClassify(pool, parsed.options);
      return code;
    } finally {
      await pool.end();
    }
  }

  if (parsed.command === 'portfolio-snapshot') {
    return runPortfolioSnapshot(parsed.options);
  }

  return run(parsed.command, parsed.options);
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err: unknown) => {
    log('error', { event: 'uncaught', message: safeError(err) });
    process.exit(1);
  });
