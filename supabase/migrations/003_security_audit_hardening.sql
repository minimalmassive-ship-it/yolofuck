-- ============================================================================
-- Memcut — Final Security & Zero-Trust Hardening Migration (003)
-- Addresses Audit Findings: C-1, C-2, C-3, C-4, M-5
-- Safe & idempotent for live production execution
-- ============================================================================

BEGIN;

-- 1. M-5: Centralized safe OIDC subject helper with audience scoping
CREATE OR REPLACE FUNCTION public.memcut_jwt_sub()
RETURNS UUID
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_jwt JSONB := auth.jwt();
  v_sub TEXT;
  v_aud TEXT;
BEGIN
  IF v_jwt IS NULL THEN
    RETURN NULL;
  END IF;
  v_aud := COALESCE(v_jwt ->> 'aud', '');
  IF v_aud <> '' AND v_aud NOT IN ('memcut-web', 'https://api.memcut.com', 'authenticated') THEN
    RETURN NULL;
  END IF;
  v_sub := v_jwt ->> 'sub';
  IF v_sub IS NULL OR v_sub !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN NULL;
  END IF;
  RETURN v_sub::UUID;
END;
$$;

REVOKE ALL ON FUNCTION public.memcut_jwt_sub() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.memcut_jwt_sub() TO anon, authenticated, service_role;

-- 2. C-2 & C-4: Lock down public.profiles (owner-only SELECT, strip legacy plaintext BYOK API keys, lock role column)
DO $$
DECLARE
  pol RECORD;
BEGIN
  IF to_regclass('public.profiles') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'settings'
    ) THEN
      UPDATE public.profiles
      SET settings = settings - 'custom_api_key' - 'deepgram_api_key'
      WHERE settings IS NOT NULL
        AND (settings ? 'custom_api_key' OR settings ? 'deepgram_api_key');
    END IF;

    -- Drop ALL legacy policies (including "Memcut profiles public select" from 002)
    FOR pol IN
      SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'profiles'
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.profiles', pol.policyname);
    END LOOP;

    ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.profiles FORCE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.profiles FROM anon;

    CREATE POLICY "Memcut profiles select"
      ON public.profiles FOR SELECT TO authenticated
      USING ((SELECT public.memcut_jwt_sub())::TEXT = id::TEXT);

    CREATE POLICY "Memcut profiles insert"
      ON public.profiles FOR INSERT TO authenticated
      WITH CHECK ((SELECT public.memcut_jwt_sub())::TEXT = id::TEXT);

    CREATE POLICY "Memcut profiles update"
      ON public.profiles FOR UPDATE TO authenticated
      USING ((SELECT public.memcut_jwt_sub())::TEXT = id::TEXT)
      WITH CHECK ((SELECT public.memcut_jwt_sub())::TEXT = id::TEXT);

    CREATE POLICY "Memcut profiles delete"
      ON public.profiles FOR DELETE TO authenticated
      USING ((SELECT public.memcut_jwt_sub())::TEXT = id::TEXT);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.guard_memcut_profiles_role()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_role TEXT := COALESCE(current_setting('request.jwt.claim.role', true), '');
  v_old_json JSONB := to_jsonb(OLD);
  v_new_json JSONB := to_jsonb(NEW);
BEGIN
  IF v_role = 'service_role' OR current_user IN ('postgres', 'supabase_admin', 'service_role') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF (v_new_json ? 'role') AND COALESCE(v_new_json ->> 'role', 'user') IS DISTINCT FROM 'user' THEN
      RAISE EXCEPTION 'profiles.role cannot be elevated by client';
    END IF;
    RETURN NEW;
  END IF;
  IF (v_new_json ? 'role') AND (v_new_json ->> 'role') IS DISTINCT FROM (v_old_json ->> 'role') THEN
    RAISE EXCEPTION 'profiles.role cannot be modified by client';
  END IF;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.profiles') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_guard_memcut_profiles_role ON public.profiles;
    CREATE TRIGGER trg_guard_memcut_profiles_role
      BEFORE INSERT OR UPDATE ON public.profiles
      FOR EACH ROW
      EXECUTE FUNCTION public.guard_memcut_profiles_role();
  END IF;
END $$;

