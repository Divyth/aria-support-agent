// Integration test for the real vector database. Runs only when a Qdrant is reachable, so `npm test`
// still passes offline:
//   docker run -d --name qdrant-dev -p 6333:6333 qdrant/qdrant:latest
//   QDRANT_TEST_URL=http://localhost:6333 npm test
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Retriever } from "../src/rag/retriever.js";
import { QdrantVectorStore } from "../src/rag/vectorStore.js";
import { fakeEmbed, testSettings } from "./helpers.js";

const URL = process.env.QDRANT_TEST_URL ?? "http://localhost:6333";
const COLLECTION = `test_policies_${process.pid}`;

const reachable = await fetch(`${URL}/readyz`, { signal: AbortSignal.timeout(1500) })
  .then((r) => r.ok)
  .catch(() => false);

describe.skipIf(!reachable)("QdrantVectorStore (live)", () => {
  const settings = testSettings({ qdrantUrl: URL, qdrantCollection: COLLECTION, retrievalTopK: 5 });
  const store = new QdrantVectorStore(URL, "", COLLECTION);
  const retriever = new Retriever(settings, { embed: fakeEmbed }, store);

  beforeAll(async () => {
    await retriever.ensureIndex(true);
  }, 60_000);

  afterAll(async () => {
    await store.deleteCollection();
  });

  it("indexes the whole policy corpus", async () => {
    expect(await store.count()).toBeGreaterThan(20);
    expect(await store.corpusHash()).toMatch(/^[0-9a-f]{16}$/);
  });

  it("retrieves the right policy for a query", async () => {
    const res = await retriever.search("refund window for monthly Pro charges", "pro");
    expect(res.chunks[0].docId).toMatch(/refund_policy|guide_pro|plans_and_pricing/);
    expect(res.confident).toBe(true);
  });

  it("applies the tier filter server-side", async () => {
    const res = await retriever.search("storage limits and support", "free");
    expect(res.chunks.length).toBeGreaterThan(0);
    // A Free customer must never see Pro- or Enterprise-only guides.
    expect(res.chunks.every((c) => ["all", "free"].includes(c.tier))).toBe(true);
  });

  it("reuses an unchanged index instead of re-embedding", async () => {
    const again = await retriever.ensureIndex();
    expect(again.rebuilt).toBe(false);
    expect(again.count).toBe(await store.count());
  });
});
