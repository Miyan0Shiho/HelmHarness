/**
 * AbortSignal gives adapters a chance to stop and report normally. If they
 * ignore it, release just their pending awaits after the grace period. The
 * run loop still owns receipt ordering, approval cleanup and finalization.
 * Never use this to abandon a store transaction.
 */
export class ExternalWaits {
  readonly #pending = new Set<(error: Error) => void>();
  #interruption?: Error;

  get interrupted(): boolean { return this.#interruption !== undefined; }

  interruptedWith(error: unknown): boolean {
    return this.interrupted && error === this.#interruption;
  }

  interrupt(): void {
    if (this.#interruption) return;
    this.#interruption = new Error('Adapter did not stop before the cancellation deadline.');
    for (const reject of this.#pending) reject(this.#interruption);
    this.#pending.clear();
  }

  wait<T>(value: PromiseLike<T> | T): Promise<T> {
    const task = Promise.resolve(value);
    if (this.#interruption) {
      // Cleanup can still have been requested, for example iterator.return().
      void task.catch(() => {});
      return Promise.reject(this.#interruption);
    }
    return new Promise<T>((resolve, reject) => {
      this.#pending.add(reject);
      void task.then(
        result => { this.#pending.delete(reject); resolve(result); },
        error => { this.#pending.delete(reject); reject(error); },
      );
    });
  }

  /** Only for lifecycle notifications whose failures are already nonfatal. */
  async optional<T>(notify: () => Promise<T> | T, fallback: T): Promise<T> {
    if (this.interrupted) return fallback;
    try { return await this.wait(notify()); }
    catch { return fallback; }
  }
}
