import type { SettingsStore } from './settings.ts';
import type { ModelTestResult } from './service-contract.ts';

const maxBytes = 256 * 1024;

/** Never accept a successful HTTP response alone as proof of a working
 * endpoint. Bound decoded bytes, even when length is absent or compressed. */
async function modelsFrom(response: Response, apiKey: string): Promise<string[] | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))); }
  catch { return null; }
  if (!body || typeof body !== 'object' || !('data' in body) || !Array.isArray(body.data)) return null;
  const models = new Set<string>();
  for (const item of body.data) {
    const id: unknown = item?.id;
    if (typeof id !== 'string' || !id.trim() || id.length > 512 || /[\u0000-\u001f\u007f]/u.test(id) ||
        id === apiKey || (apiKey.length >= 8 && id.includes(apiKey))) return null;
    models.add(id);
  }
  return [...models];
}

export async function probeModelConnection(
  settings: SettingsStore, input?: { readonly baseUrl?: string; readonly apiKey?: string },
  request: typeof fetch = fetch,
): Promise<ModelTestResult> {
  const target = settings.probeTarget(input);
  if (target.error) return { ok: false, latencyMs: 0, models: [], error: target.error };
  const started = performance.now();
  const latency = () => Math.round(performance.now() - started);
  const failure = (error: string): ModelTestResult => ({ ok: false, latencyMs: latency(), models: [], error });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  timer.unref();
  try {
    const response = await request(target.url, {
      method: 'GET', headers: { authorization: 'Bearer ' + target.apiKey, accept: 'application/json' },
      signal: controller.signal, redirect: 'error',
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return failure(response.status === 401 ? 'API 密钥无效或已过期 (401)。' : '模型服务返回 HTTP ' + response.status + '。');
    }
    const models = await modelsFrom(response, target.apiKey);
    if (!models) return failure('模型列表不可用，请确认服务地址和响应格式。');
    return { ok: true, latencyMs: latency(), models };
  } catch {
    return failure(controller.signal.aborted ? '连接超时（8 秒），请检查网络或代理设置。' : '无法连接到指定的模型服务。');
  } finally {
    clearTimeout(timer);
  }
}
