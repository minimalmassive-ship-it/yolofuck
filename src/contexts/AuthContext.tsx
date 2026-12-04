/**
 * AuthContext.tsx — yolofuck
 * 
 * Supabase authentication and user profile management for yolofuck Journal.
 * Strictly NO purple/pink colors.
 */

import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { User } from '@supabase/supabase-js';
import { supabase } from '../lib/supabase';
import {
    fetchPlasticinUserInfo,
    getValidPlasticinOidcToken,
    revokePlasticinOidcSession,
    subscribePlasticinSessionSync,
} from '../lib/plasticinSso';
import {
    PlatformPlasticinOrgId,
    PrimaryPlasticinOrgId,
    fetchPlasticinOrganizationsResult,
  getPlasticinAuthHeaders,
    isAbortError,
    isSameOrgEntity,
    resolveCanonicalPlasticinOrgId,
    sanitizeOrgDescription,
    sanitizeOrgName,
    subscribeToEcosystemOrgSync,
    type PlasticinDirectoryOrg,
} from '../lib/ecosystemOrgSync';

export type OrganizationItem = PlasticinDirectoryOrg;

export interface Profile {
    id: string;
    username: string;
    role: 'user' | 'admin';
    avatar_url?: string;
    bio?: string;
    website?: string;
    location?: string;
    full_name?: string;
    display_name?: string;
    settings?: Record<string, any>;
    created_at?: string;
    updated_at?: string;
}

export interface AuthModalPrefill {
    identifier?: string;
    step?: 'email' | 'otp' | 'profile' | 'security_review' | 'password_fallback';
}

interface AuthContextType {
    user: User | null;
    profile: Profile | null;
    isAdmin: boolean;
    emailConfirmed: boolean;
    needsUsername: boolean;
    loading: boolean;
    authModalOpen: boolean;
    authModalMode: 'signin' | 'signup';
    authModalPrefill?: AuthModalPrefill | null;
    openAuthModal: (mode?: 'signin' | 'signup', prefill?: AuthModalPrefill) => void;
    closeAuthModal: () => void;
    showWelcomeModal: boolean;
    dismissWelcome: () => void;
    showPasswordResetModal: boolean;
    closePasswordResetModal: () => void;
    signOut: () => Promise<void>;
    refreshProfile: () => Promise<void>;
    organizations: OrganizationItem[];
    activeOrganization: OrganizationItem | null;
    setActiveOrganization: (org: OrganizationItem | null) => void;
    updateOrganizationInState: (orgId: string, name: string, description?: string) => void;
    refreshOrganizations: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [user, setUser] = useState<User | null>(null);
    const [profile, setProfile] = useState<Profile | null>(null);
    const [loading, setLoading] = useState(true);
    const [authModalOpen, setAuthModalOpen] = useState(false);
    const [authModalMode, setAuthModalMode] = useState<'signin' | 'signup'>('signin');
    const [authModalPrefill, setAuthModalPrefill] = useState<AuthModalPrefill | null>(null);
    const [showWelcomeModal, setShowWelcomeModal] = useState(false);
    const [showPasswordResetModal, setShowPasswordResetModal] = useState(false);
    const [organizations, setOrganizations] = useState<OrganizationItem[]>(() => {
        if (typeof window === 'undefined') return [];
        try {
            const cached = localStorage.getItem('memcut_organizations');
            if (cached) {
                const parsed = JSON.parse(cached);
                if (Array.isArray(parsed)) return parsed;
            }
        } catch {}
        return [];
    });
    const [activeOrganization, setActiveOrganizationState] = useState<OrganizationItem | null>(() => {
        if (typeof window === 'undefined') return null;
        try {
            const cached = localStorage.getItem('memcut_organizations');
            const savedId = localStorage.getItem('memcut_active_org_id');
            if (cached) {
                const parsed = JSON.parse(cached) as OrganizationItem[];
                if (Array.isArray(parsed) && parsed.length > 0) {
                    if (savedId && savedId !== 'personal') {
                        const match = parsed.find((o) => isSameOrgEntity(o.id, savedId));
                        if (match) return match;
                    }
                    return (
                        parsed.find((o) => o.isPersonal || o.is_personal || String(o.id).startsWith('org_user_')) ||
                        parsed[0]
                    );
                }
            }
        } catch {}
        return null;
    });
    const mounted = useRef(true);

    const setActiveOrganization = useCallback((org: OrganizationItem | null) => {
        const normalized = org ? { ...org, id: resolveCanonicalPlasticinOrgId(org.id) } : null;
        setActiveOrganizationState(normalized);
        try {
            if (normalized) {
                localStorage.setItem('memcut_active_org_id', normalized.id);
            } else {
                localStorage.setItem('memcut_active_org_id', 'personal');
            }
        } catch {}
    }, []);

