// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Ben Richardson <hi@ben.gy>
// Additional terms apply under AGPL-3.0 section 7(b) — see ADDITIONAL-TERMS.md

import { defineConfig } from 'vitest/config';
import { VitePWA } from 'vite-plugin-pwa';

const DESCRIPTION =
  "Read a PDF's production chain and recover the earlier versions still buried inside it.";

export default defineConfig({
  base: '/',
  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          // pdf.js goes in its own chunk, for a reason that is about the
          // privacy claim rather than about load time.
          //
          // scripts/gate.mjs greps the shipped bundle and fails the build if
          // first-party code contains an upload API. pdf.js legitimately
          // carries an XMLHttpRequest transport for the case where it is
          // handed a URL — which this tool never does: it passes bytes, sets
          // `useWorkerFetch: false`, and never gives pdf.js a network target.
          // Bundled together, that dead transport would either fail the gate
          // or force it to be loosened over the whole application. Split
          // apart, the gate can exempt the one file it applies to and keep
          // checking every line that is actually ours.
          if (id.includes('node_modules/pdfjs-dist')) return 'pdfjs';
          return undefined;
        },
      },
    },
  },
  esbuild: {
    // The files this tool opens are payslips, bank statements and tenancy
    // applications. A stray debug line would print somebody's salary and
    // address into the developer console of a machine that is very often not
    // theirs — a letting agent's, an HR laptop's. `drop` removes every
    // console.* at build time and scripts/gate.mjs then asserts none survived.
    drop: ['console', 'debugger'],
  },
  worker: {
    format: 'es',
  },
  optimizeDeps: {
    // pdf.js ships its worker as a separate ESM entry; letting the dep
    // optimiser rewrite it produces a worker that cannot find its own globals.
    exclude: ['pdfjs-dist'],
  },
  plugins: [
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'apple-touch-icon.png', 'robots.txt', 'sitemap.xml'],
      workbox: {
        // `pdf` is here for public/samples/**: a tool that claims to work
        // offline and whose only zero-friction entry point 404s when offline is
        // not offline. `mjs` is here for the pdf.js worker.
        globPatterns: ['**/*.{js,mjs,css,html,svg,png,ico,txt,xml,json,webmanifest,pdf}'],
        globIgnores: ['**/*.map'],
        // pdf.js is a large chunk and the samples are a few hundred KB each;
        // the default 2 MB cap would silently drop them from the manifest and
        // the offline claim would quietly stop being true.
        maximumFileSizeToCacheInBytes: 12 * 1024 * 1024,
        // NO runtimeCaching. workbox-expiration pulls IndexedDB into the
        // bundle, which would falsify the "nothing is written to disk" line in
        // the privacy modal. scripts/gate.mjs asserts IndexedDB, OPFS and
        // localStorage stayed out of dist/**/*.js.
      },
      manifest: {
        id: '/',
        name: 'peelback — read a PDF’s production chain',
        short_name: 'peelback',
        description: DESCRIPTION,
        start_url: '/',
        scope: '/',
        display: 'standalone',
        theme_color: '#fbfaf8',
        background_color: '#fbfaf8',
        categories: ['utilities', 'productivity', 'business'],
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          { src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png', purpose: 'any' },
          { src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
        ],
      },
    }),
  ],
  test: {
    // Every engine module is a pure function over typed arrays, so the suite
    // runs in Node with no DOM.
    environment: 'node',
    globals: true,
    testTimeout: 60_000,
  },
});
