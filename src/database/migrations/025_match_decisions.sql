-- Migration 025: the user has the last word on automatic matching.
--
-- match_decisions: 'same' links two rows the app was unsure about, 'separate'
-- undoes an automatic match and keeps it undone. The pair is stored in id
-- order; row_b is '' for an alert that was dropped without a counterpart.
--
-- payee_rules gains 'refund' (a deposit that gives back spending) and the
-- payee_key '*' (the default for payments to people).
--
-- Rollback:
--   DELETE FROM payee_rules WHERE treat_as = 'refund' OR payee_key = '*';
--   DROP TABLE IF EXISTS match_decisions;

BEGIN;

CREATE TABLE IF NOT EXISTS match_decisions (
    user_id     VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    row_a       VARCHAR(50)  NOT NULL,
    row_b       VARCHAR(50)  NOT NULL DEFAULT '',
    decision    VARCHAR(10)  NOT NULL CHECK (decision IN ('same', 'separate')),
    updated_at  TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, row_a, row_b)
);

ALTER TABLE payee_rules DROP CONSTRAINT IF EXISTS payee_rules_treat_as_check;
ALTER TABLE payee_rules
    ADD CONSTRAINT payee_rules_treat_as_check CHECK (treat_as IN ('count', 'leave_out', 'refund'));

COMMIT;
