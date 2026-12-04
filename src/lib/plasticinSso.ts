/**
 * plasticinSso.ts — Memcut
 * Unified OAuth 2.1 BFF Client for Central Plasticin ID (https://plasticin.com).
 * Tokens and PKCE flows live strictly in HttpOnly server cookies; only short-lived access tokens exist in memory.
 */

export interface PlasticinSsoInitOptions {
    email?: string;
    mode?: 'signin' | 'signup';
    prompt?: 'none' | 'login' | 'consent' | 'select_account';
    redirectUri?: string;
    next?: string;
}

export interface PlasticinUserClaims {
    sub: string;
    email: string;
    email_verified?: boolean;
    name?: string;
    preferred_username?: string;
    picture?: string;
    avatar_url?: string;
    system_role?: string | null;
}

export interface PlasticinTokenResponse {
    access_token: string;
    token_type: string;
    expires_in: number;
    id_token: string;
    refresh_token?: string;
    scope: string;
}

const PLASTICIN_BASE_URL = 'https://plasticin.com';
const MEMCUT_AUTH_BROADCAST_CHANNEL = 'memcut-oidc-auth';
const ALLOWED_PLASTICIN_ISSUERS = new Set(['https://plasticin.com', 'https://id.plasticin.com']);
const ALLOWED_MEMCUT_AUDIENCES = new Set(['memcut-web', 'https://api.memcut.com']);

let inMemoryAccessToken: string | null = null;
let inMemoryUserClaims: PlasticinUserClaims | null = null;
let inFlightSessionSync: Promise<string | null> | null = null;

function readLegacyStoredValue(key: string): string | null {
    if (typeof window === 'undefined') return null;
    try {
        return sessionStorage.getItem(key) || localStorage.getItem(key);
    } catch {
        return null;
    }
}

function purgeLegacyClientTokens(): void {
    if (typeof window === 'undefined') return;
    const legacyTokenKeys = [
        'plasticin_oidc_access_token',
        'plasticin_oidc_refresh_token',
        'plasticin_sso_state',
        'plasticin_sso_nonce',
        'plasticin_sso_verifier',
        'plasticin_sso_redirect_uri',
        'plasticin-auth-token',
        'memcut-auth-token',
        'yolofuck-auth-token',
    ];
    for (const key of legacyTokenKeys) {
        try { sessionStorage.removeItem(key); } catch {}
        try { localStorage.removeItem(key); } catch {}
    }
    for (const storage of [sessionStorage, localStorage]) {
        try {
            Object.keys(storage)
                .filter((k) => k.startsWith('plasticin_flow_'))
                .forEach((k) => storage.removeItem(k));
        } catch {}
    }
}

export function clearPlasticinOidcSession(): void {
    inMemoryAccessToken = null;
    inMemoryUserClaims = null;
    if (typeof window === 'undefined') return;

    purgeLegacyClientTokens();
    const keys = [
        'plasticin_sso_user',
        'plasticin_last_account',
        'memcut_local_owner_id',
        'yolofuck_local_owner_id',
        'memcut_organizations',
        'memcut_active_org_id',
        'memcut_active_org_name',
        'plasticin_active_org_id',
        'plasticin_active_org_name',
        'memcut_active_workspace_id',
        'memcut_active_workspace_name',
        'memcut_friends_list',
        'yolofuck_friends_list',
    ];
    for (const k of keys) {
        try { sessionStorage.removeItem(k); } catch {}
        try { localStorage.removeItem(k); } catch {}
    }
    try {
        window.dispatchEvent(new Event('plasticin_oidc_session_changed'));
    } catch {}
}

function parseJwtHeaderAlg(jwt: string): string | null {
    const parts = jwt.split('.');
    if (parts.length !== 3) return null;
    try {
        let base64 = parts[0].replace(/-/g, '+').replace(/_/g, '/');
        while (base64.length % 4) base64 += '=';
        const header = JSON.parse(atob(base64)) as { alg?: string };
        return typeof header?.alg === 'string' ? header.alg : null;
    } catch {
        return null;
    }
}

