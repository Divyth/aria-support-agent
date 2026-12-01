import {
  GoogleGenAI,
  ThinkingLevel,
  type Content,
  type FunctionCall,
  type GenerateContentConfig,
  type GenerateContentResponse,
  type Part,
  type ThinkingConfig,
  type Tool,
} from "@google/genai";
import type { Settings } from "../config.js";
import type { Chaos } from "../infra/chaos.js";
import {
  LLMError,
  type LLMErrorKind,
  LLMUnavailable,
  RateLimiter,
  UserAbortError,
  abortableSleep,
  backoffMs,
  classify,
  throwIfAborted,
} from "./resilience.js";

export interface LLMResult {
  model: string;
  parts: Part[];
  text: string;
  functionCalls: FunctionCall[];
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
  firstTokenMs: number | null;
  attempts: AttemptRecord[];
}

export interface AttemptRecord {
  model: string;
  ok: boolean;
  kind?: string;
  message?: string;
}

export interface RetryInfo {
  failedModel: string;
  nextModel: string;
  kind: string;
  message: string;
  backoffMs: number;
}

export type StreamEvent =
  | { type: "text"; text: string }
  | { type: "retry"; info: RetryInfo }
  | { type: "reset" }
  | { type: "done"; result: LLMResult };

export interface StreamRequest {
  system: string;
  contents: Content[];
  tools?: Tool[];
  chaos?: Chaos;
  signal?: AbortSignal;
}

export interface JsonResult<T> {
  model: string;
  value: T;
  tokensIn: number;
  tokensOut: number;
}

export type EmbedTask = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";

export interface LLMClient {
  readonly configured: boolean;
  stream(req: StreamRequest): AsyncGenerator<StreamEvent>;
  generateJson<T>(req: {
    model: string;
    prompt: string;
    jsonSchema: unknown;
    parse: (value: unknown) => T;
    signal?: AbortSignal;
  }): Promise<JsonResult<T>>;
  embed(texts: string[], task: EmbedTask): Promise<number[][]>;
}

/** Consecutive transient failures after which a model's circuit opens and it is tried last. */
export const CIRCUIT_THRESHOLD = 2;
export const CIRCUIT_COOLDOWN_MS = 60_000;
/** Longest server-suggested wait we sit through on the same model; anything longer moves on to the next model. */
export const MAX_INLINE_RETRY_WAIT_MS = 5_000;
/** How long a model with a used-up daily quota is skipped when the API gives no retry delay. */
const QUOTA_COOLDOWN_MS = 60 * 60_000;
const TRANSIENT = new Set<LLMErrorKind>(["timeout", "rate_limit", "server_error", "network"]);

interface Circuit {
  failures: number;
  openUntil: number;
  reason: "failures" | "quota";
}

const THINKING_LEVELS: Record<string, ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

export class GeminiLLM implements LLMClient {
  private readonly ai: GoogleGenAI | null;
  /** Per-model circuit breaker, shared by every session on this server. */
  private readonly circuits = new Map<string, Circuit>();
  /** Models that rejected the configured thinking setting (HTTP 400); they are called without it. */
  private readonly noThinking = new Set<string>();

  constructor(
    private readonly s: Settings,
    private readonly limiter = new RateLimiter(s.llmRpm),
  ) {
    this.ai = s.geminiApiKey ? new GoogleGenAI({ apiKey: s.geminiApiKey }) : null;
  }

  get configured(): boolean {
    return this.ai !== null;
  }

  private client(): GoogleGenAI {
    if (!this.ai) throw new LLMUnavailable("not_configured", "GEMINI_API_KEY is not set");
    return this.ai;
  }

  /** Open: failed repeatedly, so it is tried last (once) until the cooldown ends. */
  circuitOpen(model: string): boolean {
    return (this.circuits.get(model)?.openUntil ?? 0) > Date.now();
  }

  /** Half-open: the cooldown ended but the model hasn't succeeded since; it gets one trial request. */
  private circuitHalfOpen(model: string): boolean {
    const c = this.circuits.get(model);
    return !!c && c.openUntil > 0 && c.openUntil <= Date.now();
  }

