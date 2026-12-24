import { defineConfig } from 'vite';

// The page lives in web/ and builds to dist/, which server.mjs serves.
// `npm run dev`: Vite serves the page and forwards /api to server.mjs (npm start, port 4960).
// The site's path, the same as BASE_PATH in server.mjs.
const base = `${(process.env.BASE_PATH ?? '/chainMRR').replace(/\/$/, '')}/`;

export default defineConfig({
  root: 'web',
  base,
  build: { outDir: '../dist', emptyOutDir: true },
  server: { proxy: { [`${base}api`]: 'http://localhost:4960' } },
});
