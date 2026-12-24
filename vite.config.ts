import { defineConfig } from 'vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'
import { visualizer } from 'rollup-plugin-visualizer'
import path from 'path'
import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

// Inline build-identifying constants at config-load time so they land in
// the bundle as statically-inlined strings (no runtime JSON import, no
// extra network cost on the PWA critical path).
//
// `__APP_VERSION__` is the short git hash of HEAD — uniquely identifies
// every commit, much more useful than `package.json.version` (which never
// changed: it was stuck at 0.0.0 forever). Used as Sentry release tag so
// each error gets bucketed to a specific commit and as the user-visible
// version on AccountPage's footer.
//
// `__BUILD_DATE__` is timestamp with minute resolution so multiple builds
// on the same day are distinguishable.
function getGitHash(): string {
  try {
    const hash  = execSync('git rev-parse --short HEAD').toString().trim()
    // Append `-dirty` if working tree has uncommitted changes so we don't
    // claim a clean commit hash for an in-progress build.
    const dirty = execSync('git status --porcelain').toString().trim().length > 0
    return dirty ? `${hash}-dirty` : hash
  } catch {
    return 'dev'
  }
}
const gitHash   = getGitHash()
const buildDate = new Date().toISOString().slice(0, 16).replace('T', ' ')

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(gitHash),
    __BUILD_DATE__:  JSON.stringify(buildDate),
    // Sentry tree-shake flags. The SDK gates its replay + debug code
    // behind these globals at build time -- substituting `false` here
    // lets Rollup eliminate the unreachable branches. Belt-and-
    // suspenders with services/sentry.ts not even importing the
    // replay/tracing integrations: this flag is a defensive guard in
    // case a future Sentry version adds replay code paths that bypass
    // the integrations array. Tracing is ALSO stripped (no integration
    // imported); the SDK exposes no __SENTRY_TRACING__ build flag, but
    // the destructured dynamic import in sentry.ts excludes its
    // exports from the chunk.
    // See: https://docs.sentry.io/platforms/javascript/configuration/tree-shaking/
    __SENTRY_REPLAY__: 'false',
    __SENTRY_DEBUG__:  'false',
  },
  plugins: [
    react(),
    // React Compiler integration. @vitejs/plugin-react v6 dropped its
    // inline `babel` option (Babel is no longer a dependency of the
    // plugin itself — JSX runs through Oxc in Rust). The supported
    // path is a separate `@rolldown/plugin-babel` pass that consumes
    // `reactCompilerPreset()` — the preset returns both a babel preset
    // and a rolldown filter/applyToEnvironmentHook/optimizeDeps block,
    // so the compiler only touches client-side React modules and the
    // optimizeDeps bundling picks up `react/compiler-runtime` for free.
    babel({ presets: [reactCompilerPreset({ target: '19' })] }),
    tailwindcss(),
    // Conditional preconnect + modulepreload for Firestore. An inline script runs
    // synchronously during HTML parse, reads the `tripmate.auth.hint`
    // localStorage marker (set by useAuth on sign-in / cleared on
    // sign-out), and only then warms the Firestore origin and appends
    // <link rel="modulepreload"> for the firestore chunk. Two layers
    // must agree with main.tsx's
    // `if (readAuthHint())` gate around `void getFirebase()`:
    //
    //   - Hinted (returning signed-in user): preconnect + preload fire
    //     during HTML parse → chunk downloads in parallel with main.js →
    //     first useMyTrips()'s firestore needs land hot.
    //   - Unhinted (first visit / demo / signed-out): Firestore is neither
    //     preconnected nor preloaded AND main.tsx skips `void getFirebase()`, so the
    //     104 KB gz vendor-firebase-firestore chunk doesn't even get
    //     downloaded until the user explicitly signs in. Closes the
    //     "demo browser pays signed-in bandwidth" gap.
    //
    // Why an inline script instead of static <link> hints:
    //   - Static hints fire unconditionally; unhinted visitors would still
    //     pay the connection setup, while modulepreload would additionally
    //     reserve bandwidth and warm the parse cache.
    //   - <link rel="prefetch"> downgrades to "low-priority idle" which
    //     hurts hinted users' first-paint.
    //   - SSR / per-user HTML would be cleanest but we're a pure SPA.
    //
    // Auth SDK and Sentry are intentionally NOT preloaded here for
    // separate reasons (see the previous version of this comment block
    // — preserved in git history).
    (() => {
      // CSP allows the inline script below by its sha256, which changes with
      // every build (chunk names are hashed) — so the hash is stamped into
      // the BUILT dist/_headers, never into public/_headers.
      let outDir = 'dist'
      let inlineScript: string | null = null
      return {
      name: 'preload-firebase-chunks',
      configResolved(config: { root: string; build: { outDir: string } }) {
        outDir = path.resolve(config.root, config.build.outDir)
      },
      closeBundle() {
        const headersPath = path.join(outDir, '_headers')
        if (!inlineScript || !existsSync(headersPath)) return
        const hash = createHash('sha256').update(inlineScript).digest('base64')
        const headers = readFileSync(headersPath, 'utf8')
        const stamped = headers.replace("script-src 'self'", `script-src 'self' 'sha256-${hash}'`)
        if (stamped === headers) throw new Error('preload-firebase-chunks: script-src not found in _headers')
        writeFileSync(headersPath, stamped)
      },
      // Same policy as production, plus the local emulators / Worker, so a
      // source the policy forgets fails here and not on the live site.
      configurePreviewServer(server) {
        const policy = /Content-Security-Policy: (.+)/.exec(readFileSync(path.join(outDir, '_headers'), 'utf8'))?.[1]
        if (!policy) throw new Error('preload-firebase-chunks: Content-Security-Policy not found in _headers')
        const local = policy.trim().replace('connect-src', 'connect-src http://127.0.0.1:*')
        server.middlewares.use((_req, res, next) => {
          res.setHeader('Content-Security-Policy', local)
          next()
        })
      },
      transformIndexHtml: {
        order: 'post',
        handler(html, ctx) {
          if (!ctx.bundle) return html
          const targets: string[] = []
          for (const [fileName, chunk] of Object.entries(ctx.bundle)) {
            if (chunk.type !== 'chunk') continue
            if (/vendor-firebase-(?:core|firestore)/.test(fileName)) targets.push(fileName)
          }
          if (targets.length === 0) return html
          // JSON.stringify each path so the inline JS sees properly
          // quoted string literals (and we escape any odd chars Vite
          // might mint into the chunk filename).
          const hrefs = JSON.stringify(targets.map(f => `/${f}`))
          // Inline script — minified by hand because vite's HTML pass
          // doesn't run our terser config over transformIndexHtml output.
          // try/catch guards against private-mode / SSR localStorage throws.
          const body = `(function(){try{if(localStorage.getItem('tripmate.auth.hint')==='1'){var p=document.createElement('link');p.rel='preconnect';p.href='https://firestore.googleapis.com';p.crossOrigin='';document.head.appendChild(p);var hs=${hrefs};for(var i=0;i<hs.length;i++){var l=document.createElement('link');l.rel='modulepreload';l.href=hs[i];l.crossOrigin='';document.head.appendChild(l);}}}catch(e){}})();`
          inlineScript = body
          return html.replace('</head>', `    <script>${body}</script>\n  </head>`)
        },
      },
      }
    })(),
    // Data files pdf.js fetches on demand (URLs in src/utils/pdfJs.ts): cmaps
    // for CJK PDFs that don't embed their encoding, wasm for JPEG 2000 /
    // JBIG2 images. Copied from the package so they always match its version.
    {
      name: 'pdfjs-data',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          req.url = req.url?.replace(/^\/pdfjs\//, '/node_modules/pdfjs-dist/')
          next()
        })
      },
      writeBundle({ dir }) {
        if (!dir) throw new Error('pdfjs-data: no output directory')
        for (const data of ['cmaps', 'wasm']) {
          cpSync(
            path.resolve(import.meta.dirname, 'node_modules/pdfjs-dist', data),
            path.join(dir, 'pdfjs', data),
            { recursive: true },
          )
        }
      },
    },
    // Bundle visualiser. Off by default; opt-in via `ANALYZE=1 npm run build`
    // so the normal build stays fast and doesn't open browser tabs.
    ...(process.env.ANALYZE
      ? [visualizer({
          filename: 'stats.html',
          open:     true,
          gzipSize: true,
          brotliSize: true,
        })]
      : []),
    VitePWA({
      strategies: 'injectManifest',
      // Manifest icons are fetched by the OS installer, not by the app shell;
      // precaching them made every install download ~400 KB of PNGs twice.
      includeManifestIcons: false,
      srcDir:    'src',
      filename:  'sw.ts',
      // `prompt` keeps the new SW in "waiting" state until the user clicks
      // "reload" in PwaUpdatePrompt. Prevents silent mid-session reloads
      // that would wipe any in-progress form edits.
      registerType: 'prompt',
      // Bundle these into the precache so the install prompt can fetch
      // them, and so the SW serves them offline (favicon shows in the
      // tab even with no network).
      includeAssets: [
        'favicon.svg',
        'favicon-16x16.png',
        'favicon-32x32.png',
        'apple-touch-icon.png',
      ],
      manifest: {
        name: 'TripMate - 旅遊行程助手',
        short_name: 'TripMate',
        description: '與旅伴共同規劃旅遊行程',
        theme_color: '#6B7C5E',
        background_color: '#FAF7F2',
        display: 'standalone',
        orientation: 'portrait',
        scope: '/',
        share_target: {
          action: '/bookings',
          method: 'GET',
          params: {
            title: 'title',
            text:  'text',
            url:   'url',
          },
        },
        // Always boot a fresh launch into /schedule. Resume-from-background
        // can't be controlled from the manifest (the OS picks whatever URL
        // was last visible), so the App-entry redirect in App.tsx handles
        // that path; this manifest line is the cold-start half.
        start_url: '/schedule',
        // Three entries instead of overloading one with `purpose: 'any
        // maskable'`. Splitting them lets each variant be art-directed:
        //   - any:      full-bleed icon (Windows / macOS / Chromebook)
        //   - maskable: padded variant on the cream background_color so
        //               Android adaptive-icon shapes (circle / squircle /
        //               teardrop) don't crop into the styled card.
        icons: [
          { src: 'pwa-192x192.png',          sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: 'pwa-512x512.png',          sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: 'pwa-maskable-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
        // Chunks excluded from the SW install-time precache. Each one
        // has a runtime route in src/sw.ts so opted-in / signed-in users
        // still get a populated cache after first use; demo / first-visit /
        // signed-out users pay zero bandwidth for chunks they never import.
        //
        // - vendor-sentry-*: dynamically imported via
        //   requestIdleCallback in services/sentry.ts. Precaching would
        //   defeat the idle deferral.
        // - vendor-firebase-*:
        //   loaded on demand by getFirebase() / getFirebaseAuth(),
        //   gated in main.tsx by readAuthHint() (firestore) and by
        //   useAuth's lazy init (auth). Without exclusion the SW
        //   install would background-fetch these for EVERY first
        //   visitor including demo users, defeating the conditional
        //   modulepreload + the runtime auth-hint gate. Found in
        //   2026-05-22 review: HTML preload was correctly skipped but
        //   precache silently re-introduced the 150KB+gz download.
        // - vendor-firebase-messaging-*: loaded only after notification
        //   opt-in / granted permission. Precaching it would make every PWA
        //   install pay for push code even when notifications stay off.
        // - jsQR-*: fallback decoder for browsers without native
        //   BarcodeDetector. Loaded only when opening the QR scanner on an
        //   unsupported browser; precaching would make native-capable
        //   Android/Chromium installs pay for fallback code they never run.
        globIgnores: [
          // Operational compatibility state must always come from the
          // network. Keep this explicit even though today's globPatterns do
          // not include JSON, so a future broadening cannot precache it.
          '**/compatibility.json',
          '**/vendor-sentry-*.js',
          '**/vendor-firebase-*.js',
          '**/jsQR-*.js',
          // Install-time icons (see includeManifestIcons above).
          '**/pwa-*.png',
          // pdf.js is only needed for PDF upload validation / preview. Its
          // ~124 KB gz runtime must not compete with the app shell during a
          // fresh PWA install; src/sw.ts caches it after first use instead.
          '**/vendor-pdfjs-*.js',
          '**/vendor-react-pdf-*.js',
          '**/PdfPreview-*.js',
          '**/pdfjs/**',
          // Standalone online-first routes stay runtime-cached. The five core
          // tabs and their static dependencies remain in precache so every
          // installed PWA tab opens offline even before its first visit.
          '**/InvitePage-*.js',
          '**/PastLodgingPage-*.js',
          '**/SocialCirclePage-*.js',
          // Debug-only; precaching would defeat the runtime gate even though
          // the entry bundle stays split.
          '**/webVitalsDebug-*.js',
          // Mapbox is only needed after opening a route preview. Keeping its
          // ~500 KB gzipped engine out of precache preserves the lazy-load
          // boundary; src/sw.ts caches these hashed assets after first use.
          '**/mapbox-gl-*.js',
          '**/RoutePreviewMap-*.js',
          '**/RoutePreviewMap-*.css',
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
  // Force-pre-bundle lucide-react: it ships as a barrel re-exporting ~1900
  // individual icon ESM files, and without pre-bundling Vite's dev server
  // walks every file on cold start (~2-3s slower). Prod is unaffected —
  // Rollup tree-shakes correctly because the package has `sideEffects: false`.
  optimizeDeps: {
    include: ['lucide-react'],
  },
  build: {
    // Vite preloads dynamic-import dependencies by default -- the chunk
    // is still fetched on initial page load via <link modulepreload>,
    // defeating sentry.ts's requestIdleCallback deferral. Filter the
    // vendor-sentry chunk out of every entry's preload list so it
    // actually waits for idle.
    modulePreload: {
      resolveDependencies: (_filename, deps) =>
        deps.filter(d => !/vendor-sentry/.test(d)),
    },
    rollupOptions: {
      // Suppress rolldown's `[PLUGIN_TIMINGS] Warning: significant time
      // in @rolldown/plugin-babel`. React Compiler does its work inside
      // that Babel pass (presets: [reactCompilerPreset(...)]) so the
      // "significant time" is the compiler analysing every React file
      // -- working as designed, not a misconfiguration. The check is
      // useful for catching accidentally-slow custom plugins; for this
      // expected-heavy known one it's just noise on every build.
      checks: { pluginTimings: false },
      output: {
        // Stable names for vendor chunks the modulepreload plugin above
        // can target. Splitting Sentry off keeps it out of the main
        // bundle (~26 KB gz post-replay+tracing strip) AND lets it be
        // excluded from the SW precache so it actually defers to idle.
        // The chunk does NOT download in parallel via modulepreload --
        // the resolveDependencies hook below explicitly filters it out
        // so the dynamic import in services/sentry.ts is the only
        // trigger.
        // Rolldown's legacy `manualChunks` compatibility layer recursively
        // captures dependencies. For a lazy pdf.js import that pulled Vite's
        // shared preload helper into vendor-pdfjs, making /schedule preload the
        // entire PDF runtime. Native code-splitting groups let us keep stable
        // vendor names while capturing only the explicitly matched packages.
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [{
            name: id => {
              if (id.includes('@firebase/firestore') || id.includes('firebase/firestore'))
                return 'vendor-firebase-firestore'
              if (id.includes('@firebase/auth') || id.includes('firebase/auth'))
                return 'vendor-firebase-auth'
              if (id.includes('@firebase/messaging') || id.includes('firebase/messaging'))
                return 'vendor-firebase-messaging'
              if (/node_modules[\\/]@firebase[\\/](?:app|component|logger|util)[\\/]/.test(id)
                || /node_modules[\\/]firebase[\\/]app(?:[\\/]|$)/.test(id))
                return 'vendor-firebase-core'
              if (/node_modules[\\/]@firebase[\\/]webchannel-wrapper[\\/]/.test(id))
                return 'vendor-firebase-firestore'
              // Firestore's only static consumer of re2js; left ungrouped it
              // became a shared chunk outside the vendor-firebase-* precache
              // exclusion and every first visitor downloaded it.
              if (/node_modules[\\/]re2js[\\/]/.test(id))
                return 'vendor-firebase-firestore'
              if (/node_modules[\\/]@firebase[\\/]installations[\\/]/.test(id))
                return 'vendor-firebase-messaging'
              // `pdf.worker.min.mjs?url` only exports the worker asset URL.
              // Grouping that tiny virtual module with pdf.js makes every
              // importer of the URL statically pull in the full PDF runtime.
              if (id.includes('pdfjs-dist') && !id.includes('?'))
                return 'vendor-pdfjs'
              if (id.includes('react-pdf')
                || /node_modules[\\/](?:clsx|dequal|make-cancellable-promise|make-event-props|merge-refs|tiny-invariant|warning)(?:[\\/]|$)/.test(id))
                return 'vendor-react-pdf'
              if (id.includes('@sentry'))
                return 'vendor-sentry'
              return null
            },
            priority: 10,
          }],
        },
      },
    },
  },
})
