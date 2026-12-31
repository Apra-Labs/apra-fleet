/**
 * Deterministic fake embedder that understands paraphrase: synonyms are mapped
 * onto one concept word before the hashed bag of words, so a query sharing NO
 * keyword with an entry still lands close to it (what a real model does) while
 * unrelated text stays far. Query-side behaviour can be switched to throw or to
 * stall, to exercise the keyword-only fallback of a hybrid read.
 */
import { FakeEmbedder, hashedBagOfWords } from './fake-embedder.js';

export const CONCEPT_SYNONYMS: Record<string, string> = {
  port: 'harbor', journal: 'ledger', reconcile: 'settles', arrivals: 'inbound', departures: 'outbound',
  automobile: 'car', motor: 'engine', mending: 'repair',
};
const STOP = new Set(['the', 'a', 'of', 'before', 'and']);

export class ConceptEmbedder extends FakeEmbedder {
  /** What embedQuery does: embed normally, reject, or never settle. */
  queryMode: 'ok' | 'throw' | 'stall' = 'ok';
  queries: string[] = [];

  constructor(modelId = 'concept-fake') { super(modelId, 'r1', 64, 512); }

  override embed(text: string): Float32Array {
    const words = (text.toLowerCase().match(/[a-z0-9_]+/g) ?? []).map(w => CONCEPT_SYNONYMS[w] ?? w).filter(w => !STOP.has(w));
    return hashedBagOfWords(words.join(' '), this.dims, this.modelId);
  }

  override async embedQuery(text: string): Promise<Float32Array | null> {
    this.queries.push(text);
    if (this.queryMode === 'throw') throw new Error('query embedding exploded');
    if (this.queryMode === 'stall') return new Promise<Float32Array | null>(() => { /* never settles */ });
    return super.embedQuery(text);
  }
}
