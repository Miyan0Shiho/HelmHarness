/** Build the local client plugins into module-loader factory bundles. */
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(join(here, '..'))

const plugins = [
  {
    id: '@helmharness/production',
    entry: join(webRoot, 'src', 'production', 'client.tsx'),
    outfile: join(webRoot, 'src', 'production', 'client.bundle.js'),
  },
  {
    id: '@helmharness/mcp',
    entry: join(webRoot, 'src', 'mcp', 'client.tsx'),
    outfile: join(webRoot, 'src', 'mcp', 'client.bundle.js'),
  },
] as const

for (const plugin of plugins) {
  await build({
    entryPoints: [plugin.entry],
    outfile: plugin.outfile,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    sourcemap: false,
    minify: false,
    legalComments: 'none',
    external: [
      'react',
      'react/jsx-runtime',
      'react-dom',
      '@deepseek-ai/dsh-client-ui-primitives',
      'zod',
    ],
    define: { 'process.env.NODE_ENV': '"production"' },
    banner: {
      js: "window.__ModuleLoader__.load({ id: '" + plugin.id + "', factory: (require) => { var module = { exports: {} }; var exports = module.exports;",
    },
    footer: { js: 'return module.exports; } });' },
  })
  console.log('built ' + plugin.outfile)
}
