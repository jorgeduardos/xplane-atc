export type Listener<T> = (value: T) => void;

/** Minimal typed single-event emitter. Listener errors are isolated. */
export class Emitter<T> {
  private readonly listeners = new Set<Listener<T>>();

  on(cb: Listener<T>): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  emit(value: T): void {
    for (const cb of this.listeners) {
      try {
        cb(value);
      } catch (err) {
        console.error('[emitter] listener failed', err);
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}
