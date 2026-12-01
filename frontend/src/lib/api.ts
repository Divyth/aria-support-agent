import type { AgentEvent, Chaos, DemoCustomer, Health, Modality, SessionSnapshot, StoredTrace } from "./types";

export const API_URL = ((import.meta.env.VITE_API_URL as string | undefined) || "http://localhost:8787").replace(/\/+$/, "");

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function errorFrom(res: Response): Promise<HttpError> {
  let message = res.statusText || `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { error?: string };
    if (body.error) message = body.error;
  } catch {
    // non-JSON error body
  }
  return new HttpError(res.status, message);
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, { signal });
  if (!res.ok) throw await errorFrom(res);
  return (await res.json()) as T;
}

export const api = {
  health: (signal?: AbortSignal) => getJson<Health>("/health", signal),
  customers: () => getJson<DemoCustomer[]>("/api/demo/customers"),
  session: (id: string) => getJson<SessionSnapshot>(`/api/sessions/${encodeURIComponent(id)}`),
  traces: (id: string) => getJson<StoredTrace[]>(`/api/sessions/${encodeURIComponent(id)}/traces`),
  /** Best effort: tells the server to stop a turn (the dropped connection usually does this already). */
  cancel: (id: string) => fetch(`${API_URL}/api/sessions/${encodeURIComponent(id)}/cancel`, { method: "POST" }).catch(() => undefined),
};

export interface ChatRequest {
  sessionId: string | null;
  message: string;
  modality: Modality;
  chaos?: Partial<Chaos>;
}

/**
 * POSTs a chat message and yields Server-Sent Events as they arrive.
 * (The browser's EventSource only supports GET, so the SSE stream is parsed by hand.)
 */
export async function* streamChat(body: ChatRequest, signal: AbortSignal): AsyncGenerator<AgentEvent> {
  const res = await fetch(`${API_URL}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) throw await errorFrom(res);

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf = (buf + value).replace(/\r\n/g, "\n");
      let idx = buf.indexOf("\n\n");
      while (idx >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = block
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (data) yield JSON.parse(data) as AgentEvent;
        idx = buf.indexOf("\n\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}
