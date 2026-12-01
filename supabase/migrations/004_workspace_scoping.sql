-- 004_workspace_scoping.sql — Memcut
-- Adds workspace_key TEXT scoping to journal_clips and journal_entries so videos are
-- isolated per Plasticin organization & workspace while preserving legacy personal clips (NULL).

ALTER TABLE public.journal_clips
  ADD COLUMN IF NOT EXISTS workspace_key TEXT;

ALTER TABLE public.journal_entries
  ADD COLUMN IF NOT EXISTS workspace_key TEXT;

CREATE INDEX IF NOT EXISTS idx_journal_clips_user_workspace_date
  ON public.journal_clips (user_id, workspace_key, clip_date, clip_order);

CREATE INDEX IF NOT EXISTS idx_journal_entries_user_workspace_date
  ON public.journal_entries (user_id, workspace_key, entry_date);
