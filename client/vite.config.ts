import { defineConfig, type Plugin, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Ensures SPA history fallback for `/r/<roomId>` and `/room/<roomId>` routes
 * in both `vite` dev and `vite preview`, even if a roomId contains dots.
 */
function roomRouteSpaFallback(): Plugin {
  const rewriteRoomPath = (
    req: { url?: string; headers?: { accept?: string } },
    _res: unknown,
    next: () => void,
  ): void => {
    const url = req.url ?? '';
    const pathname = url.split('?')[0];
    const acceptsHtml = req.headers?.accept?.includes('text/html') ?? true;
    if (acceptsHtml && /^\/(r|room)\/[^/]+/.test(pathname)) {
      req.url = '/index.html';
    }
    next();
  };

  return {
    name: 'warpmesh-room-spa-fallback',
    configureServer(server) {
      server.middlewares.use(rewriteRoomPath);
    },
    configurePreviewServer(server) {
      server.middlewares.use(rewriteRoomPath);
    },
  };
}

const signalingProxy: Record<string, ProxyOptions> = {
  '/ws': {
    target: process.env.VITE_SIGNALING_PROXY_TARGET ?? 'ws://127.0.0.1:8787',
    ws: true,
    changeOrigin: true,
    rewrite: (path) => path,
    configure: (proxy) => {
      proxy.on('error', (err, req) => {
        console.warn(
          `[WarpMesh Proxy] WebSocket proxy error for ${req?.url ?? '/ws'}: ${err.message}`,
        );
      });
      proxy.on('proxyReqWs', (_proxyReq, _req, socket) => {
        socket.on('error', (err) => {
          console.warn(`[WarpMesh Proxy] Upgraded socket error: ${err.message}`);
        });
      });
    },
  },
  '/health': {
    target: process.env.VITE_SIGNALING_HTTP_TARGET ?? 'http://127.0.0.1:8787',
    changeOrigin: true,
    rewrite: (path) => path,
    configure: (proxy) => {
      proxy.on('error', (err) => {
        console.warn(`[WarpMesh Proxy] /health proxy error: ${err.message}`);
      });
    },
  },
};

export default defineConfig({
  appType: 'spa',
  plugins: [react(), roomRouteSpaFallback()],
  worker: {
    format: 'es',
  },
  server: {
    port: 5173,
    proxy: signalingProxy,
  },
  preview: {
    port: 4173,
    proxy: signalingProxy,
  },
});
