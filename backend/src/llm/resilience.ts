import { setTimeout as sleep } from "node:timers/promises";
import { ApiError } from "@google/genai";

export type LLMErrorKind =
  | "timeout"
  | "rate_limit"
  | "quota_exhausted"
  | "server_error"
  | "model_not_found"
  | "client_error"
  | "network"
  | "blocked"
  | "not_configured"
  | "unknown";

export class LLMError extends Error {
  readonly kind: LLMErrorKind;
  readonly retryable: boolean;
  readonly tryFallback: boolean;
  /** Server-suggested wait before retrying (from the API's RetryInfo), if any. */
  readonly retryAfterMs?: number;

  constructor(kind: LLMErrorKind, message: string, retryable: boolean, tryFallback = true, retryAfterMs?: number) {
    super(message);
    this.kind = kind;
    this.retryable = retryable;
    this.tryFallback = tryFallback;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Every model and retry was exhausted; the agent should degrade gracefully. */
export class LLMUnavailable extends Error {
  readonly kind: LLMErrorKind;
  constructor(kind: LLMErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

/** The user interrupted the turn (barge-in, stop button, or disconnect). Never retried. */
export class UserAbortError extends Error {
  constructor() {
    super("Turn interrupted by user");
  }
}

/** Gemini API errors arrive as (sometimes doubly) JSON-encoded bodies; dig out the human-readable message. */
export function apiErrorMessage(raw: string): string {
  let text = raw;
  for (let depth = 0; depth < 3; depth++) {
    try {
      const inner = (JSON.parse(text) as { error?: { message?: unknown } } | null)?.error?.message;
      if (typeof inner !== "string") break;
      text = inner;
    } catch {
      break;
    }
  }
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

/** Reads the API's RetryInfo ("retryDelay":"39s") from a raw error body. */
export function retryDelayMs(raw: string): number | undefined {
  const m = raw.match(/\\?"retryDelay\\?"\s*:\s*\\?"(\d+(?:\.\d+)?)s/);
  return m ? Math.round(Number(m[1]) * 1000) : undefined;
}

export function classify(err: unknown): LLMError {
  if (err instanceof LLMError) return err;
  if (err instanceof ApiError) {
    const msg = `${err.status}: ${apiErrorMessage(err.message)}`;
    if (err.status === 429) {
      const retryAfter = retryDelayMs(err.message);
      // Free-tier daily quotas (quotaId ...PerDay...) reset hours later: never retry, go straight to the next model.
      if (/PerDay/i.test(err.message)) return new LLMError("quota_exhausted", msg, false, true, retryAfter);
      return new LLMError("rate_limit", msg, true, true, retryAfter);
    }
    if (err.status >= 500) return new LLMError("server_error", msg, true);
    if (err.status === 404) return new LLMError("model_not_found", msg, false);
    // Not retried on the same model, but other models may accept it: models differ in supported
    // parameters (e.g. thinking settings), so a 400 from one is not proof the request is bad everywhere.
    return new LLMError("client_error", msg, false);
  }
  if (err instanceof Error && err.name === "TimeoutError") {
    return new LLMError("timeout", err.message, true);
  }
  if (err instanceof TypeError && /fetch|network|socket/i.test(err.message)) {
    return new LLMError("network", err.message, true);
  }
  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return new LLMError("unknown", message.slice(0, 300), false);
}

export function backoffMs(attempt: number, kind: LLMErrorKind): number {
  const base = kind === "rate_limit" ? 2000 : 750;
  return Math.min(8000, base * 2 ** attempt) + Math.floor(Math.random() * 400);
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new UserAbortError();
}

export async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await sleep(ms, undefined, { signal });
  } catch {
    throw new UserAbortError();
  }
}

/**
 * Client-side sliding-window limiter per model, sized to the free-tier RPM so bursts queue
 * briefly instead of hammering the API into 429s.
 */
export class RateLimiter {
  private readonly calls = new Map<string, number[]>();
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly rpm: number) {}

  acquire(key: string, signal?: AbortSignal): Promise<number> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev.then(async () => {
      const calls = this.calls.get(key) ?? [];
      this.calls.set(key, calls);
      let waited = 0;
      for (;;) {
        const now = Date.now();
        while (calls.length && now - calls[0] >= 60_000) calls.shift();
        if (calls.length < Math.max(1, this.rpm)) {
          calls.push(now);
          return waited;
        }
        const delay = 60_000 - (now - calls[0]) + 50;
        waited += delay;
        await abortableSleep(delay, signal);
      }
    });
    this.queues.set(
      key,
      next.catch(() => undefined),
    );
    return next;
  }
}
