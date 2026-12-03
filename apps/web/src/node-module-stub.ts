/**
 * Browser stand-in for `node:module`, required by the vendored Cordis loader.
 * The loader's filesystem resolver is never reached in browser boot; this stub
 * fails loud if that assumption changes.
 */
export const createRequire = (): never => {
  throw new Error('node:module is not available in the browser')
}

export type LoadHookContext = never
