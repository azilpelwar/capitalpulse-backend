-- =============================================================================
-- Migration 018: saved field mappings for bank alert emails.
--
-- When no parser reads an email, the user maps its fields once in the review
-- list (which amount, date, card number, merchant; money in or out; what kind).
-- The mapping is saved per user + sender + subject pattern, so later emails in
-- that layout are read with no code change, for any bank. docs/GMAIL.md.
--
-- `template` holds only where each field sits (the few words before it, digits
-- folded to '#', and its position) plus the user's choices. Never amounts,
-- dates, card numbers or email text.
--
-- Idempotent: safe to run twice.
--
-- Manual rollback (dev only, after owner approval):
--   DROP TABLE IF EXISTS gmail_parse_templates;
-- =============================================================================

CREATE TABLE IF NOT EXISTS gmail_parse_templates (
    id           BIGSERIAL    PRIMARY KEY,
    user_id      VARCHAR(255) NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    sender       VARCHAR(254) NOT NULL,
    -- parsers.subjectKey(): lower-cased subject with numbers replaced by '#'
    subject_key  VARCHAR(200) NOT NULL,
    template     JSONB        NOT NULL,
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
    UNIQUE (user_id, sender, subject_key)
);
