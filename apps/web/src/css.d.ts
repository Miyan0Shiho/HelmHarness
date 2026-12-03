/** Vite resolves stylesheet side-effect imports; this keeps tsc aware of them. */
declare module '*.css' {
  const content: string
  export default content
}
