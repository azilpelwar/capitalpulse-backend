-- Migration 018: user-defined spending categories + learned category source.
--
-- user_categories: categories a user adds next to the built-in list
-- (groceries, dining, ...). Their key is 'c_' + a slug of the label, so it can
-- never collide with a built-in key. bank_transactions.category and
-- merchant_categories.category store that key like any other category.
--
-- category_source 'learned': a Gmail / statement / phone row that took the
-- category Plaid gave the same merchant on another of the user's accounts.
--
-- Rollback:
--   UPDATE bank_transactions SET category = 'other', category_source = NULL WHERE category LIKE 'c\_%';
--   UPDATE bank_transactions SET category_source = 'rule' WHERE category_source = 'learned';
--   DELETE FROM merchant_categories WHERE category LIKE 'c\_%';
--   DROP TABLE IF EXISTS user_categories;
--   (then restore chk_bank_transactions_category_source from 007)

BEGIN;

CREATE TABLE IF NOT EXISTS user_categories (
    id          BIGSERIAL    PRIMARY KEY,
    user_id     VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    key         VARCHAR(50)  NOT NULL CHECK (key ~ '^c_[a-z0-9_]{1,40}$'),
    label       VARCHAR(40)  NOT NULL,
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, key)
);

CREATE INDEX IF NOT EXISTS idx_user_categories_user ON user_categories (user_id);

-- Custom keys are up to 42 characters; 007 made this VARCHAR(20).
ALTER TABLE merchant_categories ALTER COLUMN category TYPE VARCHAR(50);

ALTER TABLE bank_transactions DROP CONSTRAINT IF EXISTS chk_bank_transactions_category_source;
ALTER TABLE bank_transactions
    ADD CONSTRAINT chk_bank_transactions_category_source
    CHECK (category_source IS NULL OR category_source IN ('plaid', 'rule', 'user', 'learned'));

COMMIT;