function parseJwtPayload<T>(jwt: string): T {
    const parts = jwt.split('.');
    if (parts.length !== 3) {
        throw new Error('Invalid JWT format');
    }
    let base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) {
        base64 += '=';
    }
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

function isTokenUsableForThirdPartyAuth(token: string | null, leewaySeconds = 60): token is string {
    if (!token || typeof token !== 'string') return false;
    const trimmed = token.trim();
    if (parseJwtHeaderAlg(trimmed) !== 'ES256') return false;
    try {
        const claims = parseJwtPayload<{
            iss?: string;
            aud?: string | string[];
            exp?: number;
            nbf?: number;
            sub?: string;
            typ?: string;
        }>(trimmed);
        const now = Math.floor(Date.now() / 1000);
        if (!claims?.sub || typeof claims.sub !== 'string') return false;
        if (!claims.iss || !ALLOWED_PLASTICIN_ISSUERS.has(claims.iss)) return false;
        if (claims.typ === 'id+jwt' || claims.typ === 'ecosystem_refresh' || claims.typ === 'pkce_code') {
            return false;
        }
        const audList = Array.isArray(claims.aud)
            ? claims.aud
            : typeof claims.aud === 'string'
            ? [claims.aud]
            : [];
        if (audList.length > 0 && !audList.some((a) => ALLOWED_MEMCUT_AUDIENCES.has(a))) {
            return false;
        }
        if (typeof claims.nbf === 'number' && claims.nbf > now + 60) return false;
        return typeof claims.exp === 'number' && claims.exp > now + leewaySeconds;
    } catch {
        return false;
    }
}

function persistDisplaySessionHints(user: PlasticinUserClaims): void {
    inMemoryUserClaims = user;
    if (typeof window === 'undefined') return;
    try {
        localStorage.setItem('plasticin_sso_user', JSON.stringify(user));
        const cleanUser = (user.preferred_username || user.email.split('@')[0] || 'user').replace(/^@+/, '');
        localStorage.setItem(
            'plasticin_last_account',
            JSON.stringify({
                username: `@${cleanUser}`,
                cleanUsername: cleanUser,
                email: user.email.toLowerCase(),
                displayName: user.name || cleanUser,
                avatarUrl: user.picture || user.avatar_url || 'https://plasticin.com/default-avatar.png',
                hasPassword: true,
            })
        );
        localStorage.setItem('memcut_local_owner_id', user.sub);
    } catch {}
}

function broadcastAuthEvent(type: 'SIGNED_IN' | 'SIGNED_OUT'): void {
    if (typeof window === 'undefined') return;
    try {
        if (typeof BroadcastChannel !== 'undefined') {
            const bc = new BroadcastChannel(MEMCUT_AUTH_BROADCAST_CHANNEL);
            bc.postMessage({ type });
            bc.close();
        }
    } catch {}
}

/**
 * Synchronizes the in-memory ES256 access token from the server HttpOnly session cookie,
 * performing a transparent one-time migration for any pre-BFF legacy refresh token in localStorage.
 */
let initialSloChecked = false;

