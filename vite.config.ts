import react from '@vitejs/plugin-react'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { defineConfig, type Plugin } from 'vite'

function localAuthBffPlugin(): Plugin {
  return {
    name: 'local-plasticin-bff-auth',
    configureServer(server) {
      server.middlewares.use(async (req: IncomingMessage, res: ServerResponse, next) => {
        const rawUrl = req.url || '/';
        const pathname = rawUrl.split('?')[0];
        if (
          pathname !== '/api/auth/login' &&
          pathname !== '/api/auth/me' &&
          pathname !== '/api/auth/logout' &&
          pathname !== '/api/auth' &&
          pathname !== '/auth/callback'
        ) {
          return next();
        }
        try {
          const mod = (await server.ssrLoadModule('/api/auth.ts')) as {
            default: (request: Request) => Promise<Response>;
          };
          const host = req.headers.host || 'localhost:5175';
          const fullUrl = new URL(rawUrl, `http://${host}`);
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === 'string') headers.set(k, v);
            else if (Array.isArray(v)) headers.set(k, v.join(', '));
          }
          let bodyBuf: Buffer | undefined;
          if (req.method && req.method !== 'GET' && req.method !== 'HEAD') {
            const chunks: Buffer[] = [];
            for await (const chunk of req) {
              chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
            }
            bodyBuf = Buffer.concat(chunks);
          }
          const webReq = new Request(fullUrl.toString(), {
            method: req.method || 'GET',
            headers,
            body: bodyBuf && bodyBuf.length > 0 ? new Uint8Array(bodyBuf) : undefined,
          });
          const webRes = await mod.default(webReq);
          res.statusCode = webRes.status;
          webRes.headers.forEach((value, key) => {
            if (key.toLowerCase() !== 'set-cookie') {
              res.setHeader(key, value);
            }
          });
          const setCookies = webRes.headers.getSetCookie();
          if (setCookies.length > 0) {
            res.setHeader('Set-Cookie', setCookies);
          }
          const ab = await webRes.arrayBuffer();
          res.end(Buffer.from(ab));
        } catch (err) {
          next(err as Error);
        }
      });
    },
  };
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), localAuthBffPlugin()],
  server: {
    port: 5175,
    strictPort: true,
  },
})
