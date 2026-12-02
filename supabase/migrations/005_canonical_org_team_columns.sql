-- Migration 005: Canonical Plasticin organization & team linkage for MemCut
-- Additive only: preserves all existing workspace_key scoping, user_id RLS policies, and un-scoped legacy rows (NULL).

ALTER TABLE public.journal_clips
  ADD COLUMN IF NOT EXISTS canonical_org_id TEXT,
  ADD COLUMN IF NOT EXISTS canonical_team_id TEXT;

CREATE INDEX IF NOT EXISTS idx_journal_clips_user_org_team_date
  ON public.journal_clips (user_id, canonical_org_id, canonical_team_id, clip_date);

ALTER TABLE public.journal_entries
  ADD COLUMN IF NOT EXISTS canonical_org_id TEXT,
  ADD COLUMN IF NOT EXISTS canonical_team_id TEXT;

CREATE INDEX IF NOT EXISTS idx_journal_entries_user_org_team_date
  ON public.journal_entries (user_id, canonical_org_id, canonical_team_id, entry_date);

-- Non-destructive backfill for entries/clips already scoped via workspace_key = '<orgId>::<teamId>'
UPDATE public.journal_clips
SET
  canonical_org_id = COALESCE(canonical_org_id, NULLIF(split_part(workspace_key, '::', 1), '')),
  canonical_team_id = COALESCE(canonical_team_id, NULLIF(split_part(workspace_key, '::', 2), ''))
WHERE workspace_key IS NOT NULL
  AND position('::' in workspace_key) > 0
  AND (canonical_org_id IS NULL OR canonical_team_id IS NULL);

UPDATE public.journal_entries
SET
  canonical_org_id = COALESCE(canonical_org_id, NULLIF(split_part(workspace_key, '::', 1), '')),
  canonical_team_id = COALESCE(canonical_team_id, NULLIF(split_part(workspace_key, '::', 2), ''))
WHERE workspace_key IS NOT NULL
  AND position('::' in workspace_key) > 0
  AND (canonical_org_id IS NULL OR canonical_team_id IS NULL);
