import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { z } from "zod";

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

dotenv.config({ path: path.join(ROOT_DIR, ".env"), quiet: true });

const bool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const EnvSchema = z.object({
  PORT: z.coerce.number().int().default(8787),
  GEMINI_API_KEY: z.string().default(""),
  // Free-tier quotas are per model: the "lite" models allow 15 RPM / 500 requests per day, the full Flash
  // models only 5 RPM / 20 per day, so the agent runs on a lite model and full Flash is the last resort.
  PRIMARY_MODEL: z.string().default("gemini-3.5-flash-lite"),
  // Comma-separated chain, tried in order when the primary model fails.
  FALLBACK_MODEL: z.string().default("gemini-3.1-flash-lite,gemini-3.5-flash"),
  // A different model from the primary, so verification draws on its own quota.
  VERIFIER_MODEL: z.string().default("gemini-3.1-flash-lite"),
  EMBEDDING_MODEL: z.string().default("gemini-embedding-001"),
  EMBEDDING_DIM: z.coerce.number().int().default(768),
  // Optional thinking controls; empty = each model's default. Models accept different values (some reject
  // thinkingBudget=0 or thinkingLevel=minimal); a model that rejects the setting is retried without it.
  THINKING_LEVEL: z
    .string()
    .default("")
    .transform((v) => v.trim().toLowerCase())
    .pipe(z.enum(["", "minimal", "low", "medium", "high"])),
  THINKING_BUDGET: z
    .string()
    .default("")
    .transform((v) => v.trim())
    .refine((v) => v === "" || /^-?\d+$/.test(v), "THINKING_BUDGET must be an integer or empty"),
  TEMPERATURE: z.coerce.number().default(0.3),
  LLM_FIRST_TOKEN_TIMEOUT_MS: z.coerce.number().int().default(15_000),
  LLM_TOTAL_TIMEOUT_MS: z.coerce.number().int().default(60_000),
  LLM_RETRIES_PER_MODEL: z.coerce.number().int().default(1),
  // Client-side cap per model, kept under the lite models' 15 RPM free-tier limit.
  LLM_RPM: z.coerce.number().int().default(12),
  QDRANT_URL: z.string().default(""),
  QDRANT_API_KEY: z.string().default(""),
  QDRANT_COLLECTION: z.string().default("support_policies"),
  RETRIEVAL_TOP_K: z.coerce.number().int().default(5),
  RETRIEVAL_MIN_SCORE: z.coerce.number().default(0.6),
  GROUNDING_MIN_CONFIDENCE: z.coerce.number().default(0.6),
  POLICIES_DIR: z.string().default(path.join(ROOT_DIR, "data", "policies")),
  SESSION_DB_PATH: z.string().default(path.join(ROOT_DIR, "data", "sessions.db")),
  EMBEDDING_CACHE_PATH: z.string().default(path.join(ROOT_DIR, "data", "embedding-cache.json")),
  HISTORY_WINDOW: z.coerce.number().int().default(12),
  MAX_AGENT_STEPS: z.coerce.number().int().default(8),
  TOOL_MIN_LATENCY_MS: z.coerce.number().int().default(250),
  TOOL_MAX_LATENCY_MS: z.coerce.number().int().default(900),
  TOOL_MAX_RETRIES: z.coerce.number().int().default(2),
  ALLOW_CHAOS: bool.default(true),
  CORS_ORIGINS: z.string().default("http://localhost:5173"),
});

const list = (v: string) =>
  v
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

export function loadSettings(env: Record<string, string | undefined> = process.env) {
  const e = EnvSchema.parse(env);
  const primaryModel = e.PRIMARY_MODEL.trim();
  return {
    port: e.PORT,
    geminiApiKey: e.GEMINI_API_KEY,
    primaryModel,
    fallbackModels: [...new Set(list(e.FALLBACK_MODEL))].filter((m) => m !== primaryModel),
    verifierModel: e.VERIFIER_MODEL.trim(),
    embeddingModel: e.EMBEDDING_MODEL,
    embeddingDim: e.EMBEDDING_DIM,
    thinkingLevel: e.THINKING_LEVEL || null,
    thinkingBudget: e.THINKING_BUDGET === "" ? null : Number.parseInt(e.THINKING_BUDGET, 10),
    temperature: e.TEMPERATURE,
    llmFirstTokenTimeoutMs: e.LLM_FIRST_TOKEN_TIMEOUT_MS,
    llmTotalTimeoutMs: e.LLM_TOTAL_TIMEOUT_MS,
    llmRetriesPerModel: e.LLM_RETRIES_PER_MODEL,
    llmRpm: e.LLM_RPM,
    qdrantUrl: e.QDRANT_URL,
    qdrantApiKey: e.QDRANT_API_KEY,
    qdrantCollection: e.QDRANT_COLLECTION,
    retrievalTopK: e.RETRIEVAL_TOP_K,
    retrievalMinScore: e.RETRIEVAL_MIN_SCORE,
    groundingMinConfidence: e.GROUNDING_MIN_CONFIDENCE,
    policiesDir: e.POLICIES_DIR,
    sessionDbPath: e.SESSION_DB_PATH,
    embeddingCachePath: e.EMBEDDING_CACHE_PATH,
    historyWindow: e.HISTORY_WINDOW,
    maxAgentSteps: e.MAX_AGENT_STEPS,
    toolMinLatencyMs: e.TOOL_MIN_LATENCY_MS,
    toolMaxLatencyMs: e.TOOL_MAX_LATENCY_MS,
    toolMaxRetries: e.TOOL_MAX_RETRIES,
    allowChaos: e.ALLOW_CHAOS,
    corsOrigins: list(e.CORS_ORIGINS),
  };
}

export type Settings = ReturnType<typeof loadSettings>;
