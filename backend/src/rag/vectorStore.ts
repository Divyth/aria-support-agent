import { QdrantClient } from "@qdrant/js-client-rest";

export interface ChunkPayload {
  chunkId: string;
  docId: string;
  section: string;
  tier: string;
  source: string;
  text: string;
  corpusHash: string;
}

export interface VectorRecord {
  id: string;
  vector: number[];
  payload: ChunkPayload;
}

export interface VectorHit {
  payload: ChunkPayload;
  score: number;
}

export interface VectorStore {
  readonly kind: string;
  count(): Promise<number>;
  corpusHash(): Promise<string | null>;
  rebuild(dim: number, records: VectorRecord[]): Promise<void>;
  search(vector: number[], topK: number, tiers?: string[]): Promise<VectorHit[]>;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Zero-setup store for local dev and tests; same cosine scoring as the Qdrant collection. */
export class MemoryVectorStore implements VectorStore {
  readonly kind = "memory";
  private records: VectorRecord[] = [];

  async count() {
    return this.records.length;
  }

  async corpusHash() {
    return this.records[0]?.payload.corpusHash ?? null;
  }

  async rebuild(_dim: number, records: VectorRecord[]) {
    this.records = records;
  }

  async search(vector: number[], topK: number, tiers?: string[]) {
    return this.records
      .filter((r) => !tiers || tiers.includes(r.payload.tier))
      .map((r) => ({ payload: r.payload, score: cosine(vector, r.vector) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
}

export class QdrantVectorStore implements VectorStore {
  readonly kind = "qdrant";
  private readonly client: QdrantClient;

  constructor(
    url: string,
    apiKey: string | undefined,
    private readonly collection: string,
  ) {
    this.client = new QdrantClient({ url, apiKey: apiKey || undefined });
  }

  private async exists(): Promise<boolean> {
    return (await this.client.collectionExists(this.collection)).exists;
  }

  async count() {
    if (!(await this.exists())) return 0;
    return (await this.client.count(this.collection, { exact: true })).count;
  }

  async corpusHash() {
    if (!(await this.exists())) return null;
    const { points } = await this.client.scroll(this.collection, { limit: 1, with_payload: true, with_vector: false });
    return (points[0]?.payload as ChunkPayload | undefined)?.corpusHash ?? null;
  }

  async deleteCollection() {
    if (await this.exists()) await this.client.deleteCollection(this.collection);
  }

  async rebuild(dim: number, records: VectorRecord[]) {
    await this.deleteCollection();
    await this.client.createCollection(this.collection, { vectors: { size: dim, distance: "Cosine" } });
    await this.client.createPayloadIndex(this.collection, { field_name: "tier", field_schema: "keyword", wait: true });
    for (let i = 0; i < records.length; i += 64) {
      await this.client.upsert(this.collection, {
        wait: true,
        points: records.slice(i, i + 64).map((r) => ({ id: r.id, vector: r.vector, payload: { ...r.payload } })),
      });
    }
  }

  async search(vector: number[], topK: number, tiers?: string[]) {
    const { points } = await this.client.query(this.collection, {
      query: vector,
      limit: topK,
      with_payload: true,
      ...(tiers ? { filter: { must: [{ key: "tier", match: { any: tiers } }] } } : {}),
    });
    return points.map((p) => ({ payload: p.payload as unknown as ChunkPayload, score: p.score }));
  }
}
