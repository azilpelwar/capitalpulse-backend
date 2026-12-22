-- Migration 028: help articles know their status and feature, and re-ingest
-- only what changed.
--
--   kb_documents.status        supported | partial | unsupported | reference
--   kb_documents.feature       key in src/agent/features.ts, or NULL
--   kb_documents.content_hash  what was embedded; NULL = embed again
--   kb_documents.updated_at    last time the article text changed
--
-- Existing rows get NULL hashes, so the next help-library sync replaces them.
--
-- Idempotent: safe to run more than once.
--
-- Rollback:
--   ALTER TABLE kb_documents DROP COLUMN IF EXISTS status, DROP COLUMN IF EXISTS feature,
--     DROP COLUMN IF EXISTS content_hash, DROP COLUMN IF EXISTS updated_at;

ALTER TABLE kb_documents
    ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'reference',
    ADD COLUMN IF NOT EXISTS feature TEXT,
    ADD COLUMN IF NOT EXISTS content_hash TEXT,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
