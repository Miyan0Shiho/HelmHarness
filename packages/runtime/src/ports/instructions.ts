/** An exact part of the current step's instruction snapshot. A source may
 * be present in the candidate list yet unavailable for this request. */
export interface InstructionPart {
  readonly kind: 'rules' | 'catalog' | 'skills' | 'skill_notice' | 'files' | 'memory';
  readonly text: string;
  /** Fixed names referenced by this host template, never scraped from user text. */
  readonly toolHints?: readonly string[];
  readonly selection?: 'included' | 'absent' | 'unavailable' | 'disabled';
  /** Source counts are before byte clipping. Never include note text or identifiers. */
  readonly memory?: {
    readonly state: 'disabled' | 'session_disabled' | 'absent' | 'empty' | 'current' | 'stale' | 'source_missing';
    readonly summarySelected: boolean;
    readonly activeNotes: number;
    readonly selectedNotes: number;
    readonly clipped: boolean;
    readonly originalBytes: number;
    readonly boundedBytes: number;
  };
  readonly items?: readonly {
    readonly id: string;
    readonly content?: string;
    readonly truncated?: boolean;
    readonly bytes?: number;
  }[];
}

/** Current project rules and activated skills, supplied by the host at each model step. */
export interface InstructionSource {
  /** Optional host base, rendered once from the very list exposed on this step. */
  base?(availableTools: readonly string[]): { readonly text: string; readonly toolHints: readonly string[] };
  /** Return additional instructions without changing durable conversation history. */
  load(context: {
    readonly sessionId: string;
    readonly runId: string;
    readonly step?: number;
    readonly availableTools?: readonly string[];
    readonly report?: (part: InstructionPart) => void;
    readonly signal: AbortSignal;
  }): Promise<string>;
}
