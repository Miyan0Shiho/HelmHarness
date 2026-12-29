import type { ProviderWarning } from '../api/types.ts';

/** Only trusted UI copy belongs here. The terminal message may contain transport details. */
export function providerWarningText(warning: ProviderWarning): string {
  const compression = warning.compactionId !== null;
  if (!warning.reason) {
    const operation = compression ? '上下文压缩请求' : '模型请求';
    return operation + '结果未确认，可能已产生费用。请先核对用量和已执行的操作，再决定是否手动重试。';
  }
  const operation = compression ? '上下文压缩' : '运行';
  const state = warning.reason === 'cancelled' ? '已停止' : '中断';
  return operation + state + '。如果请求已发出，模型服务仍可能计费。已执行的操作不会自动撤销，继续前请核对用量和操作记录。';
}

export function reviewBeforeResend(
  warning: ProviderWarning | null, owners: readonly (string | null)[], start: number, end: number,
): boolean {
  if (!warning?.runId) return false;
  for (let index = start; index < end; index++) {
    if (owners[index] === warning.runId) return true;
  }
  return false;
}
