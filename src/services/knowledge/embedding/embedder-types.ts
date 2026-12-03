// The embedder contract the KB background embed queue (embed-queue.ts) and the
// query side consume. Types only: the runtime embedder (a model running in a
// worker) implements it, and tests implement it with a deterministic fake, so
// nothing here loads a model or imports a runtime.

/** Lifecycle state of an embedder. */
export type EmbedderStateName = 'disabled' | 'idle' | 'loading' | 'ready' | 'failed';

export interface EmbedderState {
  /** One of EmbedderStateName; typed as string so a newer runtime state never breaks a consumer. */
  state: EmbedderStateName | string;
  /** Why the embedder failed (state 'failed'). */
  reason?: string;
}

/** What the KB needs from an embedder. */
export interface EmbedderLike {
  readonly state: EmbedderState;
  /** Model id of the active profile; null when embedding is disabled. */
  readonly modelId: string | null;
  /** Pinned model revision; null when embedding is disabled. */
  readonly revision: string | null;
  /** Vector dimensions, when known before the first embedding. */
  readonly dims: number | undefined;
  /** Model token limit (drives chunk size); null when unknown. */
  readonly tokenLimit: number | null;
  /** Embed document texts (one vector per text); null when disabled or failed. */
  embedDocuments(texts: string[]): Promise<Float32Array[] | null>;
  /**
   * Embed a search query (profile query prefix applied); null when disabled
   * or failed. Optional: an embedder without it gives search no semantic list.
   */
  embedQuery?(text: string): Promise<Float32Array | null>;
  /** Start loading the model in the background (no wait). Optional. */
  warmUp?(): void;
  /**
   * While failed: retry the load at once when the model folder changed since
   * the failure (e.g. `apra-fleet kb model import` placed it), instead of
   * waiting out the retry backoff. One stat; never throws. Optional.
   */
  retryIfModelChanged?(): void;
  /** Subscribe to successful loads (including retries); returns an unsubscribe. Optional. */
  onReady?(cb: () => void): () => void;
  /**
   * True once the embedder was replaced by a model switch (it embeds nothing
   * any more). A run holding it fetches the current embedder again. Optional.
   */
  readonly retired?: boolean;
}

/** Resolves the active embedder at run time (so a swapped process embedder is seen). */
export type EmbedderSource = () => EmbedderLike | null;
