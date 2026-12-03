/** Build the local client plugins into module-loader factory bundles. */
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(join(here, '..'))
const outfile = join(webRoot, 'src', 'production', 'client.bundle.js')

await build({
  entryPoints: [join(webRoot, 'src', 'production', 'client.tsx')],
  outfile,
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
    js: "window.__ModuleLoader__.load({ id: '@helmharness/production', factory: (require) => { var module = { exports: {} }; var exports = module.exports;",
  },
  footer: { js: 'return module.exports; } });' },
})
console.log('built ' + outfile)
