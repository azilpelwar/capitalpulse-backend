-- Migration 027: any spending bank can be picked for Gmail alerts.
--
-- Until now only institutions rows with gmail_senders showed in the Gmail bank
-- list. Now every bank and card row shows; for one with no known sender the
-- user finds its alert sender in their own mailbox (GET /gmail/senders) and the
-- addresses they confirm are kept per user here, keyed by institutions.id.
--
--   gmail_connections.bank_senders  JSONB {"<institution id>": ["addr", ...]}
--
-- Also adds sender candidates for Indian banks taken from a public MIT-licensed
-- project (akhilnarang/financial-dashboard scripts/seed.py), unverified. A wrong
-- address only matches nothing; merged into the existing arrays, no duplicates.
--
-- Idempotent: safe to run more than once.
--
-- Rollback:
--   ALTER TABLE gmail_connections DROP COLUMN IF EXISTS bank_senders;
--   (the extra gmail_senders are harmless; remove by hand if wanted)

ALTER TABLE gmail_connections
    ADD COLUMN IF NOT EXISTS bank_senders JSONB NOT NULL DEFAULT '{}'::jsonb;

UPDATE institutions AS i
   SET gmail_senders = ARRAY(
         SELECT DISTINCT s FROM unnest(i.gmail_senders || d.senders) AS s ORDER BY s
       ),
       updated_at = CURRENT_TIMESTAMP
  FROM (VALUES
    ('icici', ARRAY['credit_cards@icici.bank.in', 'credit_cards@icicibank.com', 'customernotification@icici.bank.in']),
    ('kotak', ARRAY['bankalerts@kotak.com', 'nach.alerts@kotak.bank.in'])
  ) AS d(id, senders)
 WHERE i.id = d.id
   AND NOT (i.gmail_senders @> d.senders);
