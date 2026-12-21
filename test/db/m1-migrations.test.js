/**
 * M1 migration DB tests (#16 / #17). Run against the disposable CI Postgres
 * after `yarn db:ci-setup`. Skipped outside CI unless RUN_DB_SMOKE=1.
 */
const { Client } = require('pg');

const shouldRun = process.env.CI === 'true' || process.env.RUN_DB_SMOKE === '1';

function createClient() {
  return new Client({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: process.env.DB_NAME || 'portfolio_ai',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
  });
}

(shouldRun ? describe : describe.skip)('M1 migrations (002 chat + 003 sector)', () => {
  let client;

  beforeAll(async () => {
    client = createClient();
    await client.connect();
  });

  afterAll(async () => {
    if (client) {
      await client.end();
    }
  });

  async function seedUser(userId) {
    await client.query(
      `INSERT INTO users (user_id, email, first_name, last_name)
       VALUES ($1, $2, 'Test', 'User')
       ON CONFLICT (user_id) DO NOTHING`,
      [userId, `${userId}@example.test`],
    );
  }

  async function seedSecurity(symbol, extras = {}) {
    const result = await client.query(
      `INSERT INTO securities (
         market, symbol, currency, name, sector, sector_override,
         asset_type, asset_type_override
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (market, symbol) DO UPDATE SET
         sector = EXCLUDED.sector,
         sector_override = EXCLUDED.sector_override,
         asset_type = EXCLUDED.asset_type,
         asset_type_override = EXCLUDED.asset_type_override
       RETURNING id`,
      [
        extras.market || 'US',
        symbol,
        extras.currency || 'USD',
        extras.name || symbol,
        extras.sector ?? null,
        extras.sector_override ?? null,
        extras.asset_type ?? null,
        extras.asset_type_override ?? null,
      ],
    );
    return result.rows[0].id;
  }

  describe('002 chat tables', () => {
    it('creates conversations, messages, pending_actions, watchlist', async () => {
      const result = await client.query(`
        SELECT
          to_regclass('public.conversations') AS conversations,
          to_regclass('public.messages') AS messages,
          to_regclass('public.pending_actions') AS pending_actions,
          to_regclass('public.watchlist') AS watchlist
      `);
      expect(result.rows[0].conversations).toBe('conversations');
      expect(result.rows[0].messages).toBe('messages');
      expect(result.rows[0].pending_actions).toBe('pending_actions');
      expect(result.rows[0].watchlist).toBe('watchlist');
    });

    it('has messages indexes (user_id, created_at) and (conversation_id, id)', async () => {
      const result = await client.query(`
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'messages'
          AND indexname IN ('idx_messages_user_created', 'idx_messages_conversation_id')
        ORDER BY indexname
      `);
      expect(result.rows.map((r) => r.indexname)).toEqual([
        'idx_messages_conversation_id',
        'idx_messages_user_created',
      ]);
    });

    it('rejects invalid pending_actions.action_type', async () => {
      const userId = 'user_m1_action_type';
      await seedUser(userId);
      const conv = await client.query(
        `INSERT INTO conversations (user_id, title) VALUES ($1, 't') RETURNING id`,
        [userId],
      );
      await expect(
        client.query(
          `INSERT INTO pending_actions
             (user_id, conversation_id, action_type, payload, status, expires_at)
           VALUES ($1, $2, 'not_a_real_action', '{}'::jsonb, 'pending', now() + interval '10 minutes')`,
          [userId, conv.rows[0].id],
        ),
      ).rejects.toThrow(/chk_pending_actions_action_type|action_type|check/i);
    });

    it('accepts contract action_type values', async () => {
      const userId = 'user_m1_action_ok';
      await seedUser(userId);
      const conv = await client.query(
        `INSERT INTO conversations (user_id, title) VALUES ($1, 't') RETURNING id`,
        [userId],
      );
      for (const actionType of [
        'add_to_watchlist',
        'remove_from_watchlist',
        'save_memory',
        'forget_memory',
      ]) {
        const row = await client.query(
          `INSERT INTO pending_actions
             (user_id, conversation_id, action_type, payload, status, expires_at)
           VALUES ($1, $2, $3, '{}'::jsonb, 'pending', now() + interval '10 minutes')
           RETURNING action_type`,
          [userId, conv.rows[0].id, actionType],
        );
        expect(row.rows[0].action_type).toBe(actionType);
      }
    });

    it('enforces watchlist unique (user_id, security_id)', async () => {
      const userId = `user_m1_wl_${Date.now()}`;
      await seedUser(userId);
      const securityId = await seedSecurity(`WL${Date.now()}`);
      await client.query(
        `INSERT INTO watchlist (user_id, security_id, note) VALUES ($1, $2, 'a')`,
        [userId, securityId],
      );
      await expect(
        client.query(
          `INSERT INTO watchlist (user_id, security_id, note) VALUES ($1, $2, 'b')`,
          [userId, securityId],
        ),
      ).rejects.toThrow(/uq_watchlist_user_security|unique/i);
    });
  });

  describe('003 sector + effective_sector', () => {
    it('creates sector_map and seeds unambiguous labels', async () => {
      const result = await client.query(`
        SELECT source, COUNT(*)::int AS n
        FROM sector_map
        GROUP BY source
        ORDER BY source
      `);
      const bySource = Object.fromEntries(result.rows.map((r) => [r.source, r.n]));
      expect(bySource.nse).toBeGreaterThanOrEqual(1);
      expect(bySource.tmx).toBeGreaterThanOrEqual(1);
      expect(bySource.nasdaq).toBeGreaterThanOrEqual(1);

      // Nasdaq "Miscellaneous" stays unmapped. NSE Services / Diversified were
      // left out by 003 and mapped by 014 (every exchange label -> GICS).
      const ambiguous = await client.query(
        `SELECT source, raw_label FROM sector_map
         WHERE source = 'nasdaq' AND raw_label = 'Miscellaneous'`,
      );
      expect(ambiguous.rows).toEqual([]);
      const nse014 = await client.query(
        `SELECT raw_label, sector FROM sector_map
         WHERE source = 'nse' AND raw_label IN ('Services', 'Diversified')
         ORDER BY raw_label`,
      );
      expect(nse014.rows).toEqual([
        { raw_label: 'Diversified', sector: 'Industrials' },
        { raw_label: 'Services', sector: 'Industrials' },
      ]);
    });

    it('effective_sector: override wins over sector', async () => {
      const id = await seedSecurity('EFF_OVERRIDE', {
        sector: 'Financials',
        sector_override: 'Energy',
      });
      const result = await client.query(`SELECT effective_sector($1) AS s`, [id]);
      expect(result.rows[0].s).toBe('Energy');
    });

    it('effective_sector: sector wins over Unclassified when no override', async () => {
      const id = await seedSecurity('EFF_SECTOR', {
        sector: 'Information Technology',
        sector_override: null,
      });
      const result = await client.query(`SELECT effective_sector($1) AS s`, [id]);
      expect(result.rows[0].s).toBe('Information Technology');
    });

    it('effective_sector: Unclassified when sector and override are null', async () => {
      const id = await seedSecurity('EFF_NONE', {
        sector: null,
        sector_override: null,
      });
      const result = await client.query(`SELECT effective_sector($1) AS s`, [id]);
      expect(result.rows[0].s).toBe('Unclassified');
    });

    it('null security_id counts as Unclassified [test]', async () => {
      const result = await client.query(`SELECT effective_sector(NULL) AS s`);
      expect(result.rows[0].s).toBe('Unclassified');
    });

    it('missing security_id row counts as Unclassified', async () => {
      const result = await client.query(`SELECT effective_sector(2147483647) AS s`);
      expect(result.rows[0].s).toBe('Unclassified');
    });

    it('has asset_type_override column', async () => {
      const result = await client.query(`
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'securities'
          AND column_name = 'asset_type_override'
      `);
      expect(result.rows.length).toBe(1);
    });

    it('ETF with sector_override still returns ETF / Fund (#14)', async () => {
      const id = await seedSecurity('EFF_ETF', {
        sector: 'Financials',
        sector_override: 'Energy',
        asset_type: 'ETF',
        asset_type_override: null,
      });
      const result = await client.query(`SELECT effective_sector($1) AS s`, [id]);
      expect(result.rows[0].s).toBe('ETF / Fund');
    });

    it('FUND with sector_override still returns ETF / Fund (#14)', async () => {
      const id = await seedSecurity('EFF_FUND', {
        sector: 'Health Care',
        sector_override: 'Utilities',
        asset_type: 'FUND',
      });
      const result = await client.query(`SELECT effective_sector($1) AS s`, [id]);
      expect(result.rows[0].s).toBe('ETF / Fund');
    });

    it('asset_type_override ETF drives ETF / Fund even when asset_type is EQUITY', async () => {
      const id = await seedSecurity('EFF_ATO', {
        sector: 'Information Technology',
        sector_override: 'Materials',
        asset_type: 'EQUITY',
        asset_type_override: 'ETF',
      });
      const result = await client.query(`SELECT effective_sector($1) AS s`, [id]);
      expect(result.rows[0].s).toBe('ETF / Fund');
    });

    it("asset_type_override EQUITY on ETF uses normal sector path (not 'ETF / Fund')", async () => {
      const id = await seedSecurity('EFF_ATO_EQ', {
        sector: 'Financials',
        sector_override: 'Energy',
        asset_type: 'ETF',
        asset_type_override: 'EQUITY',
      });
      const result = await client.query(`SELECT effective_sector($1) AS s`, [id]);
      expect(result.rows[0].s).toBe('Energy');
    });

    it("asset_type_override FUND alone returns 'ETF / Fund'", async () => {
      const id = await seedSecurity('EFF_ATO_FUND', {
        sector: 'Information Technology',
        sector_override: 'Materials',
        asset_type: 'EQUITY',
        asset_type_override: 'FUND',
      });
      const result = await client.query(`SELECT effective_sector($1) AS s`, [id]);
      expect(result.rows[0].s).toBe('ETF / Fund');
    });

    it('rejects invalid sector_override; NULL remains allowed', async () => {
      await expect(
        seedSecurity('SOV_BAD', {
          sector: 'Financials',
          sector_override: 'Not A Real Sector',
        }),
      ).rejects.toThrow(/chk_securities_sector_override|sector_override|check/i);

      const id = await seedSecurity('SOV_NULL', {
        sector: 'Financials',
        sector_override: null,
      });
      const result = await client.query(
        `SELECT sector_override, effective_sector($1) AS s FROM securities WHERE id = $1`,
        [id],
      );
      expect(result.rows[0].sector_override).toBeNull();
      expect(result.rows[0].s).toBe('Financials');

      const idOk = await seedSecurity('SOV_OK', {
        sector: 'Financials',
        sector_override: 'Health Care',
      });
      const ok = await client.query(`SELECT sector_override FROM securities WHERE id = $1`, [
        idOk,
      ]);
      expect(ok.rows[0].sector_override).toBe('Health Care');
    });
  });
});
