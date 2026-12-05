export const config = {
  runtime: 'edge',
};

const PLASTICIN_BASE_URL = 'https://plasticin.com';
const PLASTICIN_JWKS_URL = 'https://plasticin.com/.well-known/jwks.json';
const PLASTICIN_USERINFO_URL = 'https://plasticin.com/api/oauth/userinfo';
const CLIENT_ID = 'memcut-web';
const CANONICAL_ORIGIN = 'https://memcut.com';

const ALLOWED_ISSUERS = new Set(['https://plasticin.com', 'https://id.plasticin.com']);
const ALLOWED_AUDIENCES = new Set(['memcut-web', 'https://api.memcut.com']);
const REJECTED_TOKEN_TYPES = new Set([
  'mcp_access_token',
  'mcp_downstream_assertion',
  'pkce_code',
  'refresh_token',
  'ecosystem_refresh',
]);

const EXACT_ALLOWED_ORIGINS = new Set([
  'https://memcut.com',
  'https://www.memcut.com',
  'https://app.memcut.com',
  'http://localhost:5175',
  'http://127.0.0.1:5175',
  'http://localhost:3002',
  'http://127.0.0.1:3002',
]);

export const OAUTH_FLOWS_COOKIE = 'plasticin_oauth_flows';
export const CALLBACK_ACK_COOKIE = 'plst_cb_ack';
export const ACCESS_TOKEN_COOKIE = 'memcut_plasticin_token';
export const ID_TOKEN_COOKIE = 'memcut_plasticin_id_token';
export const REFRESH_TOKEN_COOKIE = 'memcut_plasticin_refresh_token';

const FLOW_TTL_MS = 300_000;
const MAX_FLOW_SLOTS = 3;
const ACCESS_COOKIE_MAX_AGE = 3500;
const REFRESH_COOKIE_MAX_AGE = 86400 * 90;
const STATE_REGEX = /^[A-Za-z0-9._~-]{16,128}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface OAuthFlowSlot {
  s: string;
  v: string;
  n: string;
  r: string;
  x: string;
  t: number;
}

export interface VerifiedOidcClaims {
  sub: string;
  email: string;
  email_verified?: boolean;
  name?: string;
  preferred_username?: string;
  picture?: string;
  avatar_url?: string;
  nonce?: string;
  exp?: number;
  iat?: number;
  nbf?: number;
  iss?: string;
  aud?: string | string[];
  typ?: string;
  system_role?: string | null;
}

export interface AuthHandlerDeps {
  fetchFn?: typeof fetch;
  nowMs?: () => number;
  env?: Record<string, string | undefined>;
}

interface CachedJwks {
  keys: Array<JsonWebKey & { kid?: string }>;
  expiresAt: number;
}

let cachedJwks: CachedJwks | null = null;

