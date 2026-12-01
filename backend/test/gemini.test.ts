import { ApiError, type Content, type GenerateContentConfig, type GenerateContentResponse } from "@google/genai";
import { describe, expect, it, vi } from "vitest";
import type { Settings } from "../src/config.js";
import { CIRCUIT_COOLDOWN_MS, GeminiLLM, type StreamEvent } from "../src/llm/gemini.js";
import { LLMUnavailable, UserAbortError, apiErrorMessage, classify } from "../src/llm/resilience.js";
import { testSettings } from "./helpers.js";

type Behaviour = "ok" | "hang" | "midstream_503" | { status: number; message?: string };

const PRIMARY = "model-primary";

// Real free-tier 429 bodies (abridged). The daily one carries quotaId ...PerDay... and a multi-hour retryDelay.
const DAILY_QUOTA_429 = JSON.stringify({
  error: {
    code: 429,
    message: "You exceeded your current quota. Generate content requests per day limit exceeded on Free Tier. Please retry in 7h24m30s.",
    status: "RESOURCE_EXHAUSTED",
    details: [
      { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier", quotaValue: "20" }] },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "26670s" },
    ],
  },
});
const minuteQuota429 = (seconds: number) =>
  JSON.stringify({
    error: {
      code: 429,
      message: `You exceeded your current quota. Please retry in ${seconds}s.`,
      status: "RESOURCE_EXHAUSTED",
      details: [
        { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier" }] },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: `${seconds}s` },
      ],
    },
  });
const FALLBACK_A = "model-fallback-a";
const FALLBACK_B = "model-fallback-b";

const chunk = (text: string, usage = false) =>
  ({
    candidates: [{ content: { role: "model", parts: [{ text }] } }],
    ...(usage ? { usageMetadata: { promptTokenCount: 42, candidatesTokenCount: 7 } } : {}),
  }) as unknown as GenerateContentResponse;

class FakeGemini extends GeminiLLM {
  readonly calls: string[] = [];
  readonly configs: GenerateContentConfig[] = [];
  readonly jsonCalls: string[] = [];
  constructor(
    private readonly behaviours: Behaviour[],
    overrides: Partial<Settings> = {},
    private readonly jsonBehaviours: Behaviour[] = [],
  ) {
    super(
      testSettings({
        primaryModel: PRIMARY,
        fallbackModels: [FALLBACK_A, FALLBACK_B],
        llmFirstTokenTimeoutMs: 60,
        llmTotalTimeoutMs: 500,
        llmRetriesPerModel: 1,
        llmRpm: 1000,
        ...overrides,
      }),
    );
  }
  protected override backoff(): number {
    return 1;
  }
  protected override async openStream(model: string, _c: Content[], config: GenerateContentConfig) {
    this.calls.push(model);
    this.configs.push(config);
    const behaviour = this.behaviours.shift() ?? "ok";
    const signal = config.abortSignal!;
    if (typeof behaviour === "object") throw new ApiError({ message: behaviour.message ?? `HTTP ${behaviour.status}`, status: behaviour.status });
    return (async function* () {
      if (behaviour === "hang") {
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
      }
      yield chunk("Hello ");
      if (behaviour === "midstream_503") throw new ApiError({ message: "HTTP 503", status: 503 });
      yield chunk("world", true);
    })();
  }
  protected override async openJson(model: string) {
    this.jsonCalls.push(model);
    const behaviour = this.jsonBehaviours.shift() ?? "ok";
    if (typeof behaviour === "object") throw new ApiError({ message: `HTTP ${behaviour.status}`, status: behaviour.status });
    return { text: '{"ok":true}', usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3 } } as unknown as GenerateContentResponse;
  }
}

async function drain(llm: GeminiLLM, extra: Partial<Parameters<GeminiLLM["stream"]>[0]> = {}) {
  const events: StreamEvent[] = [];
  for await (const ev of llm.stream({ system: "sys", contents: [{ role: "user", parts: [{ text: "hi" }] }], ...extra })) {
    events.push(ev);
  }
  return events;
}

const done = (events: StreamEvent[]) => events.find((e) => e.type === "done") as Extract<StreamEvent, { type: "done" }>;
const retries = (events: StreamEvent[]) => events.filter((e) => e.type === "retry").map((e) => (e as Extract<StreamEvent, { type: "retry" }>).info);

describe("GeminiLLM resilience", () => {
  it("streams text and reports token usage", async () => {
    const llm = new FakeGemini(["ok"]);
    const events = await drain(llm);
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toBe("Hello world");
    expect(done(events).result).toMatchObject({ text: "Hello world", tokensIn: 42, tokensOut: 7, model: PRIMARY });
  });

  it("retries rate limits, then falls back to the next model in the chain", async () => {
    const llm = new FakeGemini([{ status: 429 }, { status: 429 }, "ok"]);
    const events = await drain(llm);
    expect(llm.calls).toEqual([PRIMARY, PRIMARY, FALLBACK_A]);
    expect(retries(events).map((r) => [r.kind, r.nextModel])).toEqual([
      ["rate_limit", PRIMARY],
      ["rate_limit", FALLBACK_A],
    ]);
    expect(done(events).result.model).toBe(FALLBACK_A);
  });

  it("walks the whole fallback chain before giving up", async () => {
    const llm = new FakeGemini([{ status: 503 }, { status: 503 }, { status: 503 }, { status: 503 }, "ok"]);
    const events = await drain(llm);
    expect(llm.calls).toEqual([PRIMARY, PRIMARY, FALLBACK_A, FALLBACK_A, FALLBACK_B]);
    expect(done(events).result.model).toBe(FALLBACK_B);
  });

  it("times out a hung stream instead of waiting forever", async () => {
    const llm = new FakeGemini(["hang", "ok"]);
    const events = await drain(llm);
    expect(events.find((e) => e.type === "retry")).toMatchObject({ info: { kind: "timeout" } });
    expect(done(events).result.text).toBe("Hello world");
  });

  it("emits reset when a stream dies mid-answer so the UI drops partial text", async () => {
    const llm = new FakeGemini(["midstream_503", "ok"]);
    const types = (await drain(llm)).map((e) => e.type);
    expect(types).toEqual(["text", "reset", "retry", "text", "text", "done"]);
  });

  it("skips straight to the fallback when the primary model doesn't exist", async () => {
    const llm = new FakeGemini([{ status: 404 }, "ok"]);
    await drain(llm);
    expect(llm.calls).toEqual([PRIMARY, FALLBACK_A]);
  });

  it("does not retry a rejected request (400) on the same model, but tries the next one", async () => {
    const llm = new FakeGemini([{ status: 400 }, "ok"]);
    const events = await drain(llm);
    expect(llm.calls).toEqual([PRIMARY, FALLBACK_A]);
    expect(retries(events)[0]).toMatchObject({ kind: "client_error", nextModel: FALLBACK_A });
  });

  it("retries without the thinking setting when a model rejects it, and remembers that", async () => {
    const llm = new FakeGemini([{ status: 400 }, "ok", "ok"], { thinkingLevel: "low" });
    const events = await drain(llm);
    expect(llm.calls).toEqual([PRIMARY, PRIMARY]);
    expect(llm.configs[0].thinkingConfig).toEqual({ thinkingLevel: "LOW" });
    expect(llm.configs[1].thinkingConfig).toBeUndefined();
    expect(retries(events)[0]).toMatchObject({ kind: "config_rejected", nextModel: PRIMARY });
    await drain(llm);
    expect(llm.configs[2].thinkingConfig).toBeUndefined();
  });

  it("sends no thinking setting by default", async () => {
    const llm = new FakeGemini(["ok"]);
    await drain(llm);
    expect(llm.configs[0].thinkingConfig).toBeUndefined();
  });

  it("opens the circuit after repeated overloads so later turns go straight to a healthy model", async () => {
    const llm = new FakeGemini([{ status: 503 }, { status: 503 }, "ok", "ok"]);
    await drain(llm);
    expect(llm.circuitOpen(PRIMARY)).toBe(true);

    const events = await drain(llm);
    expect(llm.calls.slice(3)).toEqual([FALLBACK_A]);
    expect(retries(events)[0]).toMatchObject({ kind: "circuit_open", failedModel: PRIMARY, nextModel: FALLBACK_A });
  });

  it("still tries open-circuit models once each as a last resort", async () => {
    const llm = new FakeGemini(Array(9).fill({ status: 503 }));
    await expect(drain(llm)).rejects.toBeInstanceOf(LLMUnavailable);
    expect(llm.calls).toEqual([PRIMARY, PRIMARY, FALLBACK_A, FALLBACK_A, FALLBACK_B, FALLBACK_B]);
    // Every circuit is open now: one attempt per model, in configured order, no retries.
    await expect(drain(llm)).rejects.toBeInstanceOf(LLMUnavailable);
    expect(llm.calls.slice(6)).toEqual([PRIMARY, FALLBACK_A, FALLBACK_B]);
  });

  it("after the cooldown, a failed half-open trial re-opens the circuit at once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const llm = new FakeGemini([{ status: 503 }, { status: 503 }, "ok", { status: 503 }, "ok", "ok"]);
      await drain(llm);
      vi.setSystemTime(Date.now() + CIRCUIT_COOLDOWN_MS + 1);
      await drain(llm);
      expect(llm.calls.slice(3)).toEqual([PRIMARY, FALLBACK_A]); // one trial on the primary, no retry
      expect(llm.circuitOpen(PRIMARY)).toBe(true);
      await drain(llm);
      expect(llm.calls.slice(5)).toEqual([FALLBACK_A]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("after the cooldown, a successful half-open trial closes the circuit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const llm = new FakeGemini([{ status: 503 }, { status: 503 }, "ok", "ok", { status: 503 }, "ok"]);
      await drain(llm);
      vi.setSystemTime(Date.now() + CIRCUIT_COOLDOWN_MS + 1);
      await drain(llm);
      expect(llm.circuitOpen(PRIMARY)).toBe(false);
      await drain(llm);
      expect(llm.calls.slice(4)).toEqual([PRIMARY, PRIMARY]); // closed again: full retries on the primary
    } finally {
      vi.useRealTimers();
    }
  });

  it("a used-up daily quota skips the model at once and keeps it skipped until the quota resets", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const llm = new FakeGemini([{ status: 429, message: DAILY_QUOTA_429 }, "ok", "ok"]);
      const events = await drain(llm);
      expect(llm.calls).toEqual([PRIMARY, FALLBACK_A]); // no pointless retry on the exhausted model
      expect(retries(events)[0]).toMatchObject({ kind: "quota_exhausted", nextModel: FALLBACK_A });

      vi.setSystemTime(Date.now() + 2 * 60 * 60_000); // two hours later: still exhausted
      const later = await drain(llm);
      expect(llm.calls.slice(2)).toEqual([FALLBACK_A]);
      expect(retries(later)[0]).toMatchObject({ kind: "circuit_open" });
      expect(retries(later)[0].message).toMatch(/daily free-tier quota/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a per-minute rate limit with a long suggested wait moves on instead of waiting", async () => {
    const llm = new FakeGemini([{ status: 429, message: minuteQuota429(39) }, "ok"]);
    await drain(llm);
    expect(llm.calls).toEqual([PRIMARY, FALLBACK_A]);
  });

  it("raises LLMUnavailable when every attempt fails", async () => {
    const llm = new FakeGemini(Array(6).fill({ status: 503 }));
    await expect(drain(llm)).rejects.toBeInstanceOf(LLMUnavailable);
  });

  it("chaos mode fails the primary model so the fallback path can be demoed", async () => {
    const llm = new FakeGemini(["ok"]);
    const events = await drain(llm, { chaos: { toolFailureRate: 0, llmFault: "rate_limit" } });
    expect(llm.calls).toEqual([FALLBACK_A]);
    expect(done(events).result.attempts.map((a) => a.ok)).toEqual([false, false, true]);
  });

  it("chaos faults do not trip the shared circuit breaker", async () => {
    const llm = new FakeGemini(["ok", "ok"]);
    await drain(llm, { chaos: { toolFailureRate: 0, llmFault: "server_error" } });
    expect(llm.circuitOpen(PRIMARY)).toBe(false);
    await drain(llm);
    expect(llm.calls).toEqual([FALLBACK_A, PRIMARY]);
  });

  it("stops immediately when the user interrupts", async () => {
    const llm = new FakeGemini(["hang"]);
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 10);
    await expect(drain(llm, { signal: ctrl.signal })).rejects.toBeInstanceOf(UserAbortError);
    expect(llm.calls).toHaveLength(1);
  });

  it("fails fast when no API key is configured", async () => {
    const llm = new GeminiLLM(testSettings({ geminiApiKey: "" }));
    await expect(drain(llm)).rejects.toMatchObject({ kind: "not_configured" });
  });
});