export async function syncPlasticinSessionFromServer(forceServerCheck = false, checkSlo = false): Promise<string | null> {
    if (typeof window === 'undefined') return null;

    const mustVerifySlo = checkSlo || !initialSloChecked;
    if (!forceServerCheck && !mustVerifySlo && isTokenUsableForThirdPartyAuth(inMemoryAccessToken, 60)) {
        return inMemoryAccessToken.trim();
    }

    if (inFlightSessionSync && !forceServerCheck && !checkSlo) {
        return inFlightSessionSync;
    }

    const executeSync = async (): Promise<string | null> => {
        if (!forceServerCheck && !mustVerifySlo && isTokenUsableForThirdPartyAuth(inMemoryAccessToken, 60)) {
            return inMemoryAccessToken.trim();
        }
        initialSloChecked = true;

        const prevSub = inMemoryUserClaims?.sub || null;
        try {
            const endpoint = forceServerCheck
                ? '/api/auth/me?force_refresh=1'
                : mustVerifySlo
                ? '/api/auth/me?check_slo=1'
                : '/api/auth/me';
            const res = await fetch(endpoint, {
                method: 'GET',
                credentials: 'include',
                cache: 'no-store',
            });

            if (res.ok) {
                const body = (await res.json()) as {
                    authenticated?: boolean;
                    accessToken?: string;
                    user?: PlasticinUserClaims | null;
                };
                if (body.authenticated && isTokenUsableForThirdPartyAuth(body.accessToken ?? null, 5)) {
                    const fresh = body.accessToken!.trim();
                    inMemoryAccessToken = fresh;
                    purgeLegacyClientTokens();
                    if (body.user?.sub && body.user?.email) {
                        persistDisplaySessionHints(body.user);
                    }
                    if (body.user?.sub && body.user.sub !== prevSub) {
                        try {
                            window.dispatchEvent(new Event('plasticin_oidc_session_changed'));
                        } catch {}
                    }
                    return fresh;
                }
            }

            // One-time seamless migration if browser still holds a pre-BFF legacy refresh token
            const legacyRefresh = readLegacyStoredValue('plasticin_oidc_refresh_token')?.trim();
            if (legacyRefresh && legacyRefresh.startsWith('plst_rt_')) {
                const migRes = await fetch('/api/auth/me', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'include',
                    cache: 'no-store',
                    body: JSON.stringify({ legacyRefreshToken: legacyRefresh }),
                });
                purgeLegacyClientTokens();
                if (migRes.ok) {
                    const migBody = (await migRes.json()) as {
                        authenticated?: boolean;
                        accessToken?: string;
                        user?: PlasticinUserClaims | null;
                    };
                    if (migBody.authenticated && isTokenUsableForThirdPartyAuth(migBody.accessToken ?? null, 5)) {
                        const fresh = migBody.accessToken!.trim();
                        inMemoryAccessToken = fresh;
                        if (migBody.user?.sub && migBody.user?.email) {
                            persistDisplaySessionHints(migBody.user);
                        }
                        window.dispatchEvent(new Event('plasticin_oidc_session_changed'));
                        return fresh;
                    }
                }
            } else {
                purgeLegacyClientTokens();
            }

            inMemoryAccessToken = null;
            inMemoryUserClaims = null;
            if (prevSub) {
                clearPlasticinOidcSession();
            }
            return null;
        } catch {
            if (isTokenUsableForThirdPartyAuth(inMemoryAccessToken, 5)) {
                return inMemoryAccessToken.trim();
            }
            return null;
        }
    };

    inFlightSessionSync = (async () => {
        const navLocks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
        if (navLocks && typeof navLocks.request === 'function') {
            return navLocks.request('memcut_oidc_refresh', () => executeSync());
        }
        return executeSync();
    })().finally(() => {
        inFlightSessionSync = null;
    });

    return inFlightSessionSync;
}

export async function getValidPlasticinOidcToken(): Promise<string | null> {
    return syncPlasticinSessionFromServer(false);
}

export async function fetchPlasticinUserInfo(explicitToken?: string | null): Promise<PlasticinUserClaims | null> {
    const token = explicitToken || (await getValidPlasticinOidcToken());
    if (!token) return null;
    try {
        const res = await fetch(`${PLASTICIN_BASE_URL}/api/oauth/userinfo`, {
            headers: { Authorization: `Bearer ${token}` },
            credentials: 'omit',
            cache: 'no-store',
        });
        if (!res.ok) return inMemoryUserClaims;
        const info = (await res.json()) as Partial<PlasticinUserClaims>;
        if (!info?.sub || !info?.email) return inMemoryUserClaims;
        const merged = info as PlasticinUserClaims;
        persistDisplaySessionHints(merged);
        return merged;
    } catch {
        return inMemoryUserClaims;
    }
}

