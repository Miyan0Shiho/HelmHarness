import { createHmac } from 'node:crypto';
import type { TraceEvidence, TraceField, TraceFields } from '@helmharness/contracts';
import type { EvidenceClass, EvidenceEncoder } from '@helmharness/runtime';

/** Host-only, exact consent. There is deliberately no HTTP setter for this. */
export interface TraceReviewGrant {
  readonly sessionId: string;
  readonly expiresAt: number;
  /** Only positions of these predeclared literals may be disclosed, including in instructions. */
  readonly markers?: readonly { readonly label: string; readonly literal: string }[];
  /** Exact public texts verified before execution. No implicit consent for similar text or files. */
  readonly publicText?: readonly string[];
  /** Independent consent to exact contents already inspected for a controlled artifact. */
  readonly publicArtifacts?: readonly string[];
}

const knownTools = new Set((
  'read_file write_file edit glob list apply_patch grep shell read_image ask_user skill artifact_publish ' +
  'task_list task_start task_stop task_input task_read task_wait task_resize doc_generate doc_edit doc_inspect ' +
  'doc_read list_session_files latex_compile run_code web_fetch web_search memory_search memory_read memory_note ' +
  'get_goal update_goal create_goal lsp_definition lsp_hover lsp_implementation lsp_references get_mcp_prompt ' +
  'list_mcp_prompts list_mcp_resource_templates list_mcp_resources read_mcp_resource ' +
  'browser_click browser_cookies browser_download_read browser_downloads browser_fill browser_history browser_locate ' +
  'browser_navigate browser_observe browser_press browser_screenshot browser_scroll browser_tab_close browser_tab_open ' +
  'browser_tab_select browser_tabs browser_wait desktop_activate desktop_click desktop_control desktop_control_status ' +
  'desktop_drag desktop_get_app desktop_invoke desktop_key desktop_list_actions desktop_list_apps desktop_list_windows ' +
  'desktop_observe desktop_perform_action desktop_permissions desktop_screenshot desktop_scroll desktop_select_text ' +
  'desktop_set_value desktop_type'
).split(' '));
const publicClasses = new Set<EvidenceClass>(['user', 'assistant', 'result', 'summary', 'path', 'arguments']);
const sensitive = /(?:sk-[\w-]{10,}|(?:gh[pousr]|github_pat)_[\w-]+|bearer\s+|authorization|api[_ -]?key|password|secret|private[_ -]?key|[\\/]users[\\/]|[\\/]home[\\/]|[a-z]:[\\/]|\.env\b|token(?:\.txt|["'\s]*[:=])|cookie|reasoning_content|-----BEGIN|data:.*;base64,|[a-z0-9+/]{72,}={0,2}|https?:\/\/|[^\s@]+@[^\s@]+\.\w+|\u0000)/iu;
const generated = /^(?:(?:run|cmp|apr|ckp|evt)_)?[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const versionPattern = /^h_[a-f0-9]{32}$/;
export function fingerprint(key: Buffer, input: string): string {
  return 'h_' + createHmac('sha256', key).update(input).digest('hex').slice(0, 32);
}
export function scopeKey(key: Buffer, sessionId: string): Buffer {
  return createHmac('sha256', key).update('trace-key\0').update(sessionId).digest();
}
export function publicId(key: Buffer, value: string | null | undefined) {
  return value ? generated.test(value) ? value : fingerprint(key, value) : null;
}
export function cleanGrant(grant: TraceReviewGrant | undefined, now: number, ttl: number): TraceReviewGrant | undefined {
  if (!grant || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now) return;
  const labels = new Set<string>();
  const markers = [];
  for (const { label, literal } of grant.markers?.slice(0, 256) ?? []) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(label) || labels.has(label)
      || literal.length < 3 || literal.length > 128 || sensitive.test(label) || sensitive.test(literal)) continue;
    labels.add(label);
    markers.push({ label, literal });
  }
  const reviewed = (values?: readonly string[]) => (values ?? []).slice(0, 128)
    .filter(t => typeof t === 'string' && t.length > 0 && t.length <= 4096 && !sensitive.test(t));
  return { sessionId: grant.sessionId, expiresAt: Math.min(grant.expiresAt, now + ttl), markers,
    publicText: reviewed(grant.publicText), publicArtifacts: reviewed(grant.publicArtifacts) };
}

/** The short-lived encoder is scoped to one event. It does not retain the values used as input.
 * Repeated manifests contain opaque references. The optional dictionary is separately expirable. */
export function encoderFor(key: Buffer, grant: TraceReviewGrant | undefined, evidence: Map<string, TraceEvidence>): EvidenceEncoder {
  const ref = (value: string) => fingerprint(key, value);
  // A policy revision or lease extension must not reuse prior evidence.
  // The catalog proves exactly which labels were searched, even on a miss.
  let catalog: string | undefined;
  return {
    ref,
    tool(name) { return knownTools.has(name) ? name : ref(name); },
    model(name) { return /^(?:deepseek-(?:flash|pro|chat|reasoner|v4-(?:flash|pro)))$/.test(name) ? name : ref(name); },
    text(category, value) {
      const version = ref(value);
      const base = { version, chars: value.length, bytes: Buffer.byteLength(value) };
      if (!grant || value.length === 0 || category === 'error' || category === 'attachment') {
        return { ...base, state: 'not_captured' };
      }
      if (!catalog) {
        catalog = ref('catalog\0' + JSON.stringify(grant));
        evidence.set(catalog, {
          version: catalog, expiresAt: grant.expiresAt, tags: [], clipped: false,
          markers: (grant.markers ?? []).map(({ label, literal }) => ({
            label, chars: literal.length, literalId: ref('literal\0' + literal),
          })),
        });
      }
      const permitted = category === 'artifact' ? grant.publicArtifacts?.includes(value)
        : publicClasses.has(category) && grant.publicText?.includes(value);
      const publicText = permitted ? value : undefined;
      // Reserve a position for every distinct match first. A repeated early
      // keyword must not hide the absence or existence of a later label.
      const first = [];
      const repeats = [];
      let clipped = false;
      for (const { label, literal } of grant.markers ?? []) {
        let start = value.indexOf(literal);
        if (start < 0) continue;
        first.push({ label, start, end: start + literal.length });
        while ((start = value.indexOf(literal, start + 1)) !== -1) {
          if (first.length + repeats.length >= 256) { clipped = true; break; }
          repeats.push({ label, start, end: start + literal.length });
        }
      }
      if (first.length + repeats.length > 256) clipped = true;
      const tags = first.concat(repeats.slice(0, 256 - first.length));
      if (!tags.length && publicText === undefined) return { ...base, catalog, state: 'redacted' };
      // The same text could also occur in a category ineligible for public text.
      const detail = ref(catalog + ':' + version + (publicText === undefined ? ':tags' : ':text'));
      if (!evidence.has(detail)) evidence.set(detail, {
        version: detail, contentVersion: version, expiresAt: grant.expiresAt, tags, clipped,
        ...(clipped ? { completePresence: true } : {}),
        ...(publicText !== undefined ? { publicText } : {}),
      });
      return { ...base, catalog, detail, state: clipped ? 'truncated' : publicText !== undefined ? 'reviewed' : 'positions' };
    },
  };
}

const forbidden = /^(?:__proto__|constructor|prototype|authorization|headers|api[_-]?key|reasoning(?:_content)?|password|secret|environment|raw|token|cookie|base64)$/i;
const safeName = (name: string) => !forbidden.test(name) && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name);
const safeWord = (word: string) => /^[a-zA-Z0-9._/-]*$/u.test(word) && !sensitive.test(word);

// Check fixed descriptor names and vocabulary once with the same restrictions
// as dynamic fields. Neither set is populated from a request or stored event.
const descriptorNames: ReadonlySet<string> = new Set([
  'version', 'chars', 'bytes', 'state', 'catalog', 'detail', 'role', 'content', 'contentKind',
  'opaqueChars', 'opaqueEstimate', 'calls', 'call', 'tool', 'arguments', 'error', 'parts',
].filter(safeName));
const descriptorWords: ReadonlySet<string> = new Set([
  ...knownTools, 'not_captured', 'redacted', 'reviewed', 'positions', 'truncated',
  'user', 'system', 'assistant', 'tool', 'text', 'null', 'parts', 'missing', 'image', 'resource', 'other',
].filter(safeWord));

/** A final deny gate on typed fields. Never serialize an error object or a generic SDK object. */
export function checkFields(value: TraceField, versions: Set<string>, depth = 0, checked?: WeakSet<object>): void {
  if (depth > 16) throw new Error('Trace depth exceeded');
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value === 'string') {
    // Only exact references and UUIDs are exempt from the text policy.
    if (versionPattern.test(value) || generated.test(value)) return;
    if (value.length <= 140 && (descriptorWords.has(value) || safeWord(value))) return;
    throw new Error('Unsafe diagnostic value');
  }
  if (Array.isArray(value)) {
    for (const item of value) checkFields(item, versions, depth + 1, checked);
    return;
  }
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) throw new Error('Invalid trace value');
  if (depth === 2 && checked?.has(value)) return;
  const data = value as TraceFields;
  const { catalog, version, state, detail } = data;
  if (typeof catalog === 'string' && versionPattern.test(catalog)) versions.add(catalog);
  if ((state === 'positions' || state === 'reviewed' || state === 'truncated') &&
      typeof version === 'string' && versionPattern.test(version)) {
    const ref = detail ?? version; // v1 before scoped references
    if (typeof ref !== 'string' || !versionPattern.test(ref)) throw new Error('Invalid diagnostic reference');
    versions.add(ref);
  }
  for (const name of Object.keys(data)) {
    const field = data[name]!;
    if (name.length > 64 || (!descriptorNames.has(name) && !safeName(name))) throw new Error('Unsafe trace key');
    // This is an exact, built-in tool identifier. Its arguments and output
    // still go through the usual redaction. Never allow arbitrary cookie text.
    if (name === 'tool' && field === 'browser_cookies') continue;
    checkFields(field, versions, depth + 1, checked);
  }
}
