import { Agent } from "./agent/orchestrator.js";
import type { Settings } from "./config.js";
import { SessionStore } from "./infra/sessionStore.js";
import { GeminiLLM, type LLMClient } from "./llm/gemini.js";
import { createVectorStore } from "./rag/factory.js";
import { Retriever } from "./rag/retriever.js";
import type { VectorStore } from "./rag/vectorStore.js";
import { ToolExecutor } from "./tools/registry.js";

export interface IndexStatus {
  state: "pending" | "ready" | "error";
  chunks: number;
  error?: string;
}

export interface Deps {
  settings: Settings;
  llm: LLMClient;
  store: SessionStore;
  vectorStore: VectorStore;
  retriever: Retriever;
  agent: Agent;
  indexStatus: IndexStatus;
}

export function buildDeps(
  settings: Settings,
  overrides: Partial<Pick<Deps, "llm" | "store" | "vectorStore">> = {},
): Deps {
  const llm = overrides.llm ?? new GeminiLLM(settings);
  const store = overrides.store ?? new SessionStore(settings.sessionDbPath);
  const vectorStore = overrides.vectorStore ?? createVectorStore(settings);
  const retriever = new Retriever(settings, llm, vectorStore);
  const tools = new ToolExecutor(settings, retriever);
  const agent = new Agent(settings, llm, store, tools);
  return { settings, llm, store, vectorStore, retriever, agent, indexStatus: { state: "pending", chunks: 0 } };
}

export async function initIndex(deps: Deps): Promise<void> {
  try {
    const { count, rebuilt } = await deps.retriever.ensureIndex();
    deps.indexStatus = { state: "ready", chunks: count };
    console.log(`[rag] ${rebuilt ? "built" : "reused"} index: ${count} chunks (${deps.vectorStore.kind})`);
  } catch (err) {
    deps.indexStatus = { state: "error", chunks: 0, error: err instanceof Error ? err.message : String(err) };
    console.error("[rag] index build failed:", deps.indexStatus.error);
  }
}