-- Safe narrow username lookup RPC for Friends feature (exposes only id, username, avatar_url)
CREATE OR REPLACE FUNCTION public.search_memcut_public_profiles(p_query TEXT)
RETURNS TABLE (id TEXT, username TEXT, avatar_url TEXT)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_caller UUID := public.memcut_jwt_sub();
  v_clean TEXT := trim(COALESCE(p_query, ''));
BEGIN
  IF v_caller IS NULL OR length(v_clean) < 2 THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT p.id::TEXT, p.username::TEXT, p.avatar_url::TEXT
  FROM public.profiles p
  WHERE p.username ILIKE ('%' || replace(replace(v_clean, '%', ''), '_', '') || '%')
  LIMIT 20;
END;
$$;

REVOKE ALL ON FUNCTION public.search_memcut_public_profiles(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.search_memcut_public_profiles(TEXT) TO authenticated, service_role;

-- 3. C-1: Fix shared_stories RLS so private & unlisted stories are NEVER leaked to anon/public table scans
DO $$
DECLARE
  pol RECORD;
BEGIN
  IF to_regclass('public.shared_stories') IS NOT NULL THEN
    FOR pol IN
      SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'shared_stories'
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.shared_stories', pol.policyname);
    END LOOP;

    ALTER TABLE public.shared_stories ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.shared_stories FORCE ROW LEVEL SECURITY;

    CREATE POLICY "Memcut shared_stories select"
      ON public.shared_stories FOR SELECT
      USING (
        (SELECT public.memcut_jwt_sub())::TEXT = user_id::TEXT
        OR (visibility = 'public' AND COALESCE(is_public, false) = true)
      );

    CREATE POLICY "Memcut shared_stories insert"
      ON public.shared_stories FOR INSERT TO authenticated
      WITH CHECK ((SELECT public.memcut_jwt_sub())::TEXT = user_id::TEXT);

    CREATE POLICY "Memcut shared_stories update"
      ON public.shared_stories FOR UPDATE TO authenticated
      USING ((SELECT public.memcut_jwt_sub())::TEXT = user_id::TEXT)
      WITH CHECK ((SELECT public.memcut_jwt_sub())::TEXT = user_id::TEXT);

    CREATE POLICY "Memcut shared_stories delete"
      ON public.shared_stories FOR DELETE TO authenticated
      USING ((SELECT public.memcut_jwt_sub())::TEXT = user_id::TEXT);

    -- Exact-slug lookup RPC for unlisted/public shared story pages (prevents bulk slug enumeration)
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.get_shared_story_by_slug(p_slug TEXT)
      RETURNS SETOF public.shared_stories
      LANGUAGE plpgsql
      STABLE
      SECURITY DEFINER
      SET search_path = pg_catalog, public
      AS $body$
      BEGIN
        IF p_slug IS NULL OR length(trim(p_slug)) < 3 THEN
          RETURN;
        END IF;
        RETURN QUERY
        SELECT *
        FROM public.shared_stories s
        WHERE s.slug = trim(p_slug)
          AND COALESCE(s.is_public, false) = true
          AND s.visibility IN ('public', 'unlisted')
        LIMIT 1;
      END;
      $body$;
    $fn$;

    REVOKE ALL ON FUNCTION public.get_shared_story_by_slug(TEXT) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION public.get_shared_story_by_slug(TEXT) TO anon, authenticated, service_role;
  END IF;
END $$;

-- 4. Tighten remaining owner tables with FORCE ROW LEVEL SECURITY & revoke anon access
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['journal_clips', 'journal_settings', 'journal_day_orders']
  LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', t);
    END IF;
  END LOOP;
END $$;

-- 5. C-3: Remove public SELECT enumeration on storage.objects (prevents anon listing private video clips)
DO $$
BEGIN
  BEGIN
    DROP POLICY IF EXISTS "Public Access for recordings" ON storage.objects;
    DROP POLICY IF EXISTS "Memcut storage owner select" ON storage.objects;

    CREATE POLICY "Memcut storage owner select"
      ON storage.objects FOR SELECT TO authenticated
      USING (
        bucket_id IN ('recordings', 'idea-images', 'idea-videos')
        AND (storage.foldername(name))[1] = (SELECT public.memcut_jwt_sub())::TEXT
      );
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'Skipped storage.objects update due to insufficient_privilege; drop "Public Access for recordings" via Supabase Storage Dashboard.';
  END;
END $$;

COMMIT;
