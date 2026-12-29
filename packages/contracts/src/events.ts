/**
 * Global domain event envelopes streamed over GET /api/stream so multi-tab UI,
 * sidebar badges, workbench tabs, and async subsystems stay synchronized in real time.
 */

export interface BlobRef {
  readonly blobId: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly url: string;
}

export type GlobalDomainEvent =
  | { readonly type: 'session.created'; readonly sessionId: string; readonly at: number }
  | { readonly type: 'session.updated'; readonly sessionId: string; readonly at: number }
  | { readonly type: 'session.deleted'; readonly sessionId: string; readonly at: number }
  | { readonly type: 'session.status'; readonly sessionId: string; readonly status: 'idle' | 'running' | 'awaiting_approval' | 'compacting'; readonly at: number }
  | { readonly type: 'question.asked'; readonly sessionId: string; readonly questionId: string; readonly at: number }
  | { readonly type: 'question.resolved'; readonly sessionId: string; readonly questionId: string; readonly at: number }
  | { readonly type: 'goal.changed'; readonly sessionId: string; readonly goalId: string | null; readonly at: number }
  | { readonly type: 'files.changed'; readonly sessionId: string; readonly at: number }
  | { readonly type: 'artifacts.changed'; readonly sessionId: string; readonly at: number }
  | { readonly type: 'checkpoints.changed'; readonly sessionId: string; readonly at: number }
  | { readonly type: 'workspace.changed'; readonly sessionId: string; readonly paths?: readonly string[]; readonly at: number }
  | { readonly type: 'permissions.changed'; readonly sessionId: string; readonly at: number }
  | { readonly type: 'evidence.changed'; readonly sessionId: string; readonly at: number }
  | { readonly type: 'skills.changed'; readonly sessionId: string; readonly at: number }
  | { readonly type: 'desktop.changed'; readonly sessionId: string | null; readonly at: number }
  | { readonly type: 'mcp.changed'; readonly sessionId: string | null; readonly at: number }
  | { readonly type: 'hooks.changed'; readonly at: number }
  | { readonly type: 'memory.changed'; readonly at: number }
  | { readonly type: 'settings.changed'; readonly at: number };
