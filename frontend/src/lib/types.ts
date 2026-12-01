// Mirrors the backend SSE contract (backend/src/agent/events.ts). Keep the two in sync.

export type Modality = "text" | "voice";
export type StepKind = "llm" | "tool" | "retrieval" | "verify" | "system";
export type StepStatus = "running" | "ok" | "error" | "warning";

export interface SessionState {
  verified: boolean;
  customerName: string | null;
  tier: string | null;
  contractStatus: string | null;
  locked: boolean;
}

export interface Ticket {
  id: string;
  reason: string;
  summary: string;
  priority: "low" | "normal" | "high";
  createdAt: number;
}

export interface Span {
  id: string;
  name: string;
  kind: StepKind;
  startMs: number;
  durationMs: number | null;
  status: StepStatus;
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

export interface StepEvent {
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

export interface RetrievalEvent {
  type: "retrieval";
  stepId: string;
  query: string;
  tiers: string[] | null;
  topScore: number;
  threshold: number;
  confident: boolean;
  chunks: Array<{ source: string; score: number; tier: string; preview: string }>;
}

export interface GroundingEvent {
  type: "grounding";
  verdict: string;
  confidence: number;
  unsupportedClaims: string[];
  reasoning: string;
  action: "pass" | "retracted" | "unverified";
}

export interface DoneEvent {
  type: "done";
  turnId: string;
  text: string;
  citations: string[];
  interrupted: boolean;
  escalated: boolean;
  summary: TraceSummary;
  state: SessionState;
}

export type AgentEvent =
  | { type: "session"; sessionId: string; turnId: string; modality: Modality }
  | StepEvent
  | { type: "token"; text: string }
  | { type: "reset"; text: string }
  | RetrievalEvent
  | GroundingEvent
  | { type: "replace"; text: string; reason: string }
  | { type: "escalation"; ticket: Ticket }
  | { type: "trace"; span: Span }
  | { type: "error"; kind: string; message: string; recoverable: boolean }
  | DoneEvent;

// ---- REST payloads --------------------------------------------------------------------------

export interface Health {
  status: string;
  llmConfigured: boolean;
  vectorStore: string;
  index: { state: string; chunks?: number; error?: string } & Record<string, unknown>;
  models: { primary: string; fallbacks: string[]; verifier: string };
  chaosEnabled: boolean;
}

export interface DemoCustomer {
  email: string;
  pin: string;
  name: string;
  tier: string;
  scenario: string;
}

export interface StoredMessage {
  role: "user" | "assistant";
  content: string;
  modality: Modality;
  turnId: string;
  ts: number;
  interrupted?: boolean;
  escalated?: boolean;
  citations?: string[];
}

export interface SessionSnapshot {
  sessionId: string;
  messages: StoredMessage[];
  tickets: Ticket[];
  state: SessionState;
}

export interface StoredTrace {
  sessionId: string;
  turnId: string;
  startedAt: number;
  summary: TraceSummary;
  spans: Span[];
}

export interface Chaos {
  toolFailureRate: number;
  llmFault: "timeout" | "rate_limit" | "server_error" | null;
}
