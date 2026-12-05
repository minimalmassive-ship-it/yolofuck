import {
  describe,
  it,
} from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCESS_TOKEN_COOKIE,
  CALLBACK_ACK_COOKIE,
  ID_TOKEN_COOKIE,
  OAUTH_FLOWS_COOKIE,
  REFRESH_TOKEN_COOKIE,
  createMemcutAuthHandler,
  sanitizeNextPath,
} from './auth.ts';

const TEST_SUB = '550e8400-e29b-41d4-a716-446655440099';
const FIXED_NOW_MS = 1_800_000_000_000;
const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000);

function encodeB64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

async function generateEs256Fixture() {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JsonWebKey & { kid?: string };
  publicJwk.kid = 'memcut-test-kid-1';

  const sign = async (payload: Record<string, unknown>) => {
    const headerB64 = encodeB64Url(new TextEncoder().encode(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: publicJwk.kid })));
    const payloadB64 = encodeB64Url(new TextEncoder().encode(JSON.stringify(payload)));
    const signingInput = `${headerB64}.${payloadB64}`;
    const sig = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      keyPair.privateKey,
      new TextEncoder().encode(signingInput)
    );
    return `${signingInput}.${encodeB64Url(new Uint8Array(sig))}`;
  };

  return { publicJwk, sign };
}

function extractCookieValue(setCookieHeaders: string[], name: string): string | null {
  for (const h of setCookieHeaders) {
    if (h.startsWith(`${name}=`)) {
      const semi = h.indexOf(';');
      const raw = semi >= 0 ? h.slice(name.length + 1, semi) : h.slice(name.length + 1);
      return decodeURIComponent(raw);
    }
  }
  return null;
}

