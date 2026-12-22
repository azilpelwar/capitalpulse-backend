-- Migration 024: per-user choice of whether a payee counts.
--
-- payee_rules: 'leave_out' keeps money to or from a payee out of spending and
-- income (your own account elsewhere, money you brought in yourself); 'count'
-- counts it (a transfer that was really a purchase, a transfer in that was
-- income). payee_key is the normalized merchant key. direction separates
-- money sent to a person from money received from them.
--
-- Rollback:
--   DROP TABLE IF EXISTS payee_rules;

BEGIN;

CREATE TABLE IF NOT EXISTS payee_rules (
    user_id     VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    payee_key   VARCHAR(100) NOT NULL CHECK (payee_key <> ''),
    direction   VARCHAR(10)  NOT NULL CHECK (direction IN ('debit', 'credit')),
    treat_as    VARCHAR(10)  NOT NULL CHECK (treat_as IN ('count', 'leave_out')),
    updated_at  TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, payee_key, direction)
);

COMMIT;
