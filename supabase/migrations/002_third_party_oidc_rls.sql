-- ============================================================================
-- 002_third_party_oidc_rls.sql — Memcut (ngzffnpyrqpjxuxkjvnl)
-- Strict Zero-Trust Row Level Security for Central Plasticin OIDC Third-Party Auth
-- Run AFTER deploying the updated Memcut OIDC accessToken client to Vercel.
-- ============================================================================

DO $$
DECLARE
  tbl TEXT;
  pol RECORD;
BEGIN
  -- 1. Drop all legacy permissive policies cleanly on Memcut domain tables if they exist
  FOREACH tbl IN ARRAY ARRAY['profiles', 'journal_entries', 'journal_clips', 'shared_stories', 'projects', 'ideas'] LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      FOR pol IN
        SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = tbl
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, tbl);
      END LOOP;
    END IF;
  END LOOP;
END $$;

-- 2. Profiles: public read (non-PII display handles/avatars), strictly owner write via Plasticin OIDC sub
CREATE POLICY "Memcut profiles public select"
  ON public.profiles FOR SELECT
  USING (true);

CREATE POLICY "Memcut profiles owner insert"
  ON public.profiles FOR INSERT
  WITH CHECK ((SELECT (auth.jwt() ->> 'sub')) = id::text);

CREATE POLICY "Memcut profiles owner update"
  ON public.profiles FOR UPDATE
  USING ((SELECT (auth.jwt() ->> 'sub')) = id::text)
  WITH CHECK ((SELECT (auth.jwt() ->> 'sub')) = id::text);

CREATE POLICY "Memcut profiles owner delete"
  ON public.profiles FOR DELETE
  USING ((SELECT (auth.jwt() ->> 'sub')) = id::text);

-- 3. Journal Entries: strictly owner read/write (or public when explicitly marked is_public = true)
CREATE POLICY "Memcut journal_entries owner or public select"
  ON public.journal_entries FOR SELECT
  USING ((SELECT (auth.jwt() ->> 'sub')) = user_id::text OR is_public = true);

CREATE POLICY "Memcut journal_entries owner insert"
  ON public.journal_entries FOR INSERT
  WITH CHECK ((SELECT (auth.jwt() ->> 'sub')) = user_id::text);

CREATE POLICY "Memcut journal_entries owner update"
  ON public.journal_entries FOR UPDATE
  USING ((SELECT (auth.jwt() ->> 'sub')) = user_id::text)
  WITH CHECK ((SELECT (auth.jwt() ->> 'sub')) = user_id::text);

CREATE POLICY "Memcut journal_entries owner delete"
  ON public.journal_entries FOR DELETE
  USING ((SELECT (auth.jwt() ->> 'sub')) = user_id::text);

-- 4. Journal Clips: strictly private to owner
CREATE POLICY "Memcut journal_clips owner select"
  ON public.journal_clips FOR SELECT
  USING ((SELECT (auth.jwt() ->> 'sub')) = user_id::text);

CREATE POLICY "Memcut journal_clips owner insert"
  ON public.journal_clips FOR INSERT
  WITH CHECK ((SELECT (auth.jwt() ->> 'sub')) = user_id::text);

CREATE POLICY "Memcut journal_clips owner update"
  ON public.journal_clips FOR UPDATE
  USING ((SELECT (auth.jwt() ->> 'sub')) = user_id::text)
  WITH CHECK ((SELECT (auth.jwt() ->> 'sub')) = user_id::text);

CREATE POLICY "Memcut journal_clips owner delete"
  ON public.journal_clips FOR DELETE
  USING ((SELECT (auth.jwt() ->> 'sub')) = user_id::text);

