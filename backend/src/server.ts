import { randomUUID } from "node:crypto";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { AgentEvent } from "./agent/events.js";
import { sessionState } from "./agent/orchestrator.js";
import type { Deps } from "./container.js";
import { ChaosSchema, NO_CHAOS } from "./infra/chaos.js";
import { demoDirectory } from "./tools/mockDb.js";

const SessionId = z.string().regex(/^[A-Za-z0-9-]{8,64}$/, "invalid session id");

const ChatBody = z.object({
  sessionId: SessionId.nullish(),
  message: z.string().trim().min(1).max(2000),
  modality: z.enum(["text", "voice"]).default("text"),
  chaos: ChaosSchema.partial().optional(),
});

/** Protects the shared free-tier Gemini quota on the public demo. */
function perIpLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? "unknown";
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= limit) {
      res.status(429).json({ error: "Too many requests. Please wait a minute and try again." });
      return;
    }
    recent.push(now);
    hits.set(key, recent);
    next();
  };
}

export function createApp(deps: Deps) {
  const { settings, store, agent } = deps;
  const activeTurns = new Map<string, AbortController>();
  const app = express();

  app.set("trust proxy", 1);
  app.use(cors({ origin: settings.corsOrigins.includes("*") ? true : settings.corsOrigins }));
  app.use(express.json({ limit: "64kb" }));

  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      llmConfigured: deps.llm.configured,
      vectorStore: deps.vectorStore.kind,
      index: deps.indexStatus,
      models: { primary: settings.primaryModel, fallbacks: settings.fallbackModels, verifier: settings.verifierModel },
      chaosEnabled: settings.allowChaos,
    });
  });

  app.get("/api/demo/customers", (_req, res) => {
    res.json(demoDirectory());
  });

  app.post("/api/sessions", (_req, res) => {
    const session = store.getOrCreate(null);
    res.status(201).json({ sessionId: session.id, state: sessionState(session) });
  });

  app.get("/api/sessions/:id", (req, res) => {
    const id = SessionId.safeParse(req.params.id);
    const session = id.success ? store.get(id.data) : null;
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    res.json({ sessionId: session.id, messages: session.messages, tickets: session.tickets, state: sessionState(session) });
  });

  app.get("/api/sessions/:id/traces", (req, res) => {
    const id = SessionId.safeParse(req.params.id);
    if (!id.success) {
      res.status(400).json({ error: "Invalid session id" });
      return;
    }
    res.json(store.listTraces(id.data));
  });

  app.post("/api/sessions/:id/cancel", (req, res) => {
    const ctrl = activeTurns.get(req.params.id);
    ctrl?.abort();
    res.json({ cancelled: !!ctrl });
  });

  app.post("/api/chat", perIpLimiter(30, 60_000), async (req, res) => {
    const parsed = ChatBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: z.prettifyError(parsed.error) });
      return;
    }
    const body = parsed.data;
    const sessionId = body.sessionId ?? randomUUID();
    const chaos = settings.allowChaos ? ChaosSchema.parse(body.chaos ?? {}) : NO_CHAOS;

    // Barge-in: a new message on the same session interrupts the turn still in flight.
    activeTurns.get(sessionId)?.abort();
    const ctrl = new AbortController();
    activeTurns.set(sessionId, ctrl);

    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    const send = (ev: AgentEvent) => res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
    res.on("close", () => {
      if (!res.writableEnded) ctrl.abort();
    });

    try {
      for await (const ev of agent.runTurn({
        sessionId,
        message: body.message,
        modality: body.modality,
        chaos,
        signal: ctrl.signal,
      })) {
        if (res.destroyed) break;
        send(ev);
      }
    } catch (err) {
      console.error("Unhandled chat error", err);
      if (!res.destroyed) send({ type: "error", kind: "internal", message: "Unexpected server error", recoverable: true });
    } finally {
      clearInterval(ping);
      if (activeTurns.get(sessionId) === ctrl) activeTurns.delete(sessionId);
      res.end();
    }
  });

  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (err.type === "entity.parse.failed") {
      res.status(400).json({ error: "Invalid JSON body" });
      return;
    }
    console.error(err);
    res.status(err.status ?? 500).json({ error: "Internal server error" });
  });

  return app;
}