    const updateOrganizationInState = useCallback((orgId: string, name: string, description?: string) => {
        const canonicalId = resolveCanonicalPlasticinOrgId(orgId);
        const cleanName = sanitizeOrgName(name, '');
        if (!cleanName) return;
        if (canonicalId !== PlatformPlasticinOrgId && cleanName === 'Plasticin') return;
        const cleanDesc = description !== undefined ? sanitizeOrgDescription(description) : undefined;

        setOrganizations((prev) => {
            const next = prev.map((org) =>
                isSameOrgEntity(org.id, canonicalId)
                    ? {
                        ...org,
                        id: canonicalId,
                        name: cleanName,
                        ...(cleanDesc !== undefined ? { description: cleanDesc } : {}),
                    }
                    : org
            );
            try {
                localStorage.setItem('memcut_organizations', JSON.stringify(next));
            } catch {}
            return next;
        });

        setActiveOrganizationState((prev) => {
            if (!prev || !isSameOrgEntity(prev.id, canonicalId)) return prev;
            return {
                ...prev,
                id: canonicalId,
                name: cleanName,
                ...(cleanDesc !== undefined ? { description: cleanDesc } : {}),
            };
        });
    }, []);

    const refreshOrgsInFlightRef = useRef<Promise<void> | null>(null);
    const refreshOrganizations = useCallback(async () => {
        if (refreshOrgsInFlightRef.current) return refreshOrgsInFlightRef.current;
        const run = (async () => {
            const headers = await getPlasticinAuthHeaders(false);
            if (!headers['Authorization']) return;
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 10000);
            try {
                const { ok, organizations: initialList } = await fetchPlasticinOrganizationsResult(ctrl.signal);
                if (!mounted.current || !ok) return;
                let list = initialList;
                const hasPersonalOrg = list.some(
                    (o) => o.isPersonal || o.is_personal || String(o.id).startsWith('org_user_')
                );
                if (!hasPersonalOrg) {
                    try {
                        const headers = await getPlasticinAuthHeaders(true);
                        if (headers['Authorization']) {
                            const syncRes = await fetch('https://plasticin.com/api/directory/sync', {
                                method: 'POST',
                                headers,
                                credentials: 'omit',
                                signal: ctrl.signal,
                                body: JSON.stringify({ action: 'sync_personal_org' }),
                            });
                            if (syncRes.ok) {
                                const refreshed = await fetchPlasticinOrganizationsResult(ctrl.signal);
                                if (refreshed.ok && refreshed.organizations.length > 0) {
                                    list = refreshed.organizations;
                                }
                            }
                        }
                    } catch {
                        // Non-fatal fallback
                    }
                }
                if (!mounted.current || list.length === 0) {
                    return;
                }
                setOrganizations(list);
                try {
                    localStorage.setItem('memcut_organizations', JSON.stringify(list));
                } catch {}
                setActiveOrganizationState((prev) => {
                    const savedId = localStorage.getItem('memcut_active_org_id');
                    if (prev) {
                        const existing = list.find((o) => isSameOrgEntity(o.id, prev.id));
                        if (existing) return existing;
                    }
                    if (savedId && savedId !== 'personal') {
                        const matched = list.find((o) => isSameOrgEntity(o.id, savedId));
                        if (matched) return matched;
                    }
                    const personalOrg =
                        list.find((o) => o.isPersonal || o.is_personal || String(o.id).startsWith('org_user_')) ||
                        list[0] ||
                        null;
                    if (personalOrg) {
                        try {
                            localStorage.setItem('memcut_active_org_id', personalOrg.id);
                        } catch {}
                    }
                    return personalOrg;
                });
            } catch (err) {
                if (!isAbortError(err)) {
                    console.warn('[Auth] Organization boot sync warning:', err);
                }
            } finally {
                clearTimeout(timer);
                refreshOrgsInFlightRef.current = null;
            }
        })();
        refreshOrgsInFlightRef.current = run;
        return run;
    }, []);

    // Ecosystem Realtime Channel (sync triggers only after auth session resolves)
    useEffect(() => {
        const unsubscribe = subscribeToEcosystemOrgSync({
            onOrganizationUpdated: ({ id, name, description }) => {
                updateOrganizationInState(id, name, description);
            },
            onTeamsUpdated: () => {
                refreshOrganizations();
            },
        });
        return () => {
            unsubscribe();
        };
    }, [refreshOrganizations, updateOrganizationInState]);

    useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);

    // Check URL hash for modal opening on mount
    useEffect(() => {
        if (typeof window === 'undefined') return;
        const hash = window.location.hash.toLowerCase();
        if (hash === '#signup' || hash === '#register' || hash === '#join') {
            setAuthModalMode('signup');
            setAuthModalOpen(true);
        } else if (hash === '#signin' || hash === '#login') {
            setAuthModalMode('signin');
            setAuthModalOpen(true);
        }
    }, []);

    const openAuthModal = useCallback((mode: 'signin' | 'signup' = 'signin', prefill?: AuthModalPrefill) => {
        setAuthModalMode(mode);
        setAuthModalPrefill(prefill || null);
        setAuthModalOpen(true);
    }, []);

    const closeAuthModal = useCallback(() => {
        setAuthModalOpen(false);
        setAuthModalPrefill(null);
        if (typeof window !== 'undefined' && window.location.hash) {
            const h = window.location.hash.toLowerCase();
            if (h === '#login' || h === '#signin' || h === '#signup' || h === '#register' || h === '#join') {
                try {
                    window.history.replaceState(null, '', window.location.pathname + window.location.search);
                } catch {}
            }
        }
    }, []);

    const fetchProfile = useCallback(async (userId: string): Promise<Profile | null> => {
        try {
            let resolvedRole: 'user' | 'admin' = 'user';
            const userInfo = await fetchPlasticinUserInfo();

            if (userInfo && userInfo.sub === userId) {
                const allowedAdminRoles = new Set([
                    'founder',
                    'global_admin',
                    'platform_admin',
                    'platform_engineer',
                    'superadmin',
                    'admin',
                ]);
                if (typeof userInfo.system_role === 'string' && allowedAdminRoles.has(userInfo.system_role.toLowerCase())) {
                    resolvedRole = 'admin';
                }
                const cleanUser = (userInfo.preferred_username || userInfo.email.split('@')[0] || 'user').replace(/^@+/, '');
                const avatar = userInfo.picture || userInfo.avatar_url || 'https://plasticin.com/default-avatar.png';
                return {
                    id: userInfo.sub,
                    username: `@${cleanUser}`,
                    display_name: userInfo.name || cleanUser,
                    full_name: userInfo.name || cleanUser,
                    avatar_url: avatar,
                    role: resolvedRole,
                };
            }

            // Fallback to Memcut DB profiles table (never trust local profiles.role for admin privilege)
            const { data: localProfile } = await supabase
                .from('profiles')
                .select('*')
                .eq('id', userId)
                .maybeSingle();

            if (localProfile) {
                return { ...(localProfile as Profile), role: 'user' };
            }

            return null;
        } catch {
            return null;
        }
    }, []);

    const refreshProfile = useCallback(async () => {
        if (!user) return;
        const profileData = await fetchProfile(user.id);
        if (mounted.current && profileData) {
            setProfile(profileData);
        }
    }, [user, fetchProfile]);

    useEffect(() => {
        let isActive = true;

        const hydrateOidcSession = async () => {
            if (!isActive || typeof window === 'undefined') return;

            let currentUser: User | null = null;
            const oidcToken = await getValidPlasticinOidcToken();
            if (oidcToken) {
                const info = await fetchPlasticinUserInfo(oidcToken);
                const cachedRaw = localStorage.getItem('plasticin_sso_user');
                let cachedClaims: Record<string, any> | null = null;
                if (cachedRaw) {
                    try {
                        cachedClaims = JSON.parse(cachedRaw);
                    } catch {}
                }
                const claims = info || cachedClaims;
                if (claims?.sub && claims?.email) {
                    const preferredUser = claims.preferred_username || claims.name || claims.email.split('@')[0];
                    currentUser = {
                        id: claims.sub,
                        email: claims.email,
                        app_metadata: { provider: 'plasticin' },
                        user_metadata: {
                            user_name: preferredUser,
                            username: preferredUser,
                            full_name: claims.name || preferredUser,
                            avatar_url: claims.picture || claims.avatar_url || 'https://plasticin.com/default-avatar.png',
                        },
                        aud: 'authenticated',
                        created_at: new Date().toISOString(),
                    } as unknown as User;
                }
            }

            if (!isActive) return;

            if (currentUser) {
                setUser(currentUser);

                let profileData = await fetchProfile(currentUser.id);

                if (!profileData && isActive) {
                    try {
                        const rawName = currentUser.user_metadata?.user_name ||
                            currentUser.user_metadata?.username ||
                            currentUser.user_metadata?.full_name ||
                            currentUser.email?.split('@')[0] ||
                            'plasticin';
                        const cleanUser = rawName.toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 15) || 'user';
                        const cleanHandle = `@${cleanUser}`;
                        const displayName = currentUser.user_metadata?.full_name || cleanUser;
                        const avatarUrl =
                            currentUser.user_metadata?.avatar_url ||
                            currentUser.user_metadata?.picture ||
                            'https://plasticin.com/default-avatar.png';

                        const profilePayload = {
                            id: currentUser.id,
                            username: cleanHandle,
                            role: 'user',
                            avatar_url: avatarUrl,
                            display_name: displayName,
                            full_name: displayName,
                            created_at: new Date().toISOString()
                        };

                        profileData = profilePayload as Profile;

                        try {
                            if (oidcToken) {
                                await supabase.from('profiles').upsert(profilePayload);
                            }
                        } catch {}
                    } catch (pErr) {
                        console.warn('[Auth] Auto profile catch:', pErr);
                    }
                } else if (profileData && oidcToken) {
                    try {
                        await supabase
                            .from('profiles')
                            .upsert({
                                id: currentUser.id,
                                username: profileData.username,
                                role: profileData.role || 'user',
                                avatar_url: profileData.avatar_url,
                                updated_at: new Date().toISOString()
                            });
                    } catch {}
                }

                if (isActive && profileData) {
                    setProfile(profileData);
                }

                refreshOrganizations();

                try {
                    localStorage.setItem('memcut_local_owner_id', currentUser.id);
                } catch {}
            } else {
                setUser(null);
                setProfile(null);
            }

            if (isActive) setLoading(false);
        };

        hydrateOidcSession();

        const unsubscribeSessionSync = subscribePlasticinSessionSync(() => {
            if (isActive) {
                hydrateOidcSession();
            }
        });

        return () => {
            isActive = false;
            unsubscribeSessionSync();
        };
    }, [fetchProfile]);

    // Live avatar refresh when returning to tab (throttled to 30s)
    useEffect(() => {
        if (typeof document === 'undefined' || !user) return;
        let lastCheckedAt = Date.now();
        const onVisibility = async () => {
            if (document.visibilityState !== 'visible') return;
            const now = Date.now();
            if (now - lastCheckedAt < 30_000) return;
            lastCheckedAt = now;
            try {
                const info = await fetchPlasticinUserInfo();
                if (!info) return;
                const freshPicture = typeof info?.picture === 'string' && info.picture.trim() && !info.picture.startsWith('data:')
                    ? info.picture.trim()
                    : (typeof info?.avatar_url === 'string' && info.avatar_url.trim() && !info.avatar_url.startsWith('data:')
                        ? info.avatar_url.trim()
                        : null);
                if (freshPicture && mounted.current) {
                    setProfile((prev) => (prev ? { ...prev, avatar_url: freshPicture } : prev));
                    setUser((prev) =>
                        prev
                            ? ({
                                  ...prev,
                                  user_metadata: {
                                      ...prev.user_metadata,
                                      avatar_url: freshPicture,
                                      picture: freshPicture,
                                  },
                              } as User)
                            : prev
                    );
                }
            } catch {
                // Non-blocking background refresh
            }
        };
        document.addEventListener('visibilitychange', onVisibility);
        return () => document.removeEventListener('visibilitychange', onVisibility);
    }, [user]);

    const signOut = useCallback(async () => {
        let sloRedirectUrl: string | null = null;
        try {
            sloRedirectUrl = await revokePlasticinOidcSession({ redirect: false });
        } catch (e) {
            console.error('[Auth] Error signing out:', e);
        }
        try {
            sessionStorage.clear();
        } catch {}
        setOrganizations([]);
        setActiveOrganizationState(null);
        setUser(null);
        setProfile(null);
        if (typeof window !== 'undefined') {
            window.location.href = sloRedirectUrl || '/';
        }
    }, []);

    const dismissWelcome = useCallback(() => setShowWelcomeModal(false), []);
    const closePasswordResetModal = useCallback(() => setShowPasswordResetModal(false), []);

    const value = useMemo(() => ({
        user,
        profile,
        isAdmin: profile?.role === 'admin',
        emailConfirmed: true,
        needsUsername: false,
        loading,
        authModalOpen,
        authModalMode,
        authModalPrefill,
        openAuthModal,
        closeAuthModal,
        showWelcomeModal,
        dismissWelcome,
        showPasswordResetModal,
        closePasswordResetModal,
        signOut,
        refreshProfile,
        organizations,
        activeOrganization,
        setActiveOrganization,
        updateOrganizationInState,
        refreshOrganizations,
    }), [user, profile, loading, authModalOpen, authModalMode, authModalPrefill, openAuthModal, closeAuthModal, showWelcomeModal, dismissWelcome, showPasswordResetModal, closePasswordResetModal, signOut, refreshProfile, organizations, activeOrganization, setActiveOrganization, updateOrganizationInState, refreshOrganizations]);

    return (
        <AuthContext.Provider value={value}>
            {children}
        </AuthContext.Provider>
    );
};

export const useAuth = () => {
    const context = useContext(AuthContext);
    if (!context) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
};

