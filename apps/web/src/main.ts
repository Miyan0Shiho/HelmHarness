/**
 * Browser entry: the real DeepSeek Harness client-web shell.
 *
 * This is the same AppWebEntry the upstream apps/web entry uses; the boot graph
 * and the plugin bundles are served by this repository's local transport.
 * Production and the explicit compatibility fixture supply separate backends.
 */
import '@deepseek-ai/dsh-client-ui-theme/brand-font.css'
import { AppWebEntry } from '@deepseek-ai/dsh-client-web'

const el = document.getElementById('root')
if (el === null) throw new Error('web app: missing #root')

const entry = new AppWebEntry(el)
void entry.run((reason) => {
  console.error('web boot failed', reason)
})