function readEnv(env: Record<string, string | undefined>, key: string): string | undefined {
  const val = env[key];
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function getDefaultEnv(): Record<string, string | undefined> {
  if (typeof process !== 'undefined' && process.env) {
    return process.env;
  }
  return {};
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64UrlToBytes(input: string): Uint8Array {
  let base64 = input.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) {
    base64 += '=';
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    const json = new TextDecoder().decode(decodeBase64UrlToBytes(segment));
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

function generateRandomB64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

async function computePkceChallenge(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(hash));
}

async function computeSha256B64Url(input: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return base64UrlEncode(new Uint8Array(hash));
}

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = new TextEncoder().encode(a);
  const bufB = new TextEncoder().encode(b);
  if (bufA.length !== bufB.length) return false;
  let diff = 0;
  for (let i = 0; i < bufA.length; i += 1) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

function parseCookies(headerValue: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headerValue) return out;
  for (const part of headerValue.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

function resolveCookieScope(requestUrl: URL, env: Record<string, string | undefined>): {
  cookieDomain?: string;
  isSecure: boolean;
  canonicalOrigin: string;
} {
  const hostname = requestUrl.hostname.toLowerCase();
  const isProdMemcut = hostname === 'memcut.com' || hostname.endsWith('.memcut.com');
  const isLocal = hostname === 'localhost' || hostname === '127.0.0.1';
  const isSecure = !isLocal && (requestUrl.protocol === 'https:' || readEnv(env, 'NODE_ENV') === 'production');

  if (isProdMemcut) {
    return {
      cookieDomain: '.memcut.com',
      isSecure: true,
      canonicalOrigin: CANONICAL_ORIGIN,
    };
  }

  if (EXACT_ALLOWED_ORIGINS.has(requestUrl.origin)) {
    return {
      isSecure,
      canonicalOrigin: requestUrl.origin,
    };
  }

  const previewHost = readEnv(env, 'VERCEL_URL')?.toLowerCase();
  if (previewHost && hostname === previewHost && requestUrl.protocol === 'https:') {
    return {
      isSecure: true,
      canonicalOrigin: requestUrl.origin,
    };
  }

  return {
    cookieDomain: '.memcut.com',
    isSecure: true,
    canonicalOrigin: CANONICAL_ORIGIN,
  };
}

function formatCookie(
  name: string,
  value: string,
  options: {
    maxAge: number;
    httpOnly?: boolean;
    secure?: boolean;
    domain?: string;
    path?: string;
    sameSite?: 'Lax' | 'Strict' | 'None';
  }
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path || '/'}`,
    `Max-Age=${Math.max(0, Math.floor(options.maxAge))}`,
    `SameSite=${options.sameSite || 'Lax'}`,
  ];
  if (options.httpOnly) parts.push('HttpOnly');
  if (options.secure) parts.push('Secure');
  if (options.domain) parts.push(`Domain=${options.domain}`);
  return parts.join('; ');
}

function appendClearCookieHeaders(
  headers: Headers,
  name: string,
  cookieDomain: string | undefined,
  isSecure: boolean
): void {
  headers.append(
    'Set-Cookie',
    formatCookie(name, '', { maxAge: 0, httpOnly: true, secure: isSecure, sameSite: 'Lax' })
  );
  if (cookieDomain) {
    headers.append(
      'Set-Cookie',
      formatCookie(name, '', {
        maxAge: 0,
        httpOnly: true,
        secure: isSecure,
        domain: cookieDomain,
        sameSite: 'Lax',
      })
    );
  }
}

function hasUnsafeControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || value[i] === '"' || value[i] === '<' || value[i] === '>') {
      return true;
    }
  }
  return false;
}

export function sanitizeNextPath(path: string | null | undefined, fallback = '/journal'): string {
  if (!path || typeof path !== 'string') return fallback;
  const trimmed = path.trim();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    hasUnsafeControlChars(trimmed)
  ) {
    return fallback;
  }
  return trimmed.slice(0, 512);
}

function parseFlowSlots(rawCookie: string | undefined, nowMs: number): OAuthFlowSlot[] {
  if (!rawCookie) return [];
  try {
    const parsed = JSON.parse(rawCookie);
    if (!Array.isArray(parsed)) return [];
    const valid = parsed.filter((item): item is OAuthFlowSlot => {
      if (!item || typeof item !== 'object') return false;
      const s = item as Partial<OAuthFlowSlot>;
      return (
        typeof s.s === 'string' &&
        STATE_REGEX.test(s.s) &&
        typeof s.v === 'string' &&
        s.v.length >= 32 &&
        typeof s.n === 'string' &&
        s.n.length >= 8 &&
        typeof s.r === 'string' &&
        s.r.endsWith('/auth/callback') &&
        typeof s.x === 'string' &&
        typeof s.t === 'number' &&
        nowMs - s.t <= FLOW_TTL_MS &&
        nowMs >= s.t - 5_000
      );
    });
    return valid.slice(-MAX_FLOW_SLOTS);
  } catch {
    return [];
  }
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

async function importAndVerifyEs256Jwk(
  jwk: JsonWebKey,
  signingInput: string,
  signatureB64Url: string
): Promise<boolean> {
  try {
    if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) return false;
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    const sigBytes = decodeBase64UrlToBytes(signatureB64Url);
    const sigBuf = sigBytes.buffer.slice(
      sigBytes.byteOffset,
      sigBytes.byteOffset + sigBytes.byteLength
    ) as ArrayBuffer;
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      sigBuf,
      new TextEncoder().encode(signingInput)
    );
  } catch {
    return false;
  }
}

async function fetchJwksKeys(
  fetchFn: typeof fetch,
  nowMs: number,
  forceRefresh: boolean
): Promise<Array<JsonWebKey & { kid?: string }>> {
  if (!forceRefresh && cachedJwks && nowMs < cachedJwks.expiresAt) {
    return cachedJwks.keys;
  }
  try {
    const resp = await fetchFn(PLASTICIN_JWKS_URL, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!resp.ok) return cachedJwks?.keys || [];
    const body = (await resp.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
    if (Array.isArray(body?.keys)) {
      cachedJwks = { keys: body.keys, expiresAt: nowMs + 300_000 };
      return body.keys;
    }
  } catch {
    // Fallback to stale cached JWKS if network briefly unavailable
  }
  return cachedJwks?.keys || [];
}

async function verifyEs256Signature(
  signingInput: string,
  signatureB64Url: string,
  kid: string | undefined,
  fetchFn: typeof fetch,
  nowMs: number,
  env: Record<string, string | undefined>
): Promise<boolean> {
  const inlineJwkRaw = readEnv(env, 'PLASTICIN_OIDC_PUBLIC_KEY_JWK');
  if (inlineJwkRaw) {
    try {
      const parsed = JSON.parse(inlineJwkRaw) as JsonWebKey & { kid?: string };
      if (!kid || !parsed.kid || parsed.kid === kid) {
        if (await importAndVerifyEs256Jwk(parsed, signingInput, signatureB64Url)) return true;
      }
    } catch {
      // Ignore malformed inline JWK override
    }
  }

  for (const forceRefresh of [false, true]) {
    const keys = await fetchJwksKeys(fetchFn, nowMs, forceRefresh);
    const candidates = kid
      ? keys.filter((k) => !k.kid || k.kid === kid)
      : keys;
    for (const jwk of candidates.length > 0 ? candidates : keys) {
      if (await importAndVerifyEs256Jwk(jwk, signingInput, signatureB64Url)) return true;
    }
  }
  return false;
}

export async function verifyPlasticinEs256Jwt(
  token: string,
  options: {
    allowIdToken?: boolean;
    expectedNonce?: string;
    leewaySeconds?: number;
    fetchFn: typeof fetch;
    nowMs: number;
    env: Record<string, string | undefined>;
  }
): Promise<VerifiedOidcClaims | null> {
  if (!token || typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 3) return null;

  const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(parts[0]);
  if (!header || header.alg !== 'ES256') return null;

  const payload = decodeBase64UrlJson<VerifiedOidcClaims>(parts[1]);
  if (!payload || typeof payload.sub !== 'string' || !UUID_REGEX.test(payload.sub)) return null;
  if (!payload.iss || !ALLOWED_ISSUERS.has(payload.iss)) return null;
  if (payload.typ && REJECTED_TOKEN_TYPES.has(payload.typ)) return null;
  if (!options.allowIdToken && payload.typ === 'id+jwt') return null;

  const audList = Array.isArray(payload.aud)
    ? payload.aud
    : typeof payload.aud === 'string'
    ? [payload.aud]
    : [];
  if (audList.length === 0 || !audList.some((a) => ALLOWED_AUDIENCES.has(a))) return null;

  const nowSec = Math.floor(options.nowMs / 1000);
  const leeway = options.leewaySeconds ?? 0;
  if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 60) return null;
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec + leeway) return null;

  if (options.expectedNonce) {
    if (typeof payload.nonce !== 'string' || !timingSafeEquals(payload.nonce, options.expectedNonce)) {
      return null;
    }
  }

  const sigValid = await verifyEs256Signature(
    `${parts[0]}.${parts[1]}`,
    parts[2],
    header.kid,
    options.fetchFn,
    options.nowMs,
    options.env
  );
  if (!sigValid) return null;

  return payload;
}

function buildPublicUser(claims: VerifiedOidcClaims) {
  const email = (claims.email || '').trim().toLowerCase();
  const cleanUser = (claims.preferred_username || email.split('@')[0] || 'user')
    .replace(/^@+/, '')
    .trim();
  const avatarUrl =
    claims.picture && /^https:\/\//i.test(claims.picture)
      ? claims.picture
      : claims.avatar_url && /^https:\/\//i.test(claims.avatar_url)
      ? claims.avatar_url
      : 'https://plasticin.com/default-avatar.png';
  return {
    sub: claims.sub,
    email,
    email_verified: claims.email_verified ?? true,
    name: claims.name || cleanUser,
    preferred_username: cleanUser,
    picture: avatarUrl,
    avatar_url: avatarUrl,
    system_role: claims.system_role ?? null,
  };
}

function renderCallbackHtml(params: {
  ok: boolean;
  targetUrl?: string;
  user?: ReturnType<typeof buildPublicUser>;
  errorMessage?: string;
}): Response {
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store, max-age=0, must-revalidate',
  });

  if (!params.ok || !params.targetUrl || !params.user) {
    const safeMsg = escapeHtmlText(params.errorMessage || 'Failed to complete Plasticin authorization.');
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Memcut — Authorization Notice</title>
  <style>
    body { margin: 0; padding: 24px; background: #12110F; color: #F5F5F4; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; box-sizing: border-box; }
    .card { width: 100%; max-width: 420px; background: #1C1B18; border: 1px solid #33312C; border-radius: 24px; padding: 36px 28px; text-align: center; box-sizing: border-box; }
    .title { font-size: 18px; font-weight: 700; margin: 12px 0 8px; color: #F87171; }
    .desc { font-size: 13px; color: #A8A29E; line-height: 1.5; margin: 0 0 20px; }
    .actions { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
    .btn-primary { display: inline-flex; align-items: center; padding: 10px 18px; border-radius: 12px; background: #C8F931; color: #12110F; font-size: 12px; font-weight: 700; text-decoration: none; }
    .btn-secondary { display: inline-flex; align-items: center; padding: 10px 18px; border-radius: 12px; background: #21201D; border: 1px solid #33312C; color: #A8A29E; font-size: 12px; font-weight: 600; text-decoration: none; }
  </style>
</head>
<body>
  <div class="card">
    <img src="/memcut-glyph.png" alt="Memcut" style="width:32px;height:32px;object-fit:contain;" />
    <div class="title">Authorization Notice</div>
    <p class="desc">${safeMsg}</p>
    <div class="actions">
      <a class="btn-primary" href="/api/auth/login">Sign In with Plasticin</a>
      <a class="btn-secondary" href="/">Return to Home</a>
    </div>
  </div>
</body>
</html>`;
    return new Response(html, { status: 400, headers });
  }

  const lastAccount = {
    username: `@${params.user.preferred_username}`,
    cleanUsername: params.user.preferred_username,
    email: params.user.email,
    displayName: params.user.name,
    avatarUrl: params.user.avatar_url,
    hasPassword: true,
  };

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Memcut — Connecting Workspace</title>
  <noscript>
    <meta http-equiv="refresh" content="1;url=${escapeHtmlAttr(params.targetUrl)}" />
  </noscript>
  <style>
    body { margin: 0; padding: 0; background: #12110F; color: #F5F5F4; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; overflow: hidden; user-select: none; }
    .spinner { width: 32px; height: 32px; border: 3px solid #33312C; border-top-color: #C8F931; border-radius: 50%; animation: spin 0.8s linear infinite; margin-bottom: 16px; }
    .status { font-size: 13px; color: #A8A29E; letter-spacing: 0.02em; }
    @keyframes spin { to { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <div class="spinner"></div>
  <div class="status">Connecting to Memcut...</div>
  <script>
    try {
      localStorage.removeItem('plasticin_oidc_access_token');
      localStorage.removeItem('plasticin_oidc_refresh_token');
      sessionStorage.removeItem('plasticin_oidc_access_token');
      sessionStorage.removeItem('plasticin_oidc_refresh_token');
      localStorage.setItem('plasticin_sso_user', ${safeJsonForScript(JSON.stringify(params.user))});
      localStorage.setItem('plasticin_last_account', ${safeJsonForScript(JSON.stringify(lastAccount))});
      localStorage.setItem('memcut_local_owner_id', ${safeJsonForScript(params.user.sub)});
      if (typeof BroadcastChannel !== 'undefined') {
        var bc = new BroadcastChannel('memcut-oidc-auth');
        bc.postMessage({ type: 'SIGNED_IN' });
        bc.close();
      }
    } catch (e) {}
    window.location.replace(${safeJsonForScript(params.targetUrl)});
  </script>
</body>
</html>`;
  return new Response(html, { status: 200, headers });
}

function isSameOriginMutationAllowed(req: Request, requestUrl: URL, env: Record<string, string | undefined>): boolean {
  const fetchSite = (req.headers.get('sec-fetch-site') || '').trim().toLowerCase();
  if (fetchSite === 'cross-site') return false;
  const origin = (req.headers.get('origin') || '').trim();
  if (!origin) {
    return !fetchSite || fetchSite === 'same-origin' || fetchSite === 'same-site' || fetchSite === 'none';
  }
  if (origin === requestUrl.origin || EXACT_ALLOWED_ORIGINS.has(origin)) return true;
  const previewHost = readEnv(env, 'VERCEL_URL')?.toLowerCase();
  if (previewHost && origin === `https://${previewHost}`) return true;
  return false;
}

export function createMemcutAuthHandler(deps: AuthHandlerDeps = {}) {
  const fetchFn = deps.fetchFn ?? fetch;
  const nowMsFn = deps.nowMs ?? (() => Date.now());
  const CALLBACK_DEDUP_TTL_MS = 12_000;
  interface MemcutCallbackResult {
    accessToken: string;
    idToken: string;
    refreshToken?: string;
    publicUser: ReturnType<typeof buildPublicUser>;
    targetUrl: string;
  }
  const callbackExchangeCache = new Map<
    string,
    { createdAt: number; promise: Promise<MemcutCallbackResult> }
  >();

  return async function memcutAuthHandler(req: Request): Promise<Response> {
    const env = deps.env ?? getDefaultEnv();
    const nowMs = nowMsFn();
    const requestUrl = new URL(req.url);
    const scope = resolveCookieScope(requestUrl, env);
    const cookies = parseCookies(req.headers.get('cookie'));

    const action = (requestUrl.searchParams.get('action') || '').trim().toLowerCase() || (
      requestUrl.pathname.endsWith('/callback')
        ? 'callback'
        : requestUrl.pathname.endsWith('/login')
        ? 'login'
        : requestUrl.pathname.endsWith('/logout')
        ? 'logout'
        : 'me'
    );

    // 1. Server-initiated PKCE OAuth 2.1 start (HttpOnly multi-slot flow cookie)
    if (action === 'login') {
      if (req.method !== 'GET') {
        return Response.json({ error: 'method_not_allowed' }, { status: 405 });
      }
      const mode = requestUrl.searchParams.get('mode') === 'signup' ? 'signup' : 'signin';
      const nextPath = sanitizeNextPath(requestUrl.searchParams.get('next'), '/journal');
      const rawPrompt = requestUrl.searchParams.get('prompt');
      const prompt =
        rawPrompt === 'none' || rawPrompt === 'login' || rawPrompt === 'consent' || rawPrompt === 'select_account'
          ? rawPrompt
          : undefined;
      const emailHint = (
        requestUrl.searchParams.get('login_hint') ||
        requestUrl.searchParams.get('email') ||
        ''
      ).trim().slice(0, 254);

      const state = generateRandomB64Url(24);
      const nonce = generateRandomB64Url(24);
      const verifier = generateRandomB64Url(48);
      const challenge = await computePkceChallenge(verifier);
      const redirectUri = `${scope.canonicalOrigin}/auth/callback`;

      const existingSlots = parseFlowSlots(cookies[OAUTH_FLOWS_COOKIE], nowMs);
      const nextSlots: OAuthFlowSlot[] = [
        ...existingSlots.filter((slot) => !timingSafeEquals(slot.s, state)),
        { s: state, v: verifier, n: nonce, r: redirectUri, x: nextPath, t: nowMs },
      ].slice(-MAX_FLOW_SLOTS);

      const authorizeUrl = new URL(`${PLASTICIN_BASE_URL}/api/oauth/authorize`);
      authorizeUrl.searchParams.set('client_id', CLIENT_ID);
      authorizeUrl.searchParams.set('redirect_uri', redirectUri);
      authorizeUrl.searchParams.set('response_type', 'code');
      authorizeUrl.searchParams.set('code_challenge', challenge);
      authorizeUrl.searchParams.set('code_challenge_method', 'S256');
      authorizeUrl.searchParams.set('state', state);
      authorizeUrl.searchParams.set('nonce', nonce);
      authorizeUrl.searchParams.set('scope', 'openid profile email offline_access');
      authorizeUrl.searchParams.set('mode', mode);
      if (prompt) authorizeUrl.searchParams.set('prompt', prompt);
      if (emailHint) {
        authorizeUrl.searchParams.set('email', emailHint);
        authorizeUrl.searchParams.set('identifier', emailHint);
        authorizeUrl.searchParams.set('login_hint', emailHint);
      }

      const headers = new Headers({
        Location: authorizeUrl.toString(),
        'Cache-Control': 'no-store, max-age=0, must-revalidate',
      });
      headers.append(
        'Set-Cookie',
        formatCookie(OAUTH_FLOWS_COOKIE, JSON.stringify(nextSlots), {
          maxAge: 300,
          httpOnly: true,
          secure: scope.isSecure,
          domain: scope.cookieDomain,
          sameSite: 'Lax',
        })
      );
      return new Response(null, { status: 302, headers });
    }

    // 2. Server-side OAuth 2.1 callback exchange -> HttpOnly access & refresh cookies
    if (action === 'callback') {
      if (req.method !== 'GET') {
        return Response.json({ error: 'method_not_allowed' }, { status: 405 });
      }
      const code = requestUrl.searchParams.get('code')?.trim() || '';
      const returnedState = requestUrl.searchParams.get('state')?.trim() || '';
      const oauthError = requestUrl.searchParams.get('error')?.trim() || '';
      const oauthDesc = requestUrl.searchParams.get('error_description')?.trim() || '';

      const slots = parseFlowSlots(cookies[OAUTH_FLOWS_COOKIE], nowMs);
      const matchedSlot =
        returnedState && STATE_REGEX.test(returnedState)
          ? slots.find((slot) => timingSafeEquals(slot.s, returnedState))
          : undefined;
      const remainingSlots = matchedSlot
        ? slots.filter((slot) => !timingSafeEquals(slot.s, matchedSlot.s))
        : slots;

      const attachFlowUpdate = (headers: Headers) => {
        if (remainingSlots.length > 0) {
          headers.append(
            'Set-Cookie',
            formatCookie(OAUTH_FLOWS_COOKIE, JSON.stringify(remainingSlots), {
              maxAge: 300,
              httpOnly: true,
              secure: scope.isSecure,
              domain: scope.cookieDomain,
              sameSite: 'Lax',
            })
          );
        } else {
          appendClearCookieHeaders(headers, OAUTH_FLOWS_COOKIE, scope.cookieDomain, scope.isSecure);
        }
      };

      if (oauthError) {
        const resp = renderCallbackHtml({
          ok: false,
          errorMessage: oauthDesc || `Authorization failed (${oauthError}).`,
        });
        attachFlowUpdate(resp.headers);
        return resp;
      }

      if (!code || !matchedSlot) {
        if (code && returnedState) {
          const presentedAck = cookies[CALLBACK_ACK_COOKIE]?.trim() || '';
          const existingAccessToken = cookies[ACCESS_TOKEN_COOKIE]?.trim() || '';
          if (presentedAck && existingAccessToken) {
            const expectedAck = (await computeSha256B64Url(`${code}:${returnedState}`)).slice(0, 32);
            if (timingSafeEquals(presentedAck, expectedAck)) {
              const verifiedAckClaims = await verifyPlasticinEs256Jwt(existingAccessToken, {
                allowIdToken: false,
                leewaySeconds: 10,
                fetchFn,
                nowMs,
                env,
              });
              if (verifiedAckClaims) {
                const ackUser = buildPublicUser(verifiedAckClaims);
                const ackTargetUrl = new URL('/journal', scope.canonicalOrigin).toString();
                const ackResp = renderCallbackHtml({
                  ok: true,
                  targetUrl: ackTargetUrl,
                  user: ackUser,
                });
                attachFlowUpdate(ackResp.headers);
                return ackResp;
              }
            }
          }
        }
        const resp = renderCallbackHtml({
          ok: false,
          errorMessage: 'OAuth state verification failed or session expired. Please sign in again.',
        });
        attachFlowUpdate(resp.headers);
        return resp;
      }

      try {
        for (const [k, entry] of callbackExchangeCache.entries()) {
          if (nowMs - entry.createdAt > CALLBACK_DEDUP_TTL_MS) {
            callbackExchangeCache.delete(k);
          }
        }
        const dedupKey = await computeSha256B64Url(`${code}:${matchedSlot.v}:${matchedSlot.n}`);
        let exchangeEntry = callbackExchangeCache.get(dedupKey);
        if (!exchangeEntry || nowMs - exchangeEntry.createdAt > CALLBACK_DEDUP_TTL_MS) {
          const runExchange = (async (): Promise<MemcutCallbackResult> => {
            const tokenRes = await fetchFn(`${PLASTICIN_BASE_URL}/api/oauth/token`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                grant_type: 'authorization_code',
                client_id: CLIENT_ID,
                code,
                redirect_uri: matchedSlot.r,
                code_verifier: matchedSlot.v,
              }),
              cache: 'no-store',
            });

            if (!tokenRes.ok) {
              const errJson = (await tokenRes.json().catch(() => ({}))) as { error_description?: string };
              throw new Error(
                errJson.error_description || 'Failed to exchange authorization code with Plasticin ID.'
              );
            }

            const tokens = (await tokenRes.json()) as {
              access_token?: string;
              id_token?: string;
              refresh_token?: string;
            };
            if (!tokens.access_token) {
              throw new Error('Missing access token from Plasticin ID.');
            }

            const accessClaims = await verifyPlasticinEs256Jwt(tokens.access_token, {
              allowIdToken: false,
              leewaySeconds: 10,
              fetchFn,
              nowMs,
              env,
            });
            if (!accessClaims) {
              throw new Error('Received invalid or non-ES256 access token from Plasticin ID.');
            }

            if (!tokens.id_token?.trim() || !matchedSlot.n) {
              throw new Error('Missing OIDC ID token or nonce from Plasticin ID.');
            }
            const idClaims = await verifyPlasticinEs256Jwt(tokens.id_token, {
              allowIdToken: true,
              expectedNonce: matchedSlot.n,
              leewaySeconds: 10,
              fetchFn,
              nowMs,
              env,
            });
            if (!idClaims || idClaims.sub !== accessClaims.sub) {
              throw new Error('OIDC ID token subject or nonce mismatch.');
            }
            const mergedClaims: VerifiedOidcClaims = { ...accessClaims, ...idClaims, sub: accessClaims.sub };
            const publicUser = buildPublicUser(mergedClaims);
            const safeNext = sanitizeNextPath(matchedSlot.x, '/journal');
            const targetUrl = new URL(safeNext, scope.canonicalOrigin).toString();

            return {
              accessToken: tokens.access_token.trim(),
              idToken: tokens.id_token.trim(),
              refreshToken: tokens.refresh_token?.trim() || undefined,
              publicUser,
              targetUrl,
            };
          })();

          exchangeEntry = { createdAt: nowMs, promise: runExchange };
          callbackExchangeCache.set(dedupKey, exchangeEntry);
        }

        let exchangeResult: MemcutCallbackResult;
        try {
          exchangeResult = await exchangeEntry.promise;
        } catch (err) {
          callbackExchangeCache.delete(dedupKey);
          throw err;
        }

        const resp = renderCallbackHtml({
          ok: true,
          targetUrl: exchangeResult.targetUrl,
          user: exchangeResult.publicUser,
        });
        attachFlowUpdate(resp.headers);

        resp.headers.append(
          'Set-Cookie',
          formatCookie(ACCESS_TOKEN_COOKIE, exchangeResult.accessToken, {
            maxAge: ACCESS_COOKIE_MAX_AGE,
            httpOnly: true,
            secure: scope.isSecure,
            domain: scope.cookieDomain,
            sameSite: 'Lax',
          })
        );
        if (exchangeResult.idToken) {
          resp.headers.append(
            'Set-Cookie',
            formatCookie(ID_TOKEN_COOKIE, exchangeResult.idToken, {
              maxAge: ACCESS_COOKIE_MAX_AGE,
              httpOnly: true,
              secure: scope.isSecure,
              domain: scope.cookieDomain,
              sameSite: 'Lax',
            })
          );
        }
        if (exchangeResult.refreshToken) {
          resp.headers.append(
            'Set-Cookie',
            formatCookie(REFRESH_TOKEN_COOKIE, exchangeResult.refreshToken, {
              maxAge: REFRESH_COOKIE_MAX_AGE,
              httpOnly: true,
              secure: scope.isSecure,
              domain: scope.cookieDomain,
              sameSite: 'Lax',
            })
          );
        }
        const cbAckValue = (await computeSha256B64Url(`${code}:${returnedState}`)).slice(0, 32);
        resp.headers.append(
          'Set-Cookie',
          formatCookie(CALLBACK_ACK_COOKIE, cbAckValue, {
            maxAge: 60,
            httpOnly: true,
            secure: scope.isSecure,
            domain: scope.cookieDomain,
            sameSite: 'Lax',
          })
        );
        return resp;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to complete Plasticin authorization.';
        const resp = renderCallbackHtml({ ok: false, errorMessage: msg });
        attachFlowUpdate(resp.headers);
        return resp;
      }
    }

    // 3. Authoritative session hydration, rotation, and one-time legacy migration
    if (action === 'me') {
      if (req.method !== 'GET' && req.method !== 'POST') {
        return Response.json({ error: 'method_not_allowed' }, { status: 405 });
      }
      if (req.method === 'POST' && !isSameOriginMutationAllowed(req, requestUrl, env)) {
        return Response.json({ error: 'forbidden_origin' }, { status: 403 });
      }

      const headers = new Headers({
        'Cache-Control': 'no-store, max-age=0, must-revalidate',
      });

      const accessCookie = cookies[ACCESS_TOKEN_COOKIE]?.trim() || '';
      let refreshCandidate = cookies[REFRESH_TOKEN_COOKIE]?.trim() || '';
      let isLegacyMigration = false;

      if (req.method === 'POST' && !refreshCandidate) {
        try {
          const body = (await req.json()) as { legacyRefreshToken?: unknown };
          if (typeof body?.legacyRefreshToken === 'string' && body.legacyRefreshToken.trim().startsWith('plst_rt_')) {
            refreshCandidate = body.legacyRefreshToken.trim();
            isLegacyMigration = true;
          }
        } catch {
          // Invalid JSON body
        }
      }

      let verifiedClaims = accessCookie
        ? await verifyPlasticinEs256Jwt(accessCookie, {
            allowIdToken: false,
            leewaySeconds: 60,
            fetchFn,
            nowMs,
            env,
          })
        : null;

      const checkSlo = requestUrl.searchParams.get('check_slo') === '1';
      let revokedBySlo = false;

      if (verifiedClaims && accessCookie) {
        if (checkSlo) {
          try {
            const infoRes = await fetchFn(PLASTICIN_USERINFO_URL, {
              headers: { Authorization: `Bearer ${accessCookie}` },
              cache: 'no-store',
            });
            if (infoRes.status === 401) {
              revokedBySlo = true;
              appendClearCookieHeaders(headers, ACCESS_TOKEN_COOKIE, scope.cookieDomain, scope.isSecure);
              appendClearCookieHeaders(headers, ID_TOKEN_COOKIE, scope.cookieDomain, scope.isSecure);
              appendClearCookieHeaders(headers, CALLBACK_ACK_COOKIE, scope.cookieDomain, scope.isSecure);
            }
          } catch {
            // Keep locally verified token on transient network issue
          }
        }
        if (!revokedBySlo) {
          const expSec = verifiedClaims.exp ?? Math.floor(nowMs / 1000) + 3500;
          const expiresIn = Math.max(0, expSec - Math.floor(nowMs / 1000));
          return Response.json(
            {
              authenticated: true,
              accessToken: accessCookie,
              expiresIn,
              user: buildPublicUser(verifiedClaims),
            },
            { status: 200, headers }
          );
        }
      }

      // Attempt atomic refresh from HttpOnly refresh cookie (or one-time legacy migration token)
      if (refreshCandidate) {
        try {
          const refreshRes = await fetchFn(`${PLASTICIN_BASE_URL}/api/oauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              grant_type: 'refresh_token',
              client_id: CLIENT_ID,
              refresh_token: refreshCandidate,
            }),
            cache: 'no-store',
          });

          if (refreshRes.ok) {
            const nextTokens = (await refreshRes.json()) as {
              access_token?: string;
              id_token?: string;
              refresh_token?: string;
              expires_in?: number;
            };
            if (nextTokens.access_token) {
              const nextClaims = await verifyPlasticinEs256Jwt(nextTokens.access_token, {
                allowIdToken: false,
                leewaySeconds: 10,
                fetchFn,
                nowMs,
                env,
              });
              if (nextClaims) {
                headers.append(
                  'Set-Cookie',
                  formatCookie(ACCESS_TOKEN_COOKIE, nextTokens.access_token.trim(), {
                    maxAge: ACCESS_COOKIE_MAX_AGE,
                    httpOnly: true,
                    secure: scope.isSecure,
                    domain: scope.cookieDomain,
                    sameSite: 'Lax',
                  })
                );
                if (nextTokens.id_token && nextTokens.id_token.trim()) {
                  headers.append(
                    'Set-Cookie',
                    formatCookie(ID_TOKEN_COOKIE, nextTokens.id_token.trim(), {
                      maxAge: ACCESS_COOKIE_MAX_AGE,
                      httpOnly: true,
                      secure: scope.isSecure,
                      domain: scope.cookieDomain,
                      sameSite: 'Lax',
                    })
                  );
                }
                if (nextTokens.refresh_token && nextTokens.refresh_token.trim()) {
                  headers.append(
                    'Set-Cookie',
                    formatCookie(REFRESH_TOKEN_COOKIE, nextTokens.refresh_token.trim(), {
                      maxAge: REFRESH_COOKIE_MAX_AGE,
                      httpOnly: true,
                      secure: scope.isSecure,
                      domain: scope.cookieDomain,
                      sameSite: 'Lax',
                    })
                  );
                }

                let publicUser = buildPublicUser(nextClaims);
                try {
                  const infoRes = await fetchFn(PLASTICIN_USERINFO_URL, {
                    headers: { Authorization: `Bearer ${nextTokens.access_token.trim()}` },
                    cache: 'no-store',
                  });
                  if (infoRes.ok) {
                    const info = (await infoRes.json()) as Partial<VerifiedOidcClaims>;
                    if (info?.sub === nextClaims.sub) {
                      publicUser = buildPublicUser({ ...nextClaims, ...info, sub: nextClaims.sub });
                    }
                  }
                } catch {
                  // Non-fatal UserInfo enrichment
                }

                return Response.json(
                  {
                    authenticated: true,
                    migrated: isLegacyMigration,
                    accessToken: nextTokens.access_token.trim(),
                    expiresIn: typeof nextTokens.expires_in === 'number' ? nextTokens.expires_in : 3600,
                    user: publicUser,
                  },
                  { status: 200, headers }
                );
              }
            }
          } else if ((refreshRes.status === 400 || refreshRes.status === 401) && !isLegacyMigration) {
            revokedBySlo = true;
            appendClearCookieHeaders(headers, ACCESS_TOKEN_COOKIE, scope.cookieDomain, scope.isSecure);
            appendClearCookieHeaders(headers, ID_TOKEN_COOKIE, scope.cookieDomain, scope.isSecure);
            appendClearCookieHeaders(headers, REFRESH_TOKEN_COOKIE, scope.cookieDomain, scope.isSecure);
            appendClearCookieHeaders(headers, CALLBACK_ACK_COOKIE, scope.cookieDomain, scope.isSecure);
          }
        } catch {
          // Transient error: fall back below if short-window access cookie still valid
        }
      }

      // Final check inside final 60s window if refresh could not complete transiently (never after confirmed SLO revocation)
      const shortWindowClaims =
        !revokedBySlo && accessCookie
          ? await verifyPlasticinEs256Jwt(accessCookie, {
              allowIdToken: false,
              leewaySeconds: 5,
              fetchFn,
              nowMs,
              env,
            })
          : null;
      if (shortWindowClaims && accessCookie) {
        const expSec = shortWindowClaims.exp ?? Math.floor(nowMs / 1000) + 30;
        return Response.json(
          {
            authenticated: true,
            accessToken: accessCookie,
            expiresIn: Math.max(0, expSec - Math.floor(nowMs / 1000)),
            user: buildPublicUser(shortWindowClaims),
          },
          { status: 200, headers }
        );
      }

      return Response.json({ authenticated: false, user: null }, { status: 200, headers });
    }

    // 4. Unified server logout + upstream token revocation
    if (action === 'logout') {
      if (req.method !== 'POST') {
        return Response.json({ error: 'method_not_allowed' }, { status: 405 });
      }
      if (!isSameOriginMutationAllowed(req, requestUrl, env)) {
        return Response.json({ error: 'forbidden_origin' }, { status: 403 });
      }

      const refreshCookie = cookies[REFRESH_TOKEN_COOKIE]?.trim();
      const accessCookie = cookies[ACCESS_TOKEN_COOKIE]?.trim();
      const idTokenCookie = cookies[ID_TOKEN_COOKIE]?.trim();
      const revokeTargets = [
        { token: refreshCookie, hint: 'refresh_token' },
        { token: accessCookie, hint: 'access_token' },
      ].filter((item): item is { token: string; hint: string } => Boolean(item.token));

      let sloToken = '';
      await Promise.allSettled(
        revokeTargets.map(async (item) => {
          const res = await fetchFn(`${PLASTICIN_BASE_URL}/api/oauth/revoke`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              client_id: CLIENT_ID,
              token: item.token,
              token_type_hint: item.hint,
              global_logout: true,
            }),
          });
          if (res.ok) {
            const data = (await res.json().catch(() => null)) as { slo_token?: string } | null;
            if (data?.slo_token && (!sloToken || item.hint === 'refresh_token')) {
              sloToken = data.slo_token;
            }
          }
        })
      );

      const headers = new Headers({
        'Cache-Control': 'no-store, max-age=0, must-revalidate',
      });
      appendClearCookieHeaders(headers, ACCESS_TOKEN_COOKIE, scope.cookieDomain, scope.isSecure);
      appendClearCookieHeaders(headers, ID_TOKEN_COOKIE, scope.cookieDomain, scope.isSecure);
      appendClearCookieHeaders(headers, REFRESH_TOKEN_COOKIE, scope.cookieDomain, scope.isSecure);
      appendClearCookieHeaders(headers, OAUTH_FLOWS_COOKIE, scope.cookieDomain, scope.isSecure);
      appendClearCookieHeaders(headers, CALLBACK_ACK_COOKIE, scope.cookieDomain, scope.isSecure);

      const postLogoutRedirect = `${scope.canonicalOrigin}/?logged_out=1`;
      const logoutUrl = new URL(`${PLASTICIN_BASE_URL}/api/oauth/logout`);
      logoutUrl.searchParams.set('client_id', CLIENT_ID);
      logoutUrl.searchParams.set('post_logout_redirect_uri', postLogoutRedirect);
      if (sloToken) {
        logoutUrl.searchParams.set('logout_token', sloToken);
      }
      if (idTokenCookie) {
        logoutUrl.searchParams.set('id_token_hint', idTokenCookie);
      }
      const logoutRedirectUrl = logoutUrl.toString();

      return Response.json({ success: true, logoutRedirectUrl }, { status: 200, headers });
    }

    return Response.json({ error: 'not_found' }, { status: 404 });
  };
}

export default createMemcutAuthHandler();
