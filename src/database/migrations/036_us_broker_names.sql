-- Migration 036: more names for the US brokers row.
--
-- The `us-broker` row stands for every US broker Plaid links. Its aliases are
-- what Add connection searches and what marks a bank line as money moved to
-- the user's own investments (src/agent/spending/ownMoney.ts), so both know
-- the same brokers. 'fid bkg' is how Fidelity transfers print on bank lines.
-- A broker that is not here is still known once the user links it.
--
-- Data only and idempotent: aliases added by hand are kept. Safe before or
-- after the backend deploy.

UPDATE institutions i
   SET aliases = i.aliases || ARRAY(
         SELECT a FROM unnest(ARRAY[
             'fid bkg', 'charles schwab', 'e trade', 'td ameritrade', 'ameritrade', 'merrill edge', 'merrill lynch', 'morgan stanley',
             'webull', 'tastytrade', 'ally invest', 'betterment', 'wealthfront', 'm1 finance', 'firstrade', 'tradestation', 'edward jones'
         ]) AS a
          WHERE NOT (a = ANY(i.aliases))),
       updated_at = now()
 WHERE i.id = 'us-broker';
