import type { PreparedToolCall } from '@helmharness/runtime';

export interface FileTarget {
  readonly canonical: string;
  readonly digest: string | null;
  readonly mode: number | null;
  readonly size?: number;
}

/** Local capability for one exact preparation. Neither the provider nor the
 * journal receives absolute paths, versions or bytes from this channel.
 * A missing entry means no publication. A null entry means confirmed removal. */
export interface WorkspaceMutation {
  readonly targets: readonly FileTarget[];
  readonly published: Map<string, Buffer | null>;
}

const mutations = new WeakMap<PreparedToolCall, WorkspaceMutation>();

export function bindMutation(prepared: PreparedToolCall, targets: readonly FileTarget[]): void {
  mutations.set(prepared, { targets, published: new Map() });
}

export function forwardMutation(inner: PreparedToolCall, outer: PreparedToolCall): void {
  const mutation = mutations.get(inner);
  if (mutation) mutations.set(outer, mutation);
}

export function preparedMutation(prepared: PreparedToolCall): WorkspaceMutation | undefined {
  return mutations.get(prepared);
}
