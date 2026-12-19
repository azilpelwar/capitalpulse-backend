-- =============================================================================
-- 008_agent_readonly_role.sql
--
-- Purpose: a read-only login role for the chat agent's read tools and
-- GET /chart. The agent's tool queries connect as this role, so a bug or an
-- injected query in a tool cannot change or delete data. Chat history,
-- pending actions and confirmed writes keep using the normal app user.
--
-- Run as a superuser (postgres): creating a role needs CREATEROLE, which
-- portfolio_user does not have. On the EC2 box:
--   sudo -u postgres psql -d portfolio_ai -f 008_agent_readonly_role.sql
--
-- The role is created WITHOUT a password, so it cannot log in until the owner
-- sets one (never commit it):
--   ALTER ROLE capitalpulse_agent_ro PASSWORD '<long random value>';
-- Then store it in SSM and set AGENT_DB_RO_USER (docs/SECRETS.md).
--
-- Idempotent: safe to run twice.
--
-- Manual rollback (after owner approval):
--   REVOKE ALL ON ALL TABLES IN SCHEMA public FROM capitalpulse_agent_ro;
--   REVOKE USAGE ON SCHEMA public FROM capitalpulse_agent_ro;
--   ALTER DEFAULT PRIVILEGES FOR ROLE portfolio_user IN SCHEMA public
--     REVOKE SELECT ON TABLES FROM capitalpulse_agent_ro;
--   DROP ROLE capitalpulse_agent_ro;
-- =============================================================================

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'capitalpulse_agent_ro') THEN
        CREATE ROLE capitalpulse_agent_ro LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
    END IF;
END
$$;

-- Belt and braces: every transaction for this role starts read-only.
ALTER ROLE capitalpulse_agent_ro SET default_transaction_read_only = on;

DO $$
BEGIN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO capitalpulse_agent_ro', current_database());
END
$$;

GRANT USAGE ON SCHEMA public TO capitalpulse_agent_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO capitalpulse_agent_ro;

-- Tables created later by the app user (future migrations) are readable too.
-- Skipped where portfolio_user does not exist (CI uses the postgres user).
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portfolio_user') THEN
        ALTER DEFAULT PRIVILEGES FOR ROLE portfolio_user IN SCHEMA public
            GRANT SELECT ON TABLES TO capitalpulse_agent_ro;
    END IF;
END
$$;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT SELECT ON TABLES TO capitalpulse_agent_ro;
