import type { Settings } from "../config.js";
import { MemoryVectorStore, QdrantVectorStore, type VectorStore } from "./vectorStore.js";

export function createVectorStore(s: Settings): VectorStore {
  return s.qdrantUrl ? new QdrantVectorStore(s.qdrantUrl, s.qdrantApiKey, s.qdrantCollection) : new MemoryVectorStore();
}
