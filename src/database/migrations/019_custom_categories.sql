-- Migration 019: user-defined spending categories, learned category source,
-- and keyword rules kept in the database (no deploy to add one).
--
-- user_categories: categories a user adds next to the built-in list
-- (groceries, dining, ...). Their key is 'c_' + a slug of the label, so it can
-- never collide with a built-in key. bank_transactions.category and
-- merchant_categories.category store that key like any other category.
--
-- category_source 'learned': a Gmail / statement / phone row that took the
-- category Plaid gave the same merchant on another of the user's accounts.
--
-- category_keyword_rules: keyword -> category rules read at run time, checked
-- before the built-in list in code. user_id NULL = applies to everyone; a
-- user's own rows go first and may point at that user's custom keys. Add a
-- row to fix a whole class of merchants without a deploy, then press
-- "Re-run auto categories". keyword is a normalized phrase (upper case
-- letters and single spaces); a trailing * makes the last word a stem.
--
-- Rollback:
--   UPDATE bank_transactions SET category = 'other', category_source = NULL WHERE category LIKE 'c\_%';
--   UPDATE bank_transactions SET category_source = 'rule' WHERE category_source = 'learned';
--   DELETE FROM merchant_categories WHERE category LIKE 'c\_%';
--   DROP TABLE IF EXISTS category_keyword_rules;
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

CREATE TABLE IF NOT EXISTS category_keyword_rules (
    id          BIGSERIAL    PRIMARY KEY,
    user_id     VARCHAR(255) REFERENCES users(user_id) ON DELETE CASCADE,
    keyword     VARCHAR(100) NOT NULL CHECK (keyword ~ '^[A-Z]+( [A-Z]+)*\*?$'),
    category    VARCHAR(50)  NOT NULL,
    -- Higher first within the same scope.
    priority    INTEGER      NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_category_keyword_rules_scope
    ON category_keyword_rules (COALESCE(user_id, ''), keyword);

-- Custom keys are up to 42 characters; 007 made this VARCHAR(20).
ALTER TABLE merchant_categories ALTER COLUMN category TYPE VARCHAR(50);

ALTER TABLE bank_transactions DROP CONSTRAINT IF EXISTS chk_bank_transactions_category_source;
ALTER TABLE bank_transactions
    ADD CONSTRAINT chk_bank_transactions_category_source
    CHECK (category_source IS NULL OR category_source IN ('plaid', 'rule', 'user', 'learned'));

COMMIT;
