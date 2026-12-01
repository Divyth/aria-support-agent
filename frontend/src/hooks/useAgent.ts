import { useCallback, useEffect, useReducer, useRef } from "react";
import { HttpError, api, streamChat } from "../lib/api";
import { uid } from "../lib/format";
import type {
  AgentEvent,
  Chaos,
  DoneEvent,
  GroundingEvent,
  Modality,
  RetrievalEvent,
  SessionState,
  Span,
  StepEvent,
  Ticket,
  TraceSummary,
} from "../lib/types";

const SESSION_KEY = "aria.sessionId";

export interface Step extends Omit<StepEvent, "type"> {
  warnings: string[];
}

export interface Notice {
  level: "info" | "warning" | "error";
  text: string;
}

export interface UserMsg {
  id: string;
  role: "user";
  text: string;
  modality: Modality;
  turnId?: string;
}

export interface AssistantMsg {
  id: string;
  role: "assistant";
  text: string;
  modality: Modality;
  turnId?: string;
  status: "streaming" | "done" | "interrupted" | "error";
  steps: Step[];
  retrievals: Omit<RetrievalEvent, "type">[];
  grounding?: Omit<GroundingEvent, "type">;
  tickets: Ticket[];
  notices: Notice[];
  citations: string[];
  summary?: TraceSummary;
  escalated: boolean;
  /** Restored from history: the live step details are only in the trace drawer. */
  restored?: boolean;
}

export type ChatMsg = UserMsg | AssistantMsg;

export interface TurnTrace {
  turnId: string;
  userText: string;
  modality: Modality;
  startedAt: number;
  spans: Span[];
  summary?: TraceSummary;
  live: boolean;
}

interface State {
  sessionId: string | null;
  messages: ChatMsg[];
  traces: TurnTrace[];
  tickets: Ticket[];
  session: SessionState;
  restoring: boolean;
}

const EMPTY_SESSION: SessionState = { verified: false, customerName: null, tier: null, contractStatus: null, locked: false };
const INITIAL: State = { sessionId: null, messages: [], traces: [], tickets: [], session: EMPTY_SESSION, restoring: true };

type Action =
  | { type: "restore"; state: Partial<State> }
  | { type: "reset" }
  | { type: "send"; user: UserMsg; assistant: AssistantMsg }
  | { type: "event"; msgId: string; ev: AgentEvent }
  | { type: "end"; msgId: string; status: "interrupted" | "error"; notice?: Notice };

const REPLACE_NOTICES: Record<string, Notice> = {
  grounding_failed: { level: "warning", text: "Draft answer withdrawn: it could not be verified against the policy documents, so it was escalated instead." },
  grounding_failed_no_evidence: {
    level: "warning",
    text: "Draft answer withdrawn: it wasn't backed by any retrieved document, so it was not shown.",
  },
  llm_unavailable: { level: "error", text: "The AI service is unavailable (after retries and model fallback). A safe fallback reply was sent and a ticket opened." },
  step_limit: { level: "warning", text: "The agent hit its step budget without finishing, so the request was escalated." },
  empty_response: { level: "warning", text: "The model returned an empty response." },
};

function upsert<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i < 0) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

