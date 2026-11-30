/**
 * supabase.ts — Memcut
 *
 * Plasticin Ecosystem Architecture:
 * 1. Central Plasticin Master Auth (igrxuwvlnpthvrbfhlpu):
 *    - The single place of truth for accounts across the entire ecosystem.
 *    - auth.users, public.plasticin_users, Google OAuth, WebAuthn Passkeys.
 * 2. Dedicated Memcut Data & Media Supabase (ngzffnpyrqpjxuxkjvnl):
 *    - Stores journal_clips, journal_entries, shared_stories, and media storage buckets.
 */

import { createClient } from '@supabase/supabase-js';
import { getValidPlasticinOidcToken } from './plasticinSso';

// ── Dedicated Memcut Data & Media Supabase (ngzffnpyrqpjxuxkjvnl) ───────────
const DEFAULT_DATA_URL = 'https://ngzffnpyrqpjxuxkjvnl.supabase.co';
const DEFAULT_DATA_ANON_KEY = 'sb_publishable_OTOXvTGJejxfXyClIEPjmg_vmx6tjy_';

export const dataSupabaseUrl = import.meta.env.VITE_SUPABASE_URL || DEFAULT_DATA_URL;
export const dataSupabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY || DEFAULT_DATA_ANON_KEY;

// Primary client for Memcut data tables & storage buckets authenticated via Plasticin OIDC Third-Party Auth
export const supabase = createClient(
    dataSupabaseUrl,
    dataSupabaseAnonKey,
    {
        accessToken: getValidPlasticinOidcToken,
    }
);

export const supabaseData = supabase;

// ── Legacy Historical Journal Read Client (Ideanite PROD, read-only OIDC) ──
export const ARCHIMANTIS_PROD_URL = 'https://gauzjywsrqvhrjtbjuap.supabase.co';
export const ARCHIMANTIS_PROD_ANON_KEY = 'sb_publishable_QtPeDBNfIkdfpu9sk8EiJQ_4Iq84UWu';

export const supabaseProdAuth = createClient(
    ARCHIMANTIS_PROD_URL,
    ARCHIMANTIS_PROD_ANON_KEY,
    {
        accessToken: getValidPlasticinOidcToken,
    }
);
export const supabasePublic = createClient(
    dataSupabaseUrl,
    dataSupabaseAnonKey,
    {
        auth: {
            persistSession: false,
            autoRefreshToken: false,
            detectSessionInUrl: false,
            storageKey: 'memcut.public.auth.token',
        }
    }
);






