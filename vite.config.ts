import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { defineConfig, type Connect, type Plugin } from 'vite';

// Vite 8 ESM config has no `__dirname`; derive it.
const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Lightweight multi-page route: serve `/studio` and `/studio/` as
 * `/studio.html` identically for `vite dev`, `vite preview`, and production
 * (Vercel rewrites cover production too; harmless here).
 */
function studioRoute(): Plugin {
  const rewrite = (middlewares: Connect.Server): void => {
    middlewares.use((req, _res, next) => {
      if (req.url === undefined) {
        next();
        return;
      }
      const [pathname, ...rest] = req.url.split('?');
      const query = rest.length > 0 ? `?${rest.join('?')}` : '';
      if (pathname === '/studio' || pathname === '/studio/') {
        req.url = `/studio.html${query}`;
      }
      next();
    });
  };
  return {
    name: 'studio-route',
    configureServer(server) {
      rewrite(server.middlewares);
    },
    configurePreviewServer(server) {
      rewrite(server.middlewares);
    },
  };
}

export default defineConfig({
  build: {
    target: 'es2022',
    assetsInlineLimit: 4096,
    reportCompressedSize: true,
    sourcemap: false,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        studio: resolve(__dirname, 'studio.html'),
      },
    },
  },
  server: {
    port: 5173,
    open: false,
  },
  // ES modules let the export worker share jspdf/opentype chunks with the app
  // instead of inlining a second ~1 MB copy.
  worker: {
    format: 'es',
  },
  plugins: [studioRoute()],
});