describe("error classification", () => {
  // Shape of a real Gemini 503: the body's message is itself a JSON-encoded error.
  const overloaded = JSON.stringify({
    error: {
      message: JSON.stringify({ error: { code: 503, message: "This model is currently experiencing high demand.", status: "UNAVAILABLE" } }, null, 2),
      code: 503,
      status: "Service Unavailable",
    },
  });

  it("unwraps doubly-encoded Gemini error bodies into a readable message", () => {
    expect(apiErrorMessage(overloaded)).toBe("This model is currently experiencing high demand.");
    expect(apiErrorMessage("plain text")).toBe("plain text");
  });

  it("classifies API errors by status with a readable message", () => {
    const err = classify(new ApiError({ message: overloaded, status: 503 }));
    expect(err).toMatchObject({ kind: "server_error", retryable: true, message: "503: This model is currently experiencing high demand." });
    expect(classify(new ApiError({ message: "x", status: 429 })).kind).toBe("rate_limit");
    expect(classify(new ApiError({ message: DAILY_QUOTA_429, status: 429 }))).toMatchObject({
      kind: "quota_exhausted",
      retryable: false,
      tryFallback: true,
      retryAfterMs: 26_670_000,
    });
    expect(classify(new ApiError({ message: minuteQuota429(39), status: 429 }))).toMatchObject({ kind: "rate_limit", retryable: true, retryAfterMs: 39_000 });
    expect(classify(new ApiError({ message: "x", status: 404 }))).toMatchObject({ kind: "model_not_found", retryable: false, tryFallback: true });
    expect(classify(new ApiError({ message: "x", status: 400 }))).toMatchObject({ kind: "client_error", retryable: false, tryFallback: true });
  });
});

describe("GeminiLLM.generateJson", () => {
  const req = (model = PRIMARY) => ({ model, prompt: "p", jsonSchema: {}, parse: (v: unknown) => v as { ok: boolean } });

  it("returns parsed JSON from the requested model", async () => {
    const llm = new FakeGemini([], {}, ["ok"]);
    const res = await llm.generateJson(req());
    expect(res).toMatchObject({ model: PRIMARY, value: { ok: true }, tokensIn: 10, tokensOut: 3 });
  });

  it("falls back to the next model when the verifier model is overloaded", async () => {
    const llm = new FakeGemini([], {}, [{ status: 503 }, "ok"]);
    const res = await llm.generateJson(req());
    expect(llm.jsonCalls).toEqual([PRIMARY, FALLBACK_A]);
    expect(res.model).toBe(FALLBACK_A);
  });

  it("gives up after three models", async () => {
    const llm = new FakeGemini([], {}, [{ status: 503 }, { status: 503 }, { status: 503 }, "ok"]);
    await expect(llm.generateJson(req())).rejects.toBeInstanceOf(LLMUnavailable);
    expect(llm.jsonCalls).toHaveLength(3);
  });
});
