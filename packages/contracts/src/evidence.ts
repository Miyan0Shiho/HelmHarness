/** An exact source version can only be reused in the granting process and session. */
export const EVIDENCE_LIMITS = Object.freeze({ files: 8, bytes: 64 * 1024, lines: 2000, path: 128 });

export interface EvidenceSourceView {
  readonly path: string;
  readonly sha256: string;
  /** Ready requires a verified, complete read_file receipt after the grant. */
  readonly status: 'waiting' | 'ready' | 'stale';
}

export interface EvidenceView {
  readonly sessionId: string;
  readonly enabled: boolean;
  readonly reason: 'demo' | 'unauthenticated' | 'host' | null;
  /** Opaque session-specific version of the grant list, not a capability. */
  readonly revision: string;
  readonly sources: readonly EvidenceSourceView[];
}

export interface EvidenceMutation {
  readonly action: 'grant' | 'revoke';
  readonly path: string;
  /** Full text preview digest for grant. Listed digest for revoke, even if the file is now gone. */
  readonly expectedVersion: string;
  readonly expectedRevision: string;
}

const device = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const sensitive = /(?:(?:api|access|auth)[._-]?key|private|password|passwd|secret|credential|token|cookie|authorization|bearer|kubeconfig|keystore|id[._-]?(?:rsa|dsa|ecdsa|ed25519))/i;
const opaque = /(?:^|[._-])(?:sk-[\w-]{10,}|(?:gh[pousr]|github_pat)_[\w-]+)|[a-z0-9]{72,}/i;
const reserved = /(?:^|[._-])(?:env|auth|ssh|netrc|key|pem|pfx|p12|jks|kdbx|ovpn)(?:[._-]|$)/i;

/** Lexical screening only. No filesystem access or inference about file contents. */
export function isPublicFileSegment(segment: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/i.test(segment) && !segment.endsWith('.')
    && !device.test(segment) && !sensitive.test(segment) && !opaque.test(segment) && !reserved.test(segment);
}

export function isEvidencePath(path: string): boolean {
  return typeof path === 'string' && path.length <= EVIDENCE_LIMITS.path && path.split('/').every(isPublicFileSegment);
}
