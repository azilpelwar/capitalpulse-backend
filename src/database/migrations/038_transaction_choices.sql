-- Migration 038: say how one transaction counts, and know investments apart.
--
-- 1. bank_transactions.user_treat_as: the user's answer for this one row. A
--    line such as "NEFT TRANSFER" names nobody, so an answer about it must not
--    apply to every other line worded the same (payee_rules does that).
-- 2. payee_rules.treat_as gains 'investment': not counted, and shown as an
--    investment instead of a transfer.
-- 3. The investment kind learns the names India's fund payments print on bank
--    lines (clearing houses, MF Utilities, SIP). Data only: add more rows of
--    words here or by hand, no deploy needed.
--
-- Idempotent. Apply BEFORE deploying the backend that uses it.
--
-- Manual rollback (dev only, after owner approval):
--   ALTER TABLE bank_transactions DROP COLUMN IF EXISTS user_treat_as;
--   DELETE FROM payee_rules WHERE treat_as = 'investment';
--   (then put the 025 check back)

BEGIN;

ALTER TABLE bank_transactions ADD COLUMN IF NOT EXISTS user_treat_as VARCHAR(10);
ALTER TABLE bank_transactions DROP CONSTRAINT IF EXISTS chk_bank_transactions_user_treat_as;
ALTER TABLE bank_transactions
    ADD CONSTRAINT chk_bank_transactions_user_treat_as
    CHECK (user_treat_as IS NULL OR user_treat_as IN ('count', 'leave_out', 'refund', 'investment'));

ALTER TABLE payee_rules DROP CONSTRAINT IF EXISTS payee_rules_treat_as_check;
ALTER TABLE payee_rules
    ADD CONSTRAINT payee_rules_treat_as_check CHECK (treat_as IN ('count', 'leave_out', 'refund', 'investment'));

UPDATE account_kinds k
   SET keywords = k.keywords || ARRAY(
         SELECT w FROM unnest(ARRAY[
             'mf utilities', 'mf utility', 'systematic investment', 'sip', 'nps trust', 'indian clearing corp', 'indian clearing corporation',
             'iccl', 'nse clearing', 'nsccl', 'bse star mf'
         ]) AS w
          WHERE NOT (w = ANY(k.keywords)))
 WHERE k.kind = 'investment';

COMMIT;
