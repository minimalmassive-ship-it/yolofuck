/**
 * plasticinSso.ts — Memcut
 * Standard OAuth 2.1 (RFC 7636 PKCE S256) & OpenID Connect Central Client
 * Connects Memcut to Central Plasticin IdP (https://plasticin.com).
 * Strictly NO purple/pink colors.
 */

export interface PlasticinSsoInitOptions {
    email?: string;
    mode?: 'signin' | 'signup';
    prompt?: 'none' | 'login' | 'consent';
    redirectUri?: string;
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
const CLIENT_ID = 'memcut-web';

function readStoredValue(key: string): string | null {
    if (typeof window === 'undefined') return null;
    try {
        return sessionStorage.getItem(key) || localStorage.getItem(key);
    } catch {
        return null;
    }
}

function writeStoredValue(key: string, value: string): void {
    if (typeof window === 'undefined') return;
    try {
        sessionStorage.setItem(key, value);
    } catch {}
    try {
        localStorage.setItem(key, value);
    } catch {}
}

export function clearPlasticinOidcSession(): void {
    if (typeof window === 'undefined') return;
    const keys = [
        'plasticin_oidc_access_token',
        'plasticin_oidc_refresh_token',
        'plasticin_sso_user',
        'memcut_local_owner_id',
        'yolofuck_local_owner_id',
        'plasticin-auth-token',
        'memcut-auth-token',
        'yolofuck-auth-token',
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

function isTokenUsableForThirdPartyAuth(token: string | null, leewaySeconds = 60): token is string {
    if (!token || typeof token !== 'string') return false;
    const trimmed = token.trim();
    if (parseJwtHeaderAlg(trimmed) !== 'ES256') return false;
    try {
        const claims = parseJwtPayload<{ exp?: number; sub?: string }>(trimmed);
        return (
            typeof claims?.sub === 'string' &&
            typeof claims?.exp === 'number' &&
            claims.exp > Math.floor(Date.now() / 1000) + leewaySeconds
        );
    } catch {
        return false;
    }
}

let inFlightTokenRefresh: Promise<string | null> | null = null;

/**
 * Returns a valid, unexpired ES256 Plasticin OIDC access token for Supabase Third-Party Auth & API calls.
 * Automatically refreshes using the stored refresh_token when near expiry or upgrading from legacy HS256.
 */
export async function getValidPlasticinOidcToken(): Promise<string | null> {
    if (typeof window === 'undefined') return null;

    const currentToken = readStoredValue('plasticin_oidc_access_token');
    if (isTokenUsableForThirdPartyAuth(currentToken, 60)) {
        return currentToken.trim();
    }

    const refreshToken = readStoredValue('plasticin_oidc_refresh_token');
    if (!refreshToken || !refreshToken.trim()) {
        return null;
    }

    if (inFlightTokenRefresh) {
        return inFlightTokenRefresh;
    }

    inFlightTokenRefresh = (async (): Promise<string | null> => {
        try {
            const response = await fetch(`${PLASTICIN_BASE_URL}/api/oauth/token`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    grant_type: 'refresh_token',
                    client_id: CLIENT_ID,
                    refresh_token: refreshToken.trim(),
                }),
            });

            if (!response.ok) {
                if (response.status === 400 || response.status === 401) {
                    clearPlasticinOidcSession();
                }
                return null;
            }

            const data = (await response.json()) as Partial<PlasticinTokenResponse>;
            if (typeof data.access_token === 'string' && data.access_token.trim()) {
                writeStoredValue('plasticin_oidc_access_token', data.access_token.trim());
            }
            if (typeof data.refresh_token === 'string' && data.refresh_token.trim()) {
                writeStoredValue('plasticin_oidc_refresh_token', data.refresh_token.trim());
            }
            if (typeof data.id_token === 'string' && data.id_token.trim()) {
                try {
                    const userClaims = parseJwtPayload<PlasticinUserClaims>(data.id_token.trim());
                    if (userClaims?.sub) {
                        localStorage.setItem('plasticin_sso_user', JSON.stringify(userClaims));
                    }
                } catch {}
            }
            return isTokenUsableForThirdPartyAuth(data.access_token ?? null, 10)
                ? (data.access_token as string).trim()
                : null;
        } catch {
            return null;
        }
    })().finally(() => {
        inFlightTokenRefresh = null;
    });

    return inFlightTokenRefresh;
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
        if (!res.ok) return null;
        const info = (await res.json()) as Partial<PlasticinUserClaims>;
        if (!info?.sub || !info?.email) return null;
        return info as PlasticinUserClaims;
    } catch {
        return null;
    }
}