function applyEvent(msg: AssistantMsg, ev: AgentEvent): AssistantMsg {
  switch (ev.type) {
    case "session":
      return { ...msg, turnId: ev.turnId };
    case "token":
      return { ...msg, text: msg.text + ev.text };
    case "reset":
      return {
        ...msg,
        text: ev.text,
        notices: [...msg.notices, { level: "info", text: "A model call failed mid-answer; the partial text was discarded and the answer was regenerated." }],
      };
    case "step": {
      const { type: _t, ...data } = ev;
      const prev = msg.steps.find((s) => s.id === ev.id);
      const warnings = prev?.warnings ?? [];
      const step: Step = {
        ...prev,
        ...data,
        warnings: ev.status === "warning" && ev.detail && !warnings.includes(ev.detail) ? [...warnings, ev.detail] : warnings,
      };
      return { ...msg, steps: upsert(msg.steps, step) };
    }
    case "retrieval": {
      const { type: _t, ...data } = ev;
      return { ...msg, retrievals: [...msg.retrievals, data] };
    }
    case "grounding": {
      const { type: _t, ...data } = ev;
      const notices =
        ev.action === "unverified"
          ? [...msg.notices, { level: "warning" as const, text: "The grounding verifier was unavailable, so this answer is marked unverified." }]
          : msg.notices;
      return { ...msg, grounding: data, notices };
    }
    case "replace":
      return { ...msg, text: ev.text, notices: [...msg.notices, REPLACE_NOTICES[ev.reason] ?? { level: "info", text: `Answer replaced (${ev.reason}).` }] };
    case "escalation":
      return { ...msg, escalated: true, tickets: upsert(msg.tickets, ev.ticket) };
    case "error":
      return { ...msg, notices: [...msg.notices, { level: "error", text: `${ev.kind.replace(/_/g, " ")}: ${ev.message}` }] };
    case "done":
      return {
        ...msg,
        text: ev.text,
        status: ev.interrupted ? "interrupted" : "done",
        citations: ev.citations,
        summary: ev.summary,
        escalated: ev.escalated || msg.escalated,
      };
    default:
      return msg;
  }
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "restore":
      return { ...state, ...action.state, restoring: false };
    case "reset":
      return { ...INITIAL, restoring: false };
    case "send":
      return { ...state, messages: [...state.messages, action.user, action.assistant] };
    case "end":
      return {
        ...state,
        messages: state.messages.map((m) =>
          m.id === action.msgId && m.role === "assistant" && m.status === "streaming"
            ? { ...m, status: action.status, notices: action.notice ? [...m.notices, action.notice] : m.notices }
            : m,
        ),
        traces: state.traces.map((t) => (t.live ? { ...t, live: false } : t)),
      };
    case "event": {
      const { ev, msgId } = action;
      let { traces, tickets, session, sessionId } = state;
      const idx = state.messages.findIndex((m) => m.id === msgId);
      const msg = state.messages[idx];
      if (!msg || msg.role !== "assistant") return state;
      const messages = state.messages.slice();
      messages[idx] = applyEvent(msg, ev);

      if (ev.type === "session") {
        sessionId = ev.sessionId;
        const user = messages[idx - 1];
        if (user?.role === "user") messages[idx - 1] = { ...user, turnId: ev.turnId };
        traces = [
          ...traces,
          { turnId: ev.turnId, userText: user?.text ?? "", modality: ev.modality, startedAt: Date.now(), spans: [], live: true },
        ];
      } else if (ev.type === "trace" && msg.turnId) {
        traces = traces.map((t) => (t.turnId === msg.turnId ? { ...t, spans: upsert(t.spans, ev.span) } : t));
      } else if (ev.type === "escalation") {
        tickets = upsert(tickets, ev.ticket);
      } else if (ev.type === "done") {
        session = ev.state;
        traces = traces.map((t) => (t.turnId === ev.turnId ? { ...t, summary: ev.summary, live: false } : t));
      }
      return { ...state, messages, traces, tickets, session, sessionId };
    }
  }
}

export interface SendOptions {
  chaos?: Partial<Chaos>;
}

