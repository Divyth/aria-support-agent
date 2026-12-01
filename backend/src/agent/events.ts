// SSE event contract shared with the frontend. Each event is sent as `event: <type>` + JSON data.
import type { Modality, Ticket } from "../infra/sessionStore.js";
import type { Span, TraceSummary } from "../infra/tracer.js";

export type StepKind = "llm" | "tool" | "retrieval" | "verify" | "system";
export type StepStatus = "running" | "ok" | "error" | "warning";

export interface SessionState {
  verified: boolean;
  customerName: string | null;
  tier: string | null;
  contractStatus: string | null;
  locked: boolean;
}

export type AgentEvent =
  | { type: "session"; sessionId: string; turnId: string; modality: Modality }
  | {
      type: "step";
      id: string;
      kind: StepKind;
      name: string;
      label: string;
      status: StepStatus;
      detail?: string;
      args?: Record<string, unknown>;
      result?: unknown;
      error?: string;
      durationMs?: number | null;
      attempts?: number;
    }
  | { type: "token"; text: string }
  /** Discard streamed text back to `text` (a model attempt failed mid-stream and is being retried). */
  | { type: "reset"; text: string }
  | {
      type: "retrieval";
      stepId: string;
      query: string;
      tiers: string[] | null;
      topScore: number;
      threshold: number;
      confident: boolean;
      chunks: Array<{ source: string; score: number; tier: string; preview: string }>;
    }
  | {
      type: "grounding";
      verdict: string;
      confidence: number;
      unsupportedClaims: string[];
      reasoning: string;
      action: "pass" | "retracted" | "unverified";
    }
  /** Replace the assistant message text entirely (retraction or graceful fallback). */
  | { type: "replace"; text: string; reason: string }
  | { type: "escalation"; ticket: Ticket }
  | { type: "trace"; span: Span }
  | { type: "error"; kind: string; message: string; recoverable: boolean }
  | {
      type: "done";
      turnId: string;
      text: string;
      citations: string[];
      interrupted: boolean;
      escalated: boolean;
      summary: TraceSummary;
      state: SessionState;
    };
