-- Migration 033: hold back bank alert emails from Spam or an unverified sender.
--
--   gmail_messages.trust  'ok' | 'spam' | 'unverified' | 'unchecked', NULL = not checked yet
--
-- New emails get it on first read. Emails counted before this migration have
-- NULL; the next syncs check them once (labels + Gmail's Authentication-Results
-- header only) and move any from Spam or an unverified sender back to review,
-- removing their transaction until the user confirms them ("These are real").
-- Held emails sit in review as status 'unmatched' with parser 'held_spam' /
-- 'held_unverified'. "Not a transaction" uses status 'dismissed', parser
-- 'not_transaction' (no new status value needed).
--
-- Idempotent. Rollback:
--   ALTER TABLE gmail_messages DROP CONSTRAINT IF EXISTS chk_gmail_messages_trust;
--   ALTER TABLE gmail_messages DROP COLUMN IF EXISTS trust;

ALTER TABLE gmail_messages ADD COLUMN IF NOT EXISTS trust VARCHAR(12);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_gmail_messages_trust') THEN
        ALTER TABLE gmail_messages
            ADD CONSTRAINT chk_gmail_messages_trust
            CHECK (trust IS NULL OR trust IN ('ok', 'spam', 'unverified', 'unchecked'));
    END IF;
END $$;