export function useAgent() {
  const [state, dispatch] = useReducer(reducer, INITIAL);
  const sessionIdRef = useRef<string | null>(null);
  const current = useRef<{ ctrl: AbortController; msgId: string } | null>(null);

  sessionIdRef.current = state.sessionId;

  // Persist the session id so a refresh (or switching chat <-> voice) keeps the same memory.
  useEffect(() => {
    try {
      if (state.sessionId) localStorage.setItem(SESSION_KEY, state.sessionId);
    } catch {
      // storage unavailable (private mode): the session just won't survive a refresh
    }
  }, [state.sessionId]);

  // Restore the previous session's transcript and traces from the backend.
  useEffect(() => {
    let id: string | null = null;
    try {
      id = localStorage.getItem(SESSION_KEY);
    } catch {
      id = null;
    }
    if (!id) {
      dispatch({ type: "restore", state: {} });
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const [snap, stored] = await Promise.all([api.session(id), api.traces(id)]);
        if (cancelled) return;
        const messages: ChatMsg[] = snap.messages.map((m) =>
          m.role === "user"
            ? { id: uid(), role: "user", text: m.content, modality: m.modality, turnId: m.turnId }
            : {
                id: uid(),
                role: "assistant",
                text: m.content,
                modality: m.modality,
                turnId: m.turnId,
                status: m.interrupted ? "interrupted" : "done",
                steps: [],
                retrievals: [],
                tickets: [],
                notices: [],
                citations: m.citations ?? [],
                escalated: !!m.escalated,
                restored: true,
              },
        );
        const userText = new Map(snap.messages.filter((m) => m.role === "user").map((m) => [m.turnId, m] as const));
        const traces: TurnTrace[] = stored.map((t) => ({
          turnId: t.turnId,
          userText: userText.get(t.turnId)?.content ?? "",
          modality: userText.get(t.turnId)?.modality ?? "text",
          startedAt: t.startedAt,
          spans: t.spans,
          summary: t.summary,
          live: false,
        }));
        dispatch({ type: "restore", state: { sessionId: snap.sessionId, messages, traces, tickets: snap.tickets, session: snap.state } });
      } catch (err) {
        if (cancelled) return;
        if (err instanceof HttpError && err.status === 404) {
          try {
            localStorage.removeItem(SESSION_KEY);
          } catch {
            // ignore
          }
        }
        dispatch({ type: "restore", state: {} });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /** Stops the in-flight turn (barge-in / stop button). The server keeps the partial reply, marked interrupted. */
  const interrupt = useCallback((reason = "Interrupted by you.") => {
    const cur = current.current;
    if (!cur) return false;
    current.current = null;
    cur.ctrl.abort();
    if (sessionIdRef.current) void api.cancel(sessionIdRef.current);
    dispatch({ type: "end", msgId: cur.msgId, status: "interrupted", notice: { level: "info", text: reason } });
    return true;
  }, []);

  /** Sends a message and streams the reply. Resolves with the final `done` event, or null if interrupted/failed. */
  const send = useCallback(
    async (text: string, modality: Modality, opts: SendOptions = {}): Promise<DoneEvent | null> => {
      const message = text.trim();
      if (!message) return null;
      interrupt("Interrupted by a new message.");

      const ctrl = new AbortController();
      const user: UserMsg = { id: uid(), role: "user", text: message, modality };
      const assistant: AssistantMsg = {
        id: uid(),
        role: "assistant",
        text: "",
        modality,
        status: "streaming",
        steps: [],
        retrievals: [],
        tickets: [],
        notices: [],
        citations: [],
        escalated: false,
      };
      current.current = { ctrl, msgId: assistant.id };
      dispatch({ type: "send", user, assistant });

      let done: DoneEvent | null = null;
      try {
        for await (const ev of streamChat({ sessionId: sessionIdRef.current, message, modality, chaos: opts.chaos }, ctrl.signal)) {
          if (ev.type === "session") sessionIdRef.current = ev.sessionId;
          if (ev.type === "done") done = ev;
          dispatch({ type: "event", msgId: assistant.id, ev });
        }
        if (!done && !ctrl.signal.aborted) {
          dispatch({ type: "end", msgId: assistant.id, status: "error", notice: { level: "error", text: "The connection closed before the reply finished." } });
        }
      } catch (err) {
        if (!ctrl.signal.aborted) {
          const text =
            err instanceof HttpError
              ? err.status === 429
                ? `Rate limited: ${err.message}`
                : `Server error (${err.status}): ${err.message}`
              : "Could not reach the support server. It may be waking up (free hosting sleeps when idle); try again in a few seconds.";
          dispatch({ type: "end", msgId: assistant.id, status: "error", notice: { level: "error", text } });
        }
      } finally {
        if (current.current?.ctrl === ctrl) current.current = null;
      }
      return done;
    },
    [interrupt],
  );

  const newSession = useCallback(() => {
    interrupt();
    try {
      localStorage.removeItem(SESSION_KEY);
    } catch {
      // ignore
    }
    sessionIdRef.current = null;
    dispatch({ type: "reset" });
  }, [interrupt]);

  const busy = state.messages.some((m) => m.role === "assistant" && m.status === "streaming");

  return { ...state, busy, send, interrupt, newSession };
}
