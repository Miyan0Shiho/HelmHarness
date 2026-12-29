import {
  EVIDENCE_LIMITS, isEvidencePath,
  type EvidenceMutation, type EvidenceView,
} from '@helmharness/contracts/evidence';
import { apiRequest } from './client.ts';
import { fetchWorkspaceFile } from './endpoints.ts';

const pathFor = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/evidence`;
const digest = /^[a-f0-9]{64}$/;

// A newly opened tab must not display an older list while a previous instance
// still has a mutation in flight. Never retry the mutation on connection loss.
const changes = new Map<string, Promise<EvidenceView>>();

function checkView(sessionId: string, view: EvidenceView): EvidenceView {
  if (view?.sessionId !== sessionId || typeof view.enabled !== 'boolean'
    || (view.enabled ? view.reason !== null : !['demo', 'unauthenticated', 'host'].includes(view.reason ?? ''))
    || typeof view.revision !== 'string' || (view.enabled && !view.revision)
    || !Array.isArray(view.sources) || view.sources.length > EVIDENCE_LIMITS.files
    || view.sources.some(file => !isEvidencePath(file?.path) || !digest.test(file.sha256)
      || !['waiting', 'ready', 'stale'].includes(file.status))) {
    throw new Error('无法核对当前会话的原件授权。');
  }
  return view;
}

export async function fetchEvidence(sessionId: string, signal: AbortSignal): Promise<EvidenceView> {
  await changes.get(sessionId)?.catch(() => undefined);
  signal.throwIfAborted();
  const response = await apiRequest<EvidenceView>(pathFor(sessionId), { signal });
  signal.throwIfAborted();
  return checkView(sessionId, response);
}

export async function changeEvidence(sessionId: string, body: EvidenceMutation): Promise<EvidenceView> {
  if (changes.has(sessionId)) throw new Error('正在更新原件授权。');
  const request = apiRequest<EvidenceView>(pathFor(sessionId), {
    method: 'POST', body, signal: AbortSignal.timeout(15_000),
  });
  changes.set(sessionId, request);
  try {
    return checkView(sessionId, await request);
  } finally {
    changes.delete(sessionId);
  }
}

export async function previewEvidence(sessionId: string, path: string, revision: string) {
  if (!isEvidencePath(path)) {
    throw new Error(`请用工作区相对路径，最多 ${EVIDENCE_LIMITS.path} 个字符。每段以英文字母或数字开头，可含点、短横线和下划线。请避开敏感文件名。`);
  }
  const file = await fetchWorkspaceFile(sessionId, path, AbortSignal.timeout(15_000));
  if (file?.relPath !== path || file.kind !== 'text' || file.truncated !== false
    || typeof file.content !== 'string' || !file.content || !file.version || !digest.test(file.version)
    || !(file.sizeBytes > 0 && file.sizeBytes <= EVIDENCE_LIMITS.bytes)
    || file.content.includes('\0') || file.content.split('\n').length > EVIDENCE_LIMITS.lines) {
    throw new Error(`需要未截断的 UTF-8 文本，最多 ${EVIDENCE_LIMITS.bytes / 1024} KiB、${EVIDENCE_LIMITS.lines} 行。请核对原件路径和内容。`);
  }
  const bytes = new TextEncoder().encode(file.content);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (bytes.byteLength !== file.sizeBytes || Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') !== file.version) {
    throw new Error('预览内容与原件版本不一致，请核对文件编码并重新预览。');
  }
  return {
    content: file.content, size: file.sizeBytes,
    change: { action: 'grant', path, expectedVersion: file.version, expectedRevision: revision } satisfies EvidenceMutation,
  };
}