export function subscribePlasticinSessionSync(onSessionUpdated: () => void): () => void {
    if (typeof window === 'undefined') {
        return () => {};
    }

    let lastResumeCheckAt = 0;

    const triggerResumeSync = (force = false, checkSlo = false) => {
        const now = Date.now();
        if (!force && inMemoryAccessToken && now - lastResumeCheckAt < 5_000) {
            return;
        }
        lastResumeCheckAt = now;
        const hadToken = Boolean(inMemoryAccessToken);
        const hadSub = inMemoryUserClaims?.sub || null;
        syncPlasticinSessionFromServer(force, checkSlo)
            .then((nextToken) => {
                const nextSub = inMemoryUserClaims?.sub || null;
                if (Boolean(nextToken) !== hadToken || nextSub !== hadSub) {
                    onSessionUpdated();
                }
            })
            .catch(() => {});
    };

    const onVisibility = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
            triggerResumeSync(!inMemoryAccessToken, true);
        }
    };
    const onFocus = () => triggerResumeSync(!inMemoryAccessToken, true);
    const onPageShow = () => triggerResumeSync(true, true);
    const onSessionEvent = () => onSessionUpdated();

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('plasticin_oidc_session_changed', onSessionEvent);

    let bc: BroadcastChannel | null = null;
    try {
        if (typeof BroadcastChannel !== 'undefined') {
            bc = new BroadcastChannel(MEMCUT_AUTH_BROADCAST_CHANNEL);
            bc.onmessage = (event) => {
                const msgType = event?.data?.type;
                if (msgType === 'SIGNED_OUT') {
                    clearPlasticinOidcSession();
                    onSessionUpdated();
                } else if (msgType === 'SIGNED_IN') {
                    triggerResumeSync(true);
                }
            };
        }
    } catch {
        bc = null;
    }

    return () => {
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('pageshow', onPageShow);
        window.removeEventListener('plasticin_oidc_session_changed', onSessionEvent);
        if (bc) {
            try { bc.close(); } catch {}
        }
    };
}

export async function revokePlasticinOidcSession(options?: {
    redirect?: boolean;
}): Promise<string | null> {
    let logoutRedirectUrl: string | null = null;
    if (typeof window !== 'undefined') {
        const fallbackPostLogout = `${window.location.origin}/?logged_out=1`;
        logoutRedirectUrl = `${PLASTICIN_BASE_URL}/api/oauth/logout?client_id=memcut-web&post_logout_redirect_uri=${encodeURIComponent(fallbackPostLogout)}`;
    }

    try {
        const res = await fetch('/api/auth/logout', {
            method: 'POST',
            credentials: 'include',
            keepalive: true,
        });
        const body = (await res.json().catch(() => null)) as { logoutRedirectUrl?: string } | null;
        if (body?.logoutRedirectUrl && body.logoutRedirectUrl.startsWith('https://plasticin.com/api/oauth/logout')) {
            logoutRedirectUrl = body.logoutRedirectUrl;
        }
    } catch {
        // Ignore network errors while completing local sign-out
    }
    broadcastAuthEvent('SIGNED_OUT');
    clearPlasticinOidcSession();
    if (options?.redirect !== false && typeof window !== 'undefined' && logoutRedirectUrl) {
        window.location.href = logoutRedirectUrl;
    }
    return logoutRedirectUrl;
}

/**
 * Initiates the central Plasticin ID OAuth 2.1 PKCE redirect via the server BFF endpoint.
 */
export async function initiatePlasticinSso(options: PlasticinSsoInitOptions = {}): Promise<void> {
    if (typeof window === 'undefined') return;

    const loginUrl = new URL('/api/auth/login', window.location.origin);
    loginUrl.searchParams.set('mode', options.mode === 'signup' ? 'signup' : 'signin');

    const rawNext = options.next || '/journal';
    if (rawNext.startsWith('/') && !rawNext.startsWith('//')) {
        loginUrl.searchParams.set('next', rawNext);
    }

    if (options.email && options.email.trim()) {
        loginUrl.searchParams.set('login_hint', options.email.trim());
    }
    if (options.prompt) {
        loginUrl.searchParams.set('prompt', options.prompt);
    }

    window.location.href = loginUrl.toString();
}

/**
 * Fallback SPA handler when /auth/callback is visited without hitting the server rewrite directly.
 */
export async function handlePlasticinCallback(): Promise<{ user: PlasticinUserClaims }> {
    const token = await syncPlasticinSessionFromServer(true);
    if (!token || !inMemoryUserClaims) {
        throw new Error('Authentication session could not be verified. Please sign in with Plasticin.');
    }
    broadcastAuthEvent('SIGNED_IN');
    return { user: inMemoryUserClaims };
}