export async function revokePlasticinOidcSession(): Promise<void> {
    const refreshToken = readStoredValue('plasticin_oidc_refresh_token');
    const accessToken = readStoredValue('plasticin_oidc_access_token');
    const tokenToRevoke = refreshToken || accessToken;
    if (tokenToRevoke) {
        try {
            await fetch(`${PLASTICIN_BASE_URL}/api/oauth/revoke`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    client_id: CLIENT_ID,
                    token: tokenToRevoke,
                }),
            });
        } catch {}
    }
    clearPlasticinOidcSession();
}

// Generate cryptographically secure random string
function generateRandomString(length: number): string {
    const charset = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
    const array = new Uint8Array(length);
    window.crypto.getRandomValues(array);
    return Array.from(array, (byte) => charset[byte % charset.length]).join('');
}

// Generate S256 PKCE Code Challenge
async function generateCodeChallenge(verifier: string): Promise<string> {
    const encoder = new TextEncoder();
    const data = encoder.encode(verifier);
    const digest = await window.crypto.subtle.digest('SHA-256', data);
    return btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

// Parse JWT Payload safely
function parseJwtPayload<T>(jwt: string): T {
    const parts = jwt.split('.');
    if (parts.length !== 3) {
        throw new Error('Invalid JWT format');
    }
    let base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) {
        base64 += '=';
    }
    return JSON.parse(atob(base64));
}

let inFlightExchange: Promise<{
    tokens: PlasticinTokenResponse;
    user: PlasticinUserClaims;
}> | null = null;
let lastExchangedCode: string | null = null;
let lastExchangeResult: {
    tokens: PlasticinTokenResponse;
    user: PlasticinUserClaims;
} | null = null;

/**
 * Initiates the central Plasticin ID OAuth 2.1 PKCE redirect.
 * Directs user to https://plasticin.com/auth with requesting client credentials.
 */
export async function initiatePlasticinSso(options: PlasticinSsoInitOptions = {}): Promise<void> {
    if (typeof window === 'undefined') return;

    const redirectUri = options.redirectUri || `${window.location.origin}/auth/callback`;
    const state = crypto.randomUUID();
    const verifier = generateRandomString(64);

    const flowData = JSON.stringify({
        state,
        verifier,
        redirectUri,
        timestamp: Date.now()
    });

    try {
        // Multi-state cache: store keyed by state to survive double-clicks and multiple tabs
        sessionStorage.setItem(`plasticin_flow_${state}`, flowData);
        sessionStorage.setItem('plasticin_sso_state', state);
        sessionStorage.setItem('plasticin_sso_verifier', verifier);
        sessionStorage.setItem('plasticin_sso_redirect_uri', redirectUri);

        localStorage.setItem(`plasticin_flow_${state}`, flowData);
        localStorage.setItem('plasticin_sso_state', state);
        localStorage.setItem('plasticin_sso_verifier', verifier);
        localStorage.setItem('plasticin_sso_redirect_uri', redirectUri);

        // Prune expired flows older than 15 minutes
        Object.keys(localStorage).forEach((key) => {
            if (key.startsWith('plasticin_flow_')) {
                try {
                    const parsed = JSON.parse(localStorage.getItem(key) || '{}');
                    if (Date.now() - (parsed.timestamp || 0) > 15 * 60 * 1000) {
                        localStorage.removeItem(key);
                    }
                } catch {
                    localStorage.removeItem(key);
                }
            }
        });
    } catch {}

    const challenge = await generateCodeChallenge(verifier);

    const authUrl = new URL(`${PLASTICIN_BASE_URL}/api/oauth/authorize`);
    authUrl.searchParams.set('client_id', CLIENT_ID);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('scope', 'openid profile email offline_access');

    if (options.email) {
        const cleanEmail = options.email.trim();
        authUrl.searchParams.set('email', cleanEmail);
        authUrl.searchParams.set('identifier', cleanEmail);
        authUrl.searchParams.set('login_hint', cleanEmail);
    }
    if (options.mode) {
        authUrl.searchParams.set('mode', options.mode);
    }
    if (options.prompt) {
        authUrl.searchParams.set('prompt', options.prompt);
    }

    window.location.href = authUrl.toString();
}

/**
 * Handles the returning OAuth 2.1 callback on /auth/callback.
 * Exchanges the authorization code for tokens and user claims.
 */
