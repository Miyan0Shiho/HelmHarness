export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly detail?: unknown;
  readonly conflicts?: readonly {
    readonly relPath: string;
    readonly reason: string;
  }[];

  constructor(options: {
    readonly code: string;
    readonly message: string;
    readonly status: number;
    readonly detail?: unknown;
    readonly conflicts?: readonly { readonly relPath: string; readonly reason: string }[];
  }) {
    super(options.message);
    this.name = 'ApiError';
    this.code = options.code;
    this.status = options.status;
    this.detail = options.detail;
    this.conflicts = options.conflicts;
  }
}

export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    return error.code ? `${error.message} (${error.code})` : error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

export async function apiRequest<T>(
  path: string,
  init: {
    readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.body);
  }
  const response = await fetch(path, {
    method: init.method ?? 'GET',
    headers,
    ...(body === undefined ? {} : { body }),
    ...(init.signal === undefined ? {} : { signal: init.signal }),
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text.trim() !== '') {
    try { parsed = JSON.parse(text); } catch { parsed = null; }
  }
  if (!response.ok) {
    const errObj = parsed && typeof parsed === 'object' && 'error' in parsed
      ? (parsed as { error?: Record<string, unknown> }).error
      : undefined;
    const code = typeof errObj?.code === 'string' ? errObj.code : `HTTP_${response.status}`;
    const message = typeof errObj?.message === 'string' ? errObj.message : `请求失败 (HTTP ${response.status})`;
    const conflicts = Array.isArray(errObj?.conflicts)
      ? (errObj.conflicts as { relPath: string; reason: string }[])
      : undefined;
    throw new ApiError({
      code,
      message,
      status: response.status,
      detail: errObj?.detail,
      conflicts,
    });
  }
  return parsed as T;
}
