import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const src = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url))

// The shell is the real `@deepseek-ai/dsh-client-web` package; plugin bundles stay
// outside this build and are served from their published `lib/client.js` files.
export default defineConfig({
  plugins: [react()],
  resolve: {
    dedupe: ['react', 'react-dom'],
    // Upstream apps/web does the same: browser boot supplies loader.internal before
    // importing plugin entries, so the Node filesystem resolver must never run.
    alias: [{ find: /^node:module$/, replacement: src('./src/node-module-stub.ts') }],
  },
  define: {
    'process.env': '{}',
    // Vendored loader: fromInternal() probes the Node major; "0.0.0" takes
    // neither branch and leaves the internal slot for the client module loader.
    'process.versions.node': '"0.0.0"',
    'process.execArgv': '[]',
    'process.platform': '"browser"',
    'process.env.CORDIS_SHARED': 'undefined',
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    manifest: true,
    chunkSizeWarningLimit: 4000,
  },
})