  /**
   * Circuit breaker: success closes the circuit; CIRCUIT_THRESHOLD consecutive transient failures (overload,
   * 429, timeouts) open it for a cooldown; a failed half-open trial re-opens it immediately. A used-up daily
   * quota opens it until the API says the quota resets.
   */
  private record(model: string, err: LLMError | null): void {
    if (err === null) {
      this.circuits.delete(model);
      return;
    }
    if (err.kind === "quota_exhausted") {
      const wait = Math.min(err.retryAfterMs ?? QUOTA_COOLDOWN_MS, 24 * 60 * 60_000);
      this.circuits.set(model, { failures: 0, openUntil: Date.now() + wait, reason: "quota" });
      return;
    }
    if (!TRANSIENT.has(err.kind)) return;
    const c = this.circuits.get(model) ?? { failures: 0, openUntil: 0, reason: "failures" };
    c.failures++;
    if (c.failures >= CIRCUIT_THRESHOLD || this.circuitHalfOpen(model)) {
      c.failures = 0;
      c.openUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
      c.reason = "failures";
    }
    this.circuits.set(model, c);
  }

  private circuitMessage(model: string): string {
    const c = this.circuits.get(model);
    const mins = Math.max(1, Math.round(((c?.openUntil ?? 0) - Date.now()) / 60_000));
    return c?.reason === "quota"
      ? `${model} has used up its daily free-tier quota, so it is tried last for about ${mins} min (until the quota resets)`
      : `${model} failed repeatedly in the last minute, so it is tried last for up to ${CIRCUIT_COOLDOWN_MS / 1000}s`;
  }

  /** Configured order, except models with an open circuit move to the back. */
  private modelOrder(first: string, rest: string[]): string[] {
    const models = [...new Set([first, ...rest])];
    return [...models.filter((m) => !this.circuitOpen(m)), ...models.filter((m) => this.circuitOpen(m))];
  }

  private attemptPlan(): string[] {
    const perModel = 1 + this.s.llmRetriesPerModel;
    // Open (last resort) and half-open (trial) models get a single attempt, no retries.
    return this.modelOrder(this.s.primaryModel, this.s.fallbackModels).flatMap((m) =>
      Array<string>(this.circuitOpen(m) || this.circuitHalfOpen(m) ? 1 : perModel).fill(m),
    );
  }

  private thinkingConfig(model: string): ThinkingConfig | undefined {
    if (this.noThinking.has(model)) return undefined;
    if (this.s.thinkingLevel) return { thinkingLevel: THINKING_LEVELS[this.s.thinkingLevel] };
    if (this.s.thinkingBudget !== null) return { thinkingBudget: this.s.thinkingBudget };
    return undefined;
  }

  private baseConfig(model: string): GenerateContentConfig {
    const thinkingConfig = this.thinkingConfig(model);
    return { temperature: this.s.temperature, ...(thinkingConfig ? { thinkingConfig } : {}) };
  }

  protected backoff(attempt: number, kind: string): number {
    return kind === "model_switch" ? 300 : backoffMs(attempt, kind as LLMErrorKind);
  }

  /** Overridable seam for tests. */
  protected async openStream(
    model: string,
    contents: Content[],
    config: GenerateContentConfig,
  ): Promise<AsyncIterable<GenerateContentResponse>> {
    return this.client().models.generateContentStream({ model, contents, config });
  }

  /** Overridable seam for tests. */
  protected async openJson(model: string, prompt: string, config: GenerateContentConfig): Promise<GenerateContentResponse> {
    return this.client().models.generateContent({ model, contents: prompt, config });
  }

