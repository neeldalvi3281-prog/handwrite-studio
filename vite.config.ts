import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    target: 'es2022',
    assetsInlineLimit: 4096,
    reportCompressedSize: true,
    sourcemap: false,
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
});
