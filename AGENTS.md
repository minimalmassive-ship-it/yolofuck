# Memcut Engineering & Security Standards (`AGENTS.md`)

## 1. Visual Styling & Brand Constraints
- Maintain Memcut's dark studio aesthetic with high-contrast monochrome surfaces and Lime Chrome (`#c8f72c`) highlights.
- Strictly avoid purple, violet, magenta, or indigo hues anywhere in the UI.
- Never use ALL-CAPS words in typography, labels, badges, or code identifiers outside recognized technical acronyms (API, HTTP, MCP, OWASP, IAM, JWT, PKCE, SSO, OIDC, BFF, PWA, RLS, SQL, URL, ID, UI, UX).

## 2. Code Quality & Verification Invariant
- Zero mock facades, `@ts-ignore`, or `any` types.
- Always run local build and verification (`npm run build`, `npm run lint`, unit tests) before pushing or declaring work done.
- Whenever any SQL change or migration is added or modified, display the full SQL script verbatim in the chat output.

## 3. Unified Plasticin Session Contract & Ecosystem Auth Parity
- All ecosystem applications (`Plasticin`, `Ideanite`, `ArchiMantis`, `Memcut`, `NanCat`, `Woobsy`) authenticate exclusively via Central `Plasticin ID` (`https://plasticin.com/api/oauth/*` and `https://id.plasticin.com`) and enforce the identical `OAuth 2.1 BFF` session contract:
  1. Server-initiated `PKCE S256`, opaque `state`, and `OIDC nonce` stored in bounded multi-transaction `HttpOnly; Secure; SameSite=Lax` cookies (`plasticin_oauth_flows`, max 3 slots per origin, 300s TTL).
  2. Server-side `/auth/callback` exchange and cryptographic `ES256` `JWKS` + `nonce` verification, persisting `refresh_token` (`plst_rt_*`) strictly inside `HttpOnly; Secure; SameSite=Lax` domain cookies (never in `localStorage` or JS-readable cookies).
  3. Uniform `/api/auth/me` session hydration/rotation and `/api/auth/logout` upstream revocation plus client resume listeners (`visibilitychange`, `focus`, `pageshow`, `storage`, `BroadcastChannel`) so `PWA` windows immediately synchronize after `Chrome Custom Tab` login without re-triggering redirects.
  4. No per-app OAuth or `PWA` workarounds; session updates apply uniformly across the entire Plasticin ecosystem.