export async function handlePlasticinCallback(): Promise<{
    tokens: PlasticinTokenResponse;
    user: PlasticinUserClaims;
}> {
    if (typeof window === 'undefined') {
        throw new Error('Callback handler must be executed in a browser environment.');
    }

    const urlParams = new URLSearchParams(window.location.search);
    const code = urlParams.get('code');
    const returnedState = urlParams.get('state');
    const error = urlParams.get('error');
    const errorDescription = urlParams.get('error_description');

    if (error) {
        throw new Error(errorDescription || `OAuth authorization failed: ${error}`);
    }

    if (!code) {
        throw new Error('Missing authorization code in callback.');
    }

    // Return cached exchange if React remounts on callback
    if (lastExchangedCode === code && lastExchangeResult) {
        return lastExchangeResult;
    }

    // Return in-flight exchange to prevent duplicate token redemption
    if (inFlightExchange) {
        return inFlightExchange;
    }

    inFlightExchange = (async () => {
        let verifier: string | null = null;
        let storedRedirectUri: string = `${window.location.origin}/auth/callback`;

        // Strict CSRF state verification: returnedState MUST be present and match an initiated flow
        if (!returnedState) {
            throw new Error('Missing CSRF state parameter in callback response.');
        }

        const rawFlow = sessionStorage.getItem(`plasticin_flow_${returnedState}`) ||
                        localStorage.getItem(`plasticin_flow_${returnedState}`);
        if (rawFlow) {
            try {
                const parsed = JSON.parse(rawFlow);
                if (parsed?.state === returnedState && parsed?.verifier) {
                    verifier = parsed.verifier;
                    storedRedirectUri = parsed.redirectUri || storedRedirectUri;
                }
            } catch {}
        }

        if (!verifier) {
            const fallbackState = sessionStorage.getItem('plasticin_sso_state') || localStorage.getItem('plasticin_sso_state');
            if (fallbackState === returnedState) {
                verifier = sessionStorage.getItem('plasticin_sso_verifier') || localStorage.getItem('plasticin_sso_verifier');
                storedRedirectUri = sessionStorage.getItem('plasticin_sso_redirect_uri') || localStorage.getItem('plasticin_sso_redirect_uri') || storedRedirectUri;
            }
        }

        if (!verifier) {
            throw new Error('CSRF state verification failed. Authentication response was not recognized.');
        }

        // Exchange authorization code for tokens via Plasticin Token Endpoint
        const response = await fetch(`${PLASTICIN_BASE_URL}/api/oauth/token`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                grant_type: 'authorization_code',
                client_id: CLIENT_ID,
                code,
                redirect_uri: storedRedirectUri,
                code_verifier: verifier,
            }),
        });

        // Clean up redeemed flow data
        try {
            if (returnedState) {
                sessionStorage.removeItem(`plasticin_flow_${returnedState}`);
                localStorage.removeItem(`plasticin_flow_${returnedState}`);
            }
            sessionStorage.removeItem('plasticin_sso_state');
            sessionStorage.removeItem('plasticin_sso_verifier');
            sessionStorage.removeItem('plasticin_sso_redirect_uri');
            localStorage.removeItem('plasticin_sso_state');
            localStorage.removeItem('plasticin_sso_verifier');
            localStorage.removeItem('plasticin_sso_redirect_uri');
        } catch {}

        if (!response.ok) {
            const errJson = await response.json().catch(() => ({}));
            throw new Error(errJson.error_description || 'Failed to exchange authorization code for tokens.');
        }

        const tokens: PlasticinTokenResponse = await response.json();
        const user = parseJwtPayload<PlasticinUserClaims>(tokens.id_token);

        if (tokens.access_token) {
            writeStoredValue('plasticin_oidc_access_token', tokens.access_token);
        }
        if (tokens.refresh_token) {
            writeStoredValue('plasticin_oidc_refresh_token', tokens.refresh_token);
        }
        try {
            if (user) {
                localStorage.setItem('plasticin_sso_user', JSON.stringify(user));
            }
        } catch {}

        // Save non-sensitive recognized account hint for UI convenience
        const cleanUser = user.preferred_username || user.email.split('@')[0];
        const accountData = {
            username: cleanUser.startsWith('@') ? cleanUser : `@${cleanUser}`,
            cleanUsername: cleanUser.replace(/^@+/, ''),
            email: user.email.toLowerCase(),
            displayName: user.name || cleanUser.replace(/^@+/, ''),
            avatarUrl: user.picture || 'https://plasticin.com/default-avatar.png',
            hasPassword: true,
        };
        try {
            localStorage.setItem('plasticin_last_account', JSON.stringify(accountData));
            localStorage.setItem('memcut_local_owner_id', user.sub);
            window.dispatchEvent(new Event('plasticin_oidc_session_changed'));
        } catch {}

        const result = { tokens, user };
        lastExchangedCode = code;
        lastExchangeResult = result;
        return result;
    })().finally(() => {
        inFlightExchange = null;
    });

    return inFlightExchange;
}
