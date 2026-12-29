import type { BrowserView } from '@helmharness/contracts';

export function sameBrowserPage(left: BrowserView, right: BrowserView): boolean {
  return left.sessionId === right.sessionId && left.pageId === right.pageId
    && left.url === right.url && left.status === right.status && left.control === right.control
    && left.viewport.width === right.viewport.width && left.viewport.height === right.viewport.height;
}

export function sameBrowserTarget(left: BrowserView | null, right: BrowserView | null): boolean {
  return left === right || !!(left && right && left.revision === right.revision && sameBrowserPage(left, right));
}

export function acceptsBrowserView(sessionId: string, current: BrowserView | null, incoming: BrowserView): boolean {
  return incoming.sessionId === sessionId && (!current || incoming.revision > current.revision
    || (incoming.revision === current.revision && incoming.updatedAt >= current.updatedAt));
}

// A confirmed character or wheel event advances the server revision. Only
// consecutive acknowledgements from our own FIFO may continue that gesture.
// Never forward a discrete click, paste or navigation to a different revision.
export type Gesture = 'typing' | 'scroll';
export interface Continuation {
  readonly gesture: Gesture;
  readonly from: number;
  readonly through: BrowserView;
}

export function acknowledgedGesture(
  previous: Continuation | null, gesture: Gesture | undefined, sent: BrowserView | null, reply: BrowserView,
): Continuation | null {
  if (!gesture || !sent || !sameBrowserPage(sent, reply) || reply.revision !== sent.revision + 1
    || reply.status !== 'ready' || reply.control !== 'human' || !reply.pageId) return null;
  return {
    gesture,
    from: previous?.gesture === gesture && sameBrowserTarget(previous.through, sent) ? previous.from : sent.revision,
    through: reply,
  };
}

export function mayDispatch(
  captured: BrowserView | null, current: BrowserView | null,
  gesture: Gesture | undefined, chain: Continuation | null,
): boolean {
  // No operation (including start/close) may target a disconnected panel.
  if (!captured || !current) return false;
  if (sameBrowserTarget(captured, current)) return true;
  return !!(chain && gesture === chain.gesture && sameBrowserPage(captured, current)
    && captured.revision >= chain.from && captured.revision < current.revision
    && sameBrowserTarget(chain.through, current));
}
