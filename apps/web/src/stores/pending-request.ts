// Persist a digest and an opaque request id only. A tab reload restores the
// original draft without a revision. Subsequent edits increment the in-memory
// revision even when the user eventually types the exact same text.
interface SavedRequest {
  readonly digest: string;
  readonly requestId: string;
  readonly revision?: number;
}
const pending = new Map<string, SavedRequest>();
export const promptRequestKey = (id: string) => 'helmharness.v2.prompt.' + id;

function read(key: string): SavedRequest | undefined {
  const live = pending.get(key);
  if (live) return live;
  try {
    const [digest, requestId] = sessionStorage.getItem(key)?.split(':') ?? [];
    if (digest && requestId && /^[a-f0-9-]{36}$/.test(requestId)) return { digest, requestId };
  } catch { /* Explicit retries can still reuse the in-memory id. */ }
}

export const hasPendingRequest = (key: string) => read(key) !== undefined;
export const pendingRequestId = (key: string) => read(key)?.requestId ?? null;

export function forgetRequest(key: string) {
  pending.delete(key);
  try { sessionStorage.removeItem(key); } catch { /* Storage disabled. */ }
}

export async function identifyRequest(key: string, fields: readonly unknown[], revision?: number) {
  // Capture the click's owner before hashing yields to a subsequent edit.
  const previous = read(key);
  const restored = previous && !pending.has(key) && revision === undefined;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(fields)));
  const digest = Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
  return intentFor(key, digest, previous, revision, restored);
}

// The session key is the entire payload of a manual compaction. Reserve it
// synchronously before another click or a stream record can overtake the POST.
export function identifyCompaction(key: string) {
  return intentFor(key, 'compact', read(key));
}

function intentFor(key: string, digest: string, previous?: SavedRequest, revision?: number, restored = false) {
  const retry = previous?.digest === digest && previous.revision === revision;
  // RAM-only options can disappear on reload without a user edit.
  const unmatchedAfterReload = !retry && restored ? previous?.requestId : undefined;
  const requestId = retry ? previous.requestId : crypto.randomUUID();
  return {
    requestId, retry, unmatchedAfterReload,
    remember() {
      pending.set(key, { digest, requestId, revision });
      try { sessionStorage.setItem(key, digest + ':' + requestId); } catch { /* Storage disabled. */ }
    },
    clear() {
      if (read(key)?.requestId === requestId) forgetRequest(key);
    },
  };
}
