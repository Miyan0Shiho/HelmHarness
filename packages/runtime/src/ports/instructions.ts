/** Current project rules and activated skills, supplied by the host at each model step. */
export interface InstructionSource {
  /** Return additional instructions without changing durable conversation history. */
  load(context: {
    readonly sessionId: string;
    readonly runId: string;
    readonly signal: AbortSignal;
  }): Promise<string>;
}
