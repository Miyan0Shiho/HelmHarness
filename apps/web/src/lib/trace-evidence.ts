import type { TraceEvidence, TraceFields } from '@helmharness/contracts';

// Older v1 pages can use the same version for a reviewed sample and
// an unrecorded occurrence. Only a descriptor grants access for a row.
export function rowEvidence(fields: TraceFields, evidence: readonly TraceEvidence[]) {
  const index = new Map(evidence.map(item => [item.version, item]));
  const refs = new Map<string, TraceEvidence>();
  const catalogs = new Map<string, TraceEvidence>();
  const pending: unknown[] = [fields];
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    const v = value as Record<string, unknown>;
    for (const nested of Object.values(v)) if (nested && typeof nested === 'object') pending.push(nested);
    if (typeof v.version !== 'string') continue;
    const detail = v.state === 'positions' || v.state === 'reviewed' || v.state === 'truncated';
    if (!detail && v.state !== 'redacted') continue;
    const catalog = typeof v.catalog === 'string' ? index.get(v.catalog) : null;
    if (catalog?.markers) catalogs.set(catalog.version, catalog);
    if (!detail) continue;
    const key = v.detail ?? v.version;
    const item = typeof key === 'string' ? index.get(key) : null;
    if (!item || item.markers || v.detail != null && item.contentVersion !== v.version) continue;
    if (v.state === 'reviewed' || v.state === 'truncated' && v.detail != null) {
      refs.set(item.version, item);
    } else if (!refs.has(item.version)) {
      const { publicText, ...positions } = item;
      refs.set(item.version, positions);
    }
  }
  return { refs: [...refs.values()], catalogs: [...catalogs.values()] };
}
