/**
 * Pure presentation helpers for the browser panel. No React or DOM globals
 * beyond the values passed in, so the same mapping can be exercised in tests.
 */
import type { BrowserControl, BrowserStatus, BrowserView, BrowserViewport } from '../../shared/browser-contract.ts'

export interface RectLike {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export interface ViewportPoint {
  readonly x: number
  readonly y: number
}

/** Copy shown in the status rail for each lifecycle state. */
export function statusCopy(status: BrowserStatus): { readonly label: string; readonly hint: string } {
  switch (status) {
    case 'stopped': return { label: '浏览器未启动', hint: '启动后，Agent 与你共用这一页' }
    case 'starting': return { label: '正在启动浏览器…', hint: '正在准备受控页面' }
    case 'ready': return { label: '浏览器已就绪', hint: '画面会随操作更新' }
    case 'failed': return { label: '浏览器启动失败', hint: '可以重新尝试启动' }
  }
}

/** Copy shown for the current input owner. */
export function controlCopy(control: BrowserControl): { readonly label: string; readonly hint: string } {
  switch (control) {
    case 'agent': return { label: 'Agent 控制中', hint: '接管后可用鼠标与键盘操作页面' }
    case 'human': return { label: '你正在控制', hint: '点击画面聚焦；中文输入法可直接使用' }
    case 'transitioning': return { label: '正在切换控制…', hint: '输入已暂时禁用，等待新的画面' }
  }
}

/** Short tab label; empty titles fall back to the address host. */
export function tabLabel(title: string, url: string): string {
  const trimmed = title.trim()
  if (trimmed !== '') return trimmed
  try {
    return new URL(url).host
  } catch {
    return url === '' ? '新标签页' : url
  }
}

/**
 * Map a pointer position inside the displayed page image back to viewport CSS
 * pixels. Coordinates are clamped so a click on the hairline edge still lands
 * inside the page.
 */
export function mapPointerToViewport(
  point: { readonly clientX: number; readonly clientY: number },
  image: RectLike,
  viewport: BrowserViewport,
): ViewportPoint | undefined {
  if (image.width <= 0 || image.height <= 0) return undefined
  const relativeX = (point.clientX - image.left) / image.width
  const relativeY = (point.clientY - image.top) / image.height
  if (relativeX < 0 || relativeX > 1 || relativeY < 0 || relativeY > 1) return undefined
  return {
    x: Math.min(viewport.width - 1, Math.max(0, Math.round(relativeX * viewport.width))),
    y: Math.min(viewport.height - 1, Math.max(0, Math.round(relativeY * viewport.height))),
  }
}

/** Fit a viewport inside an available content box, preserving aspect ratio. */
export function fitViewport(viewport: BrowserViewport, width: number, height: number): {
  readonly width: number
  readonly height: number
  readonly scale: number
} {
  if (viewport.width <= 0 || viewport.height <= 0 || width <= 0 || height <= 0) {
    return { width: 0, height: 0, scale: 1 }
  }
  const scale = Math.min(width / viewport.width, height / viewport.height)
  return {
    width: Math.max(1, Math.floor(viewport.width * scale)),
    height: Math.max(1, Math.floor(viewport.height * scale)),
    scale,
  }
}

/** Whether a candidate is a usable http(s) URL, normalized for display. */
function httpUrl(candidate: string): string | undefined {
  try {
    const url = new URL(candidate)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    if (url.hostname === '') return undefined
    return url.toString()
  } catch {
    return undefined
  }
}

/** Normalize typed address text without inventing a search feature. */
export function normalizeAddress(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (/^https?:\/\//iu.test(trimmed)) return httpUrl(trimmed)
  // Reject other explicit schemes instead of turning them into a fake https host.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(trimmed)) return undefined
  if (trimmed.startsWith('localhost') || /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/|$)/u.test(trimmed)) {
    return httpUrl('http://' + trimmed)
  }
  return httpUrl('https://' + trimmed)
}

/** Whether the current view allows the human to act on the page. */
export function canHumanAct(view: BrowserView | undefined, observationReady: boolean, pending: boolean): boolean {
  return view !== undefined
    && view.status === 'ready'
    && view.control === 'human'
    && observationReady
    && !pending
}

/** A compact description of a failure for the panel, never raw internals. */
export function failureMessage(view: BrowserView | undefined, fallback: string | undefined): string {
  if (view?.error !== undefined && view.error !== null) return view.error.message
  return fallback ?? '浏览器暂时不可用'
}
