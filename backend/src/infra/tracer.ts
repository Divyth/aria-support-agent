import { randomUUID } from "node:crypto";
import { estimateCost, isPriced } from "./cost.js";

export type SpanKind = "llm" | "tool" | "retrieval" | "verify" | "system";
export type SpanStatus = "running" | "ok" | "error" | "warning";

export interface Span {
  id: string;
  name: string;
  kind: SpanKind;
  startMs: number;
  durationMs: number | null;
  status: SpanStatus;
  model?: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  input?: string;
  output?: string;
  error?: string;
  meta: Record<string, unknown>;
}

export interface TraceSummary {
  latencyMs: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  llmCalls: number;
  toolCalls: number;
}

const MAX_TEXT = 8000;

function clip(text: string | undefined): string | undefined {
  if (text === undefined || text.length <= MAX_TEXT) return text;
  return `${text.slice(0, MAX_TEXT)}... [truncated ${text.length - MAX_TEXT} chars]`;
}

export class Trace {
  readonly startedAt = Date.now();
  readonly spans: Span[] = [];
  private readonly t0 = performance.now();

  constructor(
    readonly sessionId: string,
    readonly turnId: string,
  ) {}

  private now(): number {
    return Math.round((performance.now() - this.t0) * 10) / 10;
  }

  start(name: string, kind: SpanKind, input?: string, meta: Record<string, unknown> = {}): Span {
    const span: Span = {
      id: randomUUID().slice(0, 8),
      name,
      kind,
      startMs: this.now(),
      durationMs: null,
      status: "running",
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      input: clip(input),
      meta,
    };
    this.spans.push(span);
    return span;
  }

  end(
    span: Span,
    opts: {
      status?: SpanStatus;
      output?: string;
      error?: string;
      model?: string;
      tokensIn?: number;
      tokensOut?: number;
      meta?: Record<string, unknown>;
    } = {},
  ): Span {
    span.durationMs = Math.round((this.now() - span.startMs) * 10) / 10;
    span.status = opts.status ?? "ok";
    span.output = clip(opts.output);
    span.error = opts.error;
    Object.assign(span.meta, opts.meta);
    if (opts.model) {
      span.model = opts.model;
      span.tokensIn = opts.tokensIn ?? 0;
      span.tokensOut = opts.tokensOut ?? 0;
      span.costUsd = estimateCost(opts.model, span.tokensIn, span.tokensOut);
      // Flags a model that is not on the published price list, so the UI can say the cost is a guess.
      if (!isPriced(opts.model)) span.meta.costApprox = true;
    }
    return span;
  }

  summary(): TraceSummary {
    const llm = this.spans.filter((s) => s.model);
    return {
      latencyMs: this.now(),
      tokensIn: llm.reduce((n, s) => n + s.tokensIn, 0),
      tokensOut: llm.reduce((n, s) => n + s.tokensOut, 0),
      costUsd: Number(llm.reduce((n, s) => n + s.costUsd, 0).toFixed(8)),
      llmCalls: this.spans.filter((s) => s.kind === "llm" || s.kind === "verify").length,
      toolCalls: this.spans.filter((s) => s.kind === "tool").length,
    };
  }

  toJSON() {
    return { sessionId: this.sessionId, turnId: this.turnId, startedAt: this.startedAt, summary: this.summary(), spans: this.spans };
  }
}