describe('Memcut Unified Plasticin BFF Auth (/api/auth)', () => {
  it('sanitizes redirect paths to prevent open redirects', () => {
    assert.equal(sanitizeNextPath('/journal?tab=1'), '/journal?tab=1');
    assert.equal(sanitizeNextPath('https://evil.com'), '/journal');
    assert.equal(sanitizeNextPath('//evil.com'), '/journal');
    assert.equal(sanitizeNextPath('/foo\\bar'), '/journal');
  });

  it('starts OAuth 2.1 flow on server with HttpOnly bounded multi-slot cookie', async () => {
    const handler = createMemcutAuthHandler({ nowMs: () => FIXED_NOW_MS });

    const r1 = await handler(new Request('https://memcut.com/api/auth/login?mode=signin&next=/journal'));
    assert.equal(r1.status, 302);
    const loc1 = new URL(r1.headers.get('location')!);
    assert.equal(loc1.origin, 'https://plasticin.com');
    assert.equal(loc1.searchParams.get('client_id'), 'memcut-web');
    assert.equal(loc1.searchParams.get('code_challenge_method'), 'S256');
    const state1 = loc1.searchParams.get('state')!;
    const setCookies1 = r1.headers.getSetCookie();
    const flowHeader1 = setCookies1.find((c) => c.startsWith(`${OAUTH_FLOWS_COOKIE}=`))!;
    assert.match(flowHeader1, /HttpOnly/);
    assert.match(flowHeader1, /SameSite=Lax/);
    assert.match(flowHeader1, /Secure/);
    assert.match(flowHeader1, /Domain=\.memcut\.com/);

    // Second concurrent tab/PWA launch must preserve first state
    const cookieVal1 = extractCookieValue(setCookies1, OAUTH_FLOWS_COOKIE)!;
    const r2 = await handler(
      new Request('https://www.memcut.com/api/auth/login?mode=signup', {
        headers: { cookie: `${OAUTH_FLOWS_COOKIE}=${encodeURIComponent(cookieVal1)}` },
      })
    );
    assert.equal(r2.status, 302);
    const loc2 = new URL(r2.headers.get('location')!);
    assert.equal(loc2.searchParams.get('redirect_uri'), 'https://memcut.com/auth/callback');
    const state2 = loc2.searchParams.get('state')!;
    const cookieVal2 = extractCookieValue(r2.headers.getSetCookie(), OAUTH_FLOWS_COOKIE)!;
    const parsedSlots = JSON.parse(cookieVal2) as Array<{ s: string }>;
    assert.equal(parsedSlots.length, 2);
    assert.ok(parsedSlots.some((s) => s.s === state1));
    assert.ok(parsedSlots.some((s) => s.s === state2));
  });

  it('exchanges code server-side, verifies ES256 JWKS + nonce, and sets HttpOnly cookies', async () => {
    const fixture = await generateEs256Fixture();

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://plasticin.com/.well-known/jwks.json') {
        return Response.json({ keys: [fixture.publicJwk] });
      }
      if (url === 'https://plasticin.com/api/oauth/token') {
        const body = JSON.parse(String(init?.body || '{}')) as { grant_type?: string; code?: string };
        assert.equal(body.grant_type, 'authorization_code');
        assert.equal(body.code, 'plst_cd_test_code');
        const accessToken = await fixture.sign({
          iss: 'https://plasticin.com',
          sub: TEST_SUB,
          aud: 'https://api.memcut.com',
          azp: 'memcut-web',
          email: 'founder@plasticin.com',
          preferred_username: 'acidplasticine',
          name: 'Acid',
          iat: FIXED_NOW_SEC - 10,
          exp: FIXED_NOW_SEC + 3600,
        });
        const idToken = await fixture.sign({
          typ: 'id+jwt',
          iss: 'https://plasticin.com',
          sub: TEST_SUB,
          aud: 'memcut-web',
          nonce: expectedNonce,
          email: 'founder@plasticin.com',
          iat: FIXED_NOW_SEC - 10,
          exp: FIXED_NOW_SEC + 3600,
        });
        return Response.json({
          access_token: accessToken,
          id_token: idToken,
          refresh_token: 'plst_rt_initial_secret_token',
          expires_in: 3600,
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const handler = createMemcutAuthHandler({ fetchFn: mockFetch, nowMs: () => FIXED_NOW_MS });
    const loginResp = await handler(new Request('https://memcut.com/api/auth/login?next=/journal'));
    const authUrl = new URL(loginResp.headers.get('location')!);
    const state = authUrl.searchParams.get('state')!;
    const expectedNonce = authUrl.searchParams.get('nonce')!;
    const flowCookieVal = extractCookieValue(loginResp.headers.getSetCookie(), OAUTH_FLOWS_COOKIE)!;

    const cbResp = await handler(
      new Request(`https://memcut.com/auth/callback?code=plst_cd_test_code&state=${encodeURIComponent(state)}`, {
        headers: { cookie: `${OAUTH_FLOWS_COOKIE}=${encodeURIComponent(flowCookieVal)}` },
      })
    );
    assert.equal(cbResp.status, 200);
    const html = await cbResp.text();
    assert.ok(!html.includes('plst_rt_initial_secret_token'), 'Refresh token must never appear in HTML/JS');

    const cbSetCookies = cbResp.headers.getSetCookie();
    const accessCookieHdr = cbSetCookies.find((c) => c.startsWith(`${ACCESS_TOKEN_COOKIE}=`))!;
    const refreshCookieHdr = cbSetCookies.find((c) => c.startsWith(`${REFRESH_TOKEN_COOKIE}=`))!;
    assert.match(accessCookieHdr, /HttpOnly/);
    assert.match(refreshCookieHdr, /HttpOnly/);
    assert.equal(extractCookieValue(cbSetCookies, REFRESH_TOKEN_COOKIE), 'plst_rt_initial_secret_token');

    // Hydrate via /api/auth/me using HttpOnly access cookie
    const accessCookieVal = extractCookieValue(cbSetCookies, ACCESS_TOKEN_COOKIE)!;
    const meResp = await handler(
      new Request('https://memcut.com/api/auth/me', {
        headers: { cookie: `${ACCESS_TOKEN_COOKIE}=${encodeURIComponent(accessCookieVal)}` },
      })
    );
    assert.equal(meResp.status, 200);
    const meJson = (await meResp.json()) as { authenticated: boolean; user?: { sub: string } };
    assert.equal(meJson.authenticated, true);
    assert.equal(meJson.user?.sub, TEST_SUB);
  });

  it('rejects callback with mismatched state and preserves HttpOnly security', async () => {
    const handler = createMemcutAuthHandler({ nowMs: () => FIXED_NOW_MS });
    const loginResp = await handler(new Request('https://memcut.com/api/auth/login'));
    const flowCookieVal = extractCookieValue(loginResp.headers.getSetCookie(), OAUTH_FLOWS_COOKIE)!;

    const cbResp = await handler(
      new Request('https://memcut.com/auth/callback?code=fake&state=wrong_state_value_123456', {
        headers: { cookie: `${OAUTH_FLOWS_COOKIE}=${encodeURIComponent(flowCookieVal)}` },
      })
    );
    assert.equal(cbResp.status, 400);
    const body = await cbResp.text();
    assert.match(body, /OAuth state verification failed/);
  });

  it('migrates legacy refresh_token via POST /api/auth/me and revokes on logout', async () => {
    const fixture = await generateEs256Fixture();
    let revokedCount = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://plasticin.com/.well-known/jwks.json') {
        return Response.json({ keys: [fixture.publicJwk] });
      }
      if (url === 'https://plasticin.com/api/oauth/token') {
        const body = JSON.parse(String(init?.body || '{}')) as { refresh_token?: string };
        assert.equal(body.refresh_token, 'plst_rt_legacy_token_1234567890');
        const nextAccess = await fixture.sign({
          iss: 'https://plasticin.com',
          sub: TEST_SUB,
          aud: 'memcut-web',
          email: 'founder@plasticin.com',
          iat: FIXED_NOW_SEC - 5,
          exp: FIXED_NOW_SEC + 3600,
        });
        return Response.json({
          access_token: nextAccess,
          refresh_token: 'plst_rt_rotated_cookie_secret',
          expires_in: 3600,
        });
      }
      if (url === PLASTICIN_USERINFO_URL_MATCH) {
        return Response.json({ sub: TEST_SUB, email: 'founder@plasticin.com' });
      }
      if (url === 'https://plasticin.com/api/oauth/revoke') {
        revokedCount += 1;
        return Response.json({ revoked: true });
      }
      throw new Error(`Unexpected URL ${url}`);
    };
    const PLASTICIN_USERINFO_URL_MATCH = 'https://plasticin.com/api/oauth/userinfo';

    const handler = createMemcutAuthHandler({ fetchFn: mockFetch, nowMs: () => FIXED_NOW_MS });
    const migResp = await handler(
      new Request('https://memcut.com/api/auth/me', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://memcut.com' },
        body: JSON.stringify({ legacyRefreshToken: 'plst_rt_legacy_token_1234567890' }),
      })
    );
    assert.equal(migResp.status, 200);
    const migJson = (await migResp.json()) as { authenticated: boolean; migrated?: boolean; refresh_token?: string };
    assert.equal(migJson.authenticated, true);
    assert.equal(migJson.migrated, true);
    assert.equal(migJson.refresh_token, undefined);

    const migCookies = migResp.headers.getSetCookie();
    const rotatedRt = extractCookieValue(migCookies, REFRESH_TOKEN_COOKIE)!;
    const rotatedAt = extractCookieValue(migCookies, ACCESS_TOKEN_COOKIE)!;
    assert.equal(rotatedRt, 'plst_rt_rotated_cookie_secret');

    const logoutResp = await handler(
      new Request('https://memcut.com/api/auth/logout', {
        method: 'POST',
        headers: {
          Origin: 'https://memcut.com',
          cookie: `${REFRESH_TOKEN_COOKIE}=${encodeURIComponent(rotatedRt)}; ${ACCESS_TOKEN_COOKIE}=${encodeURIComponent(rotatedAt)}`,
        },
      })
    );
    assert.equal(logoutResp.status, 200);
    assert.equal(revokedCount, 2);
    const cleared = logoutResp.headers.getSetCookie();
    assert.ok(cleared.some((c) => c.startsWith(`${REFRESH_TOKEN_COOKIE}=;`) && c.includes('Max-Age=0')));

    // Cross-site logout POST must be rejected
    const crossSiteLogout = await handler(
      new Request('https://memcut.com/api/auth/logout', {
        method: 'POST',
        headers: {
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'https://evil.example',
        },
      })
    );
    assert.equal(crossSiteLogout.status, 403);
  });

  it('rejects missing ID token, ID token missing nonce, and refuses /api/auth/me?check_slo=1 after 401 userinfo + rejected refresh', async () => {
    const fixture = await generateEs256Fixture();
    let mode: 'missing_nonce' | 'missing_id_token' | 'slo_revoked' = 'missing_nonce';

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://plasticin.com/.well-known/jwks.json') {
        return Response.json({ keys: [fixture.publicJwk] });
      }
      if (url === 'https://plasticin.com/api/oauth/token') {
        if (mode === 'missing_nonce' || mode === 'missing_id_token') {
          const accessToken = await fixture.sign({
            iss: 'https://plasticin.com',
            sub: TEST_SUB,
            aud: 'https://api.memcut.com',
            azp: 'memcut-web',
            email: 'founder@plasticin.com',
            iat: FIXED_NOW_SEC - 10,
            exp: FIXED_NOW_SEC + 3600,
          });
          if (mode === 'missing_id_token') {
            return Response.json({
              access_token: accessToken,
              refresh_token: 'plst_rt_memcut_rt_1234567890',
            });
          }
          const idTokenNoNonce = await fixture.sign({
            typ: 'id+jwt',
            iss: 'https://plasticin.com',
            sub: TEST_SUB,
            aud: 'memcut-web',
            email: 'founder@plasticin.com',
            iat: FIXED_NOW_SEC - 10,
            exp: FIXED_NOW_SEC + 3600,
          });
          return Response.json({
            access_token: accessToken,
            id_token: idTokenNoNonce,
            refresh_token: 'plst_rt_memcut_rt_1234567890',
          });
        }
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      if (url === 'https://plasticin.com/api/oauth/userinfo') {
        return Response.json({ error: 'invalid_token' }, { status: 401 });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const handler = createMemcutAuthHandler({ fetchFn: mockFetch, nowMs: () => FIXED_NOW_MS });
    const loginResp = await handler(new Request('https://memcut.com/api/auth/login'));
    const state = new URL(loginResp.headers.get('location')!).searchParams.get('state')!;
    const flowCookieVal = extractCookieValue(loginResp.headers.getSetCookie(), OAUTH_FLOWS_COOKIE)!;

    const missingNonceCb = await handler(
      new Request(`https://memcut.com/auth/callback?code=plst_cd_1&state=${encodeURIComponent(state)}`, {
        headers: { cookie: `${OAUTH_FLOWS_COOKIE}=${encodeURIComponent(flowCookieVal)}` },
      })
    );
    assert.equal(missingNonceCb.status, 400);
    const errHtml = await missingNonceCb.text();
    assert.match(errHtml, /nonce mismatch/i);

    mode = 'missing_id_token';
    const loginResp2 = await handler(new Request('https://memcut.com/api/auth/login'));
    const state2 = new URL(loginResp2.headers.get('location')!).searchParams.get('state')!;
    const flowCookieVal2 = extractCookieValue(loginResp2.headers.getSetCookie(), OAUTH_FLOWS_COOKIE)!;
    const missingIdTokenCb = await handler(
      new Request(`https://memcut.com/auth/callback?code=plst_cd_2&state=${encodeURIComponent(state2)}`, {
        headers: { cookie: `${OAUTH_FLOWS_COOKIE}=${encodeURIComponent(flowCookieVal2)}` },
      })
    );
    assert.equal(missingIdTokenCb.status, 400);
    const missingIdHtml = await missingIdTokenCb.text();
    assert.match(missingIdHtml, /Missing OIDC ID token/i);

    mode = 'slo_revoked';
    const validAccess = await fixture.sign({
      iss: 'https://plasticin.com',
      sub: TEST_SUB,
      aud: 'https://api.memcut.com',
      azp: 'memcut-web',
      sid: 'fam-revoked-1',
      email: 'founder@plasticin.com',
      iat: FIXED_NOW_SEC - 10,
      exp: FIXED_NOW_SEC + 3600,
    });
    const sloResp = await handler(
      new Request('https://memcut.com/api/auth/me?check_slo=1', {
        headers: {
          cookie: `${ACCESS_TOKEN_COOKIE}=${encodeURIComponent(validAccess)}; ${ID_TOKEN_COOKIE}=idtok; ${REFRESH_TOKEN_COOKIE}=plst_rt_revoked_123456`,
        },
      })
    );
    assert.equal(sloResp.status, 200);
    const sloJson = (await sloResp.json()) as { authenticated: boolean; user: unknown };
    assert.equal(sloJson.authenticated, false);
    assert.equal(sloJson.user, null);
    const sloSetCookies = sloResp.headers.getSetCookie();
    assert.ok(sloSetCookies.some((c) => c.startsWith(`${ACCESS_TOKEN_COOKIE}=;`) && c.includes('Max-Age=0')));
    assert.ok(sloSetCookies.some((c) => c.startsWith(`${ID_TOKEN_COOKIE}=;`) && c.includes('Max-Age=0')));
    assert.ok(sloSetCookies.some((c) => c.startsWith(`${REFRESH_TOKEN_COOKIE}=;`) && c.includes('Max-Age=0')));
    assert.ok(sloSetCookies.some((c) => c.startsWith(`${CALLBACK_ACK_COOKIE}=;`) && c.includes('Max-Age=0')));
  });

  it('deduplicates concurrent callback exchanges and recovers Back/Refresh replay via plst_cb_ack', async () => {
    const fixture = await generateEs256Fixture();
    let tokenExchangeCount = 0;
    let nonceCapture = '';

    const customFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://plasticin.com/.well-known/jwks.json') {
        return Response.json({ keys: [fixture.publicJwk] });
      }
      if (url === 'https://plasticin.com/api/oauth/token') {
        tokenExchangeCount += 1;
        if (tokenExchangeCount > 1) {
          return Response.json(
            { error: 'invalid_grant', error_description: 'Authorization code has already been redeemed.' },
            { status: 400 }
          );
        }
        const body = JSON.parse(String(init?.body || '{}')) as { code?: string };
        assert.equal(body.code, 'plst_cd_concurrent_1');
        await new Promise((resolve) => setTimeout(resolve, 25));
        const accessToken = await fixture.sign({
          iss: 'https://plasticin.com',
          sub: TEST_SUB,
          aud: 'https://api.memcut.com',
          azp: 'memcut-web',
          email: 'founder@plasticin.com',
          preferred_username: 'founder',
          iat: FIXED_NOW_SEC - 10,
          exp: FIXED_NOW_SEC + 3600,
        });
        const idToken = await fixture.sign({
          typ: 'id+jwt',
          iss: 'https://plasticin.com',
          sub: TEST_SUB,
          aud: 'memcut-web',
          nonce: nonceCapture,
          email: 'founder@plasticin.com',
          preferred_username: 'founder',
          iat: FIXED_NOW_SEC - 10,
          exp: FIXED_NOW_SEC + 3600,
        });
        return Response.json({
          access_token: accessToken,
          id_token: idToken,
          refresh_token: 'plst_rt_memcut_concurrent_1',
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const handler = createMemcutAuthHandler({ fetchFn: customFetch, nowMs: () => FIXED_NOW_MS });
    const loginResp = await handler(new Request('https://memcut.com/api/auth/login?next=/journal'));
    const authorizeUrl = new URL(loginResp.headers.get('location')!);
    const state = authorizeUrl.searchParams.get('state')!;
    nonceCapture = authorizeUrl.searchParams.get('nonce')!;
    const flowCookieVal = extractCookieValue(loginResp.headers.getSetCookie(), OAUTH_FLOWS_COOKIE)!;

    const cbUrl = `https://memcut.com/auth/callback?code=plst_cd_concurrent_1&state=${encodeURIComponent(state)}`;
    const reqInit: RequestInit = {
      headers: { cookie: `${OAUTH_FLOWS_COOKIE}=${encodeURIComponent(flowCookieVal)}` },
    };

    const [r1, r2] = await Promise.all([
      handler(new Request(cbUrl, reqInit)),
      handler(new Request(cbUrl, reqInit)),
    ]);

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(tokenExchangeCount, 1);

    const setCookies = r1.headers.getSetCookie();
    const accessCookie = extractCookieValue(setCookies, ACCESS_TOKEN_COOKIE)!;
    const cbAckCookie = extractCookieValue(setCookies, CALLBACK_ACK_COOKIE)!;
    assert.ok(accessCookie);
    assert.ok(cbAckCookie);

    // Browser Back/Refresh replay when flow slot has already been consumed still succeeds if cb_ack + verified token present
    const replayResp = await handler(
      new Request(cbUrl, {
        headers: {
          cookie: `${ACCESS_TOKEN_COOKIE}=${encodeURIComponent(accessCookie)}; ${CALLBACK_ACK_COOKIE}=${encodeURIComponent(cbAckCookie)}`,
        },
      })
    );
    assert.equal(replayResp.status, 200);
    assert.equal(tokenExchangeCount, 1);
  });
});
