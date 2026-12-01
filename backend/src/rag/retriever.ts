import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Settings } from "../config.js";
import type { LLMClient } from "../llm/gemini.js";
import { type Chunk, chunkSource, chunkText, loadCorpus } from "./chunker.js";
import type { VectorRecord, VectorStore } from "./vectorStore.js";

export interface RetrievedChunk {
  source: string;
  docId: string;
  section: string;
  tier: string;
  text: string;
  score: number;
}

export interface RetrievalResult {
  query: string;
  tiers: string[] | null;
  chunks: RetrievedChunk[];
  topScore: number;
  confident: boolean;
  threshold: number;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Qdrant point ids must be UUIDs; derive a stable one from the chunk id. */
const pointId = (chunkId: string) => {
  const h = sha(chunkId);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

export class Retriever {
  constructor(
    private readonly s: Settings,
    private readonly embedder: Pick<LLMClient, "embed">,
    readonly store: VectorStore,
  ) {}

  async search(query: string, tier?: string | null): Promise<RetrievalResult> {
    const tiers = tier ? ["all", tier] : null;
    const [vector] = await this.embedder.embed([query], "RETRIEVAL_QUERY");
    const hits = await this.store.search(vector, this.s.retrievalTopK, tiers ?? undefined);
    const chunks = hits.map((h) => ({
      source: h.payload.source,
      docId: h.payload.docId,
      section: h.payload.section,
      tier: h.payload.tier,
      text: h.payload.text,
      score: Math.round(h.score * 10_000) / 10_000,
    }));
    const topScore = chunks[0]?.score ?? 0;
    return { query, tiers, chunks, topScore, confident: topScore >= this.s.retrievalMinScore, threshold: this.s.retrievalMinScore };
  }

  /** Re-embeds only when the policy corpus (or embedding config) changed since the last build. */
  async ensureIndex(force = false): Promise<{ count: number; rebuilt: boolean }> {
    const chunks = loadCorpus(this.s.policiesDir);
    const corpusHash = sha(
      JSON.stringify([this.s.embeddingModel, this.s.embeddingDim, chunks.map((c) => [c.id, c.tier, chunkText(c)])]),
    ).slice(0, 16);
    if (!force && (await this.store.count()) > 0 && (await this.store.corpusHash()) === corpusHash) {
      return { count: await this.store.count(), rebuilt: false };
    }
    const vectors = await this.embedWithCache(chunks);
    const records: VectorRecord[] = chunks.map((c, i) => ({
      id: pointId(c.id),
      vector: vectors[i],
      payload: { chunkId: c.id, docId: c.docId, section: c.section, tier: c.tier, source: chunkSource(c), text: chunkText(c), corpusHash },
    }));
    await this.store.rebuild(vectors[0]?.length ?? this.s.embeddingDim, records);
    return { count: records.length, rebuilt: true };
  }

  private async embedWithCache(chunks: Chunk[]): Promise<number[][]> {
    const cachePath = this.s.embeddingCachePath;
    let cache: Record<string, number[]> = {};
    if (cachePath && fs.existsSync(cachePath)) {
      try {
        cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      } catch {
        cache = {};
      }
    }
    const keys = chunks.map((c) => sha(`${this.s.embeddingModel}|${this.s.embeddingDim}|${chunkText(c)}`));
    const missing = new Map<string, string>();
    chunks.forEach((c, i) => {
      if (!cache[keys[i]]) missing.set(keys[i], chunkText(c));
    });
    if (missing.size) {
      const fresh = await this.embedder.embed([...missing.values()], "RETRIEVAL_DOCUMENT");
      [...missing.keys()].forEach((k, i) => (cache[k] = fresh[i]));
      if (cachePath) {
        fs.mkdirSync(path.dirname(cachePath), { recursive: true });
        const live = Object.fromEntries(keys.map((k) => [k, cache[k]]));
        fs.writeFileSync(cachePath, JSON.stringify(live));
      }
    }
    return keys.map((k) => cache[k]);
  }
}