-- 5. Conditional tables (shared_stories, projects, ideas) guarded with to_regclass
DO $$
BEGIN
  IF to_regclass('public.shared_stories') IS NOT NULL THEN
    EXECUTE 'CREATE POLICY "Memcut shared_stories select" ON public.shared_stories FOR SELECT USING ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text OR (visibility IS DISTINCT FROM ''stopped'' AND slug IS NOT NULL))';
    EXECUTE 'CREATE POLICY "Memcut shared_stories owner insert" ON public.shared_stories FOR INSERT WITH CHECK ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text)';
    EXECUTE 'CREATE POLICY "Memcut shared_stories owner update" ON public.shared_stories FOR UPDATE USING ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text) WITH CHECK ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text)';
    EXECUTE 'CREATE POLICY "Memcut shared_stories owner delete" ON public.shared_stories FOR DELETE USING ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text)';
  END IF;

  IF to_regclass('public.projects') IS NOT NULL THEN
    EXECUTE 'CREATE POLICY "Memcut projects select" ON public.projects FOR SELECT USING ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text OR is_public = true)';
    EXECUTE 'CREATE POLICY "Memcut projects owner insert" ON public.projects FOR INSERT WITH CHECK ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text)';
    EXECUTE 'CREATE POLICY "Memcut projects owner update" ON public.projects FOR UPDATE USING ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text) WITH CHECK ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text)';
    EXECUTE 'CREATE POLICY "Memcut projects owner delete" ON public.projects FOR DELETE USING ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text)';
  END IF;

  IF to_regclass('public.ideas') IS NOT NULL THEN
    EXECUTE 'CREATE POLICY "Memcut ideas select" ON public.ideas FOR SELECT USING ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text OR is_public = true)';
    EXECUTE 'CREATE POLICY "Memcut ideas owner insert" ON public.ideas FOR INSERT WITH CHECK ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text)';
    EXECUTE 'CREATE POLICY "Memcut ideas owner update" ON public.ideas FOR UPDATE USING ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text) WITH CHECK ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text)';
    EXECUTE 'CREATE POLICY "Memcut ideas owner delete" ON public.ideas FOR DELETE USING ((SELECT (auth.jwt() ->> ''sub'')) = user_id::text)';
  END IF;
END $$;

-- 6. Storage Buckets: public playback read, strictly owner folder prefix write/delete
DROP POLICY IF EXISTS "Public Access for recordings" ON storage.objects;
DROP POLICY IF EXISTS "Public upload for recordings" ON storage.objects;
DROP POLICY IF EXISTS "Public update for recordings" ON storage.objects;
DROP POLICY IF EXISTS "Public delete for recordings" ON storage.objects;
DROP POLICY IF EXISTS "Memcut media owner insert" ON storage.objects;
DROP POLICY IF EXISTS "Memcut media owner update" ON storage.objects;
DROP POLICY IF EXISTS "Memcut media owner delete" ON storage.objects;

CREATE POLICY "Public Access for recordings"
  ON storage.objects FOR SELECT
  USING (bucket_id IN ('recordings', 'idea-images', 'idea-videos'));

CREATE POLICY "Memcut media owner insert"
  ON storage.objects FOR INSERT
  WITH CHECK (
    bucket_id IN ('recordings', 'idea-images', 'idea-videos')
    AND (SELECT (auth.jwt() ->> 'role')) = 'authenticated'
    AND (storage.foldername(name))[1] = (SELECT (auth.jwt() ->> 'sub'))
  );

CREATE POLICY "Memcut media owner update"
  ON storage.objects FOR UPDATE
  USING (
    bucket_id IN ('recordings', 'idea-images', 'idea-videos')
    AND (SELECT (auth.jwt() ->> 'role')) = 'authenticated'
    AND (storage.foldername(name))[1] = (SELECT (auth.jwt() ->> 'sub'))
  )
  WITH CHECK (
    bucket_id IN ('recordings', 'idea-images', 'idea-videos')
    AND (SELECT (auth.jwt() ->> 'role')) = 'authenticated'
    AND (storage.foldername(name))[1] = (SELECT (auth.jwt() ->> 'sub'))
  );

CREATE POLICY "Memcut media owner delete"
  ON storage.objects FOR DELETE
  USING (
    bucket_id IN ('recordings', 'idea-images', 'idea-videos')
    AND (SELECT (auth.jwt() ->> 'role')) = 'authenticated'
    AND (storage.foldername(name))[1] = (SELECT (auth.jwt() ->> 'sub'))
  );
