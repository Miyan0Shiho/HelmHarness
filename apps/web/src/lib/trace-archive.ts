import type { TraceBundle, TraceOverview } from '@helmharness/contracts';

const encoder = new TextEncoder();
async function digest(bytes: Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

/** One exact, individually verifiable JSON export per line. Never collect the
 * full uncompressed session or chase a moving cursor on a live run. */
export async function collectTraceArchive(
  overview: TraceOverview, read: (after: number) => Promise<TraceBundle>, signal?: AbortSignal,
): Promise<Blob> {
  const stream = new CompressionStream('gzip');
  const writer = stream.writable.getWriter();
  const result = new Response(stream.readable).blob();
  // Observe the read end even if a failed fetch aborts the writer first.
  result.catch(() => {});
  let after = 0, count = 0, total = 0, last = 0;
  const hashes: string[] = [];
  async function emit(value: unknown, seal = true) {
    const bytes = encoder.encode(JSON.stringify(value));
    total += bytes.length + 1;
    if (bytes.length > 84 * 1024 ** 2 || total > 1024 ** 3 || hashes.length > 4096) {
      throw new Error('分卷过大，请选择单轮导出。');
    }
    if (seal) hashes.push(await digest(bytes));
    await writer.write(bytes);
    await writer.write(encoder.encode('\n'));
  }
  try {
    await emit({ format: 'helmharness-ranges', version: 1, overview });
    for (;;) {
      signal?.throwIfAborted();
      const part = await read(after);
      signal?.throwIfAborted();
      const m = part.manifest, p = m.range, local = part.overview;
      if (!p || p.after !== after || p.target !== overview.through || m.through !== local.through
        || m.through > overview.through || m.through <= after
        || p.next !== (m.through < overview.through ? m.through : null)
        || local.traceId !== overview.traceId || local.runId !== overview.runId
        || !part.events.length || local.rows !== part.events.length
        || local.firstSeq !== part.events[0]?.traceSeq || (!after && local.firstSeq !== overview.firstSeq)) {
        throw new Error('导出范围已改变，请刷新后重试。');
      }
      for (const row of part.events) {
        if (row.traceId !== local.traceId || (local.runId && row.runId !== local.runId)
          || row.traceSeq <= last || row.traceSeq > m.through) throw new Error('导出顺序异常。');
        last = row.traceSeq;
      }
      if (p.next !== null && last !== p.next) throw new Error('导出游标不一致。');
      count += part.events.length;
      await emit(part);
      if (p.next === null) break;
      after = p.next;
    }
    if (count !== overview.rows) throw new Error('记录数已改变，请刷新后重试。');
    await emit({ parts: hashes.length - 1, rows: count, sha256: await digest(encoder.encode(hashes.join('\n'))) }, false);
    await writer.close();
    return await result;
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
}