  async *stream(req: StreamRequest): AsyncGenerator<StreamEvent> {
    if (!this.configured) throw new LLMUnavailable("not_configured", "GEMINI_API_KEY is not set");
    const plan = this.attemptPlan();
    const attempts: AttemptRecord[] = [];
    const skip = new Set<string>();
    let lastError: LLMError | undefined;

    if (plan[0] !== this.s.primaryModel) {
      yield {
        type: "retry",
        info: {
          failedModel: this.s.primaryModel,
          nextModel: plan[0],
          kind: "circuit_open",
          message: this.circuitMessage(this.s.primaryModel),
          backoffMs: 0,
        },
      };
    }

    for (let i = 0; i < plan.length; i++) {
      const model = plan[i];
      if (skip.has(model)) continue;
      throwIfAborted(req.signal);
      await this.limiter.acquire(model, req.signal);
      const sentThinking = this.thinkingConfig(model) !== undefined;
      let simulated = false;

      const started = performance.now();
      const ctrl = new AbortController();
      const onUserAbort = () => ctrl.abort(new UserAbortError());
      req.signal?.addEventListener("abort", onUserAbort, { once: true });
      const firstTokenTimer = setTimeout(
        () => ctrl.abort(new LLMError("timeout", `${model}: no response within ${this.s.llmFirstTokenTimeoutMs}ms`, true)),
        this.s.llmFirstTokenTimeoutMs,
      );
      const totalTimer = setTimeout(
        () => ctrl.abort(new LLMError("timeout", `${model}: exceeded ${this.s.llmTotalTimeoutMs}ms`, true)),
        this.s.llmTotalTimeoutMs,
      );

      const parts: Part[] = [];
      const functionCalls: FunctionCall[] = [];
      let text = "";
      let tokensIn = 0;
      let tokensOut = 0;
      let firstTokenMs: number | null = null;

      try {
        if (req.chaos?.llmFault && model === this.s.primaryModel) {
          simulated = true;
          await abortableSleep(400, ctrl.signal);
          throw new LLMError(req.chaos.llmFault, `Simulated ${req.chaos.llmFault} on ${model} (chaos mode)`, true);
        }
        const config: GenerateContentConfig = {
          ...this.baseConfig(model),
          systemInstruction: req.system,
          abortSignal: ctrl.signal,
          ...(req.tools?.length ? { tools: req.tools } : {}),
        };
        const stream = await this.openStream(model, req.contents, config);
        for await (const chunk of stream) {
          if (ctrl.signal.aborted) throw ctrl.signal.reason;
          if (firstTokenMs === null) {
            firstTokenMs = Math.round(performance.now() - started);
            clearTimeout(firstTokenTimer);
          }
          const usage = chunk.usageMetadata;
          if (usage) {
            tokensIn = usage.promptTokenCount ?? tokensIn;
            tokensOut = (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0) || tokensOut;
          }
          if (chunk.promptFeedback?.blockReason) {
            throw new LLMError("blocked", `Prompt blocked: ${chunk.promptFeedback.blockReason}`, false, false);
          }
          for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
            // Keep parts verbatim: thought signatures must round-trip on the next request.
            parts.push(part);
            if (part.functionCall) {
              functionCalls.push(part.functionCall);
            } else if (part.text && !part.thought) {
              text += part.text;
              yield { type: "text", text: part.text };
            }
          }
        }
        attempts.push({ model, ok: true });
        this.record(model, null);
        yield {
          type: "done",
          result: {
            model,
            parts,
            text,
            functionCalls,
            tokensIn,
            tokensOut,
            latencyMs: Math.round(performance.now() - started),
            firstTokenMs,
            attempts,
          },
        };
        return;
      } catch (raw) {
        const cause = ctrl.signal.aborted ? ctrl.signal.reason : raw;
        if (cause instanceof UserAbortError || req.signal?.aborted) throw new UserAbortError();
        const err = classify(cause);
        lastError = err;
        attempts.push({ model, ok: false, kind: err.kind, message: err.message });
        // Chaos-mode faults must not trip the shared circuit breaker for real traffic.
        if (!simulated) this.record(model, err);
        if (text) yield { type: "reset" };
        // Models differ in which thinking settings they accept: retry this model once without it.
        if (err.kind === "client_error" && sentThinking) {
          this.noThinking.add(model);
          plan.splice(i + 1, 0, model);
          yield { type: "retry", info: { failedModel: model, nextModel: model, kind: "config_rejected", message: err.message, backoffMs: 0 } };
          continue;
        }
        if (!err.tryFallback) break;
        // Not retryable, or the server asks for a long wait: don't sit on this model, move to the next one.
        if (!err.retryable || (err.retryAfterMs ?? 0) > MAX_INLINE_RETRY_WAIT_MS) skip.add(model);
        const remaining = plan.slice(i + 1).filter((m) => !skip.has(m));
        if (!remaining.length) break;
        const sameModel = remaining[0] === model;
        const delay = sameModel
          ? Math.max(this.backoff(attempts.filter((a) => a.model === model).length - 1, err.kind), err.retryAfterMs ?? 0)
          : this.backoff(0, "model_switch");
        yield { type: "retry", info: { failedModel: model, nextModel: remaining[0], kind: err.kind, message: err.message, backoffMs: delay } };
        await abortableSleep(delay, req.signal);
      } finally {
        clearTimeout(firstTokenTimer);
        clearTimeout(totalTimer);
        req.signal?.removeEventListener("abort", onUserAbort);
      }
    }
    throw new LLMUnavailable(lastError?.kind ?? "unknown", lastError?.message ?? "LLM unavailable");
  }

  async generateJson<T>(req: {
    model: string;
    prompt: string;
    jsonSchema: unknown;
    parse: (value: unknown) => T;
    signal?: AbortSignal;
  }): Promise<JsonResult<T>> {
    // The requested model first, then the fallback chain: one attempt each, at most three models.
    const plan = this.modelOrder(req.model, this.s.fallbackModels).slice(0, 3);
    let last: LLMError | undefined;
    for (let i = 0; i < plan.length; i++) {
      const model = plan[i];
      throwIfAborted(req.signal);
      await this.limiter.acquire(model, req.signal);
      const sentThinking = this.thinkingConfig(model) !== undefined;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new LLMError("timeout", `${model}: JSON generation timed out`, true)), 20_000);
      const onUserAbort = () => ctrl.abort(new UserAbortError());
      req.signal?.addEventListener("abort", onUserAbort, { once: true });
      try {
        const resp = await this.openJson(model, req.prompt, {
          ...this.baseConfig(model),
          temperature: 0,
          responseMimeType: "application/json",
          responseJsonSchema: req.jsonSchema,
          abortSignal: ctrl.signal,
        });
        this.record(model, null);
        const usage = resp.usageMetadata;
        return {
          model,
          value: req.parse(JSON.parse(resp.text ?? "{}")),
          tokensIn: usage?.promptTokenCount ?? 0,
          tokensOut: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
        };
      } catch (raw) {
        const cause = ctrl.signal.aborted ? ctrl.signal.reason : raw;
        if (cause instanceof UserAbortError || req.signal?.aborted) throw new UserAbortError();
        last = classify(cause);
        this.record(model, last);
        if (last.kind === "client_error" && sentThinking) {
          this.noThinking.add(model);
          plan.splice(i + 1, 0, model);
          continue;
        }
        if (!last.tryFallback) break;
        if (i + 1 < plan.length) await abortableSleep(this.backoff(0, plan[i + 1] === model ? last.kind : "model_switch"), req.signal);
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onUserAbort);
      }
    }
    throw new LLMUnavailable(last?.kind ?? "unknown", last?.message ?? "JSON generation failed");
  }

  async embed(texts: string[], task: EmbedTask): Promise<number[][]> {
    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += 100) {
      const batch = texts.slice(start, start + 100);
      let last: LLMError | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        await this.limiter.acquire(this.s.embeddingModel);
        try {
          const resp = await this.client().models.embedContent({
            model: this.s.embeddingModel,
            contents: batch,
            config: { taskType: task, outputDimensionality: this.s.embeddingDim, abortSignal: AbortSignal.timeout(30_000) },
          });
          const values = (resp.embeddings ?? []).map((e) => e.values ?? []);
          if (values.length !== batch.length) throw new LLMError("unknown", "Embedding count mismatch", true);
          vectors.push(...values);
          last = undefined;
          break;
        } catch (raw) {
          last = classify(raw);
          if (!last.retryable) break;
          await abortableSleep(this.backoff(attempt, last.kind));
        }
      }
      if (last) throw new LLMUnavailable(last.kind, `Embedding failed: ${last.message}`);
    }
    return vectors;
  }
}
