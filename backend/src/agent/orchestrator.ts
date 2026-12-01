import { randomUUID } from "node:crypto";
import type { Content, Part } from "@google/genai";
import type { Settings } from "../config.js";
import { type Chaos, NO_CHAOS } from "../infra/chaos.js";
import type { Message, Modality, Session, SessionStore } from "../infra/sessionStore.js";
import { type Span, Trace } from "../infra/tracer.js";
import type { LLMClient, LLMResult, RetryInfo } from "../llm/gemini.js";
import { LLMUnavailable, UserAbortError } from "../llm/resilience.js";
import type { RetrievalResult } from "../rag/retriever.js";
import { GROUNDING_JSON_SCHEMA, GroundingVerdictSchema, buildVerifierPrompt, groundingPassed } from "../rag/verifier.js";
import { type ToolExecutor, redactArgs, toModelResponse } from "../tools/registry.js";
import type { AgentEvent, SessionState } from "./events.js";
import { buildSystemPrompt } from "./prompts.js";

export interface TurnInput {
  sessionId?: string | null;
  message: string;
  modality: Modality;
  chaos?: Chaos;
  signal?: AbortSignal;
  today?: Date;
}

const MAX_EVIDENCE_CHARS = 14_000;
/**
 * Recent turns are handed to the verifier as evidence too. Without them an accurate answer to
 * "what did I just ask you about?" has nothing to be checked against, so it is always withdrawn as
 * unsupported. Bounded so the transcript can never crowd out policy excerpts or tool results.
 */
const TRANSCRIPT_EVIDENCE_MESSAGES = 6;
const TRANSCRIPT_EVIDENCE_CHARS = 300;

const RETRY_KIND_LABEL: Record<string, string> = {
  rate_limit: "Rate limited",
  quota_exhausted: "Daily quota used up",
  timeout: "Timed out",
  server_error: "Server error",
  network: "Network error",
  model_not_found: "Model unavailable",
  client_error: "Request rejected",
  unknown: "Unexpected error",
};

function retryLabel(info: RetryInfo): string {
  if (info.kind === "config_rejected") return `${info.failedModel} rejected the thinking setting: retrying without it`;
  if (info.kind === "circuit_open") return `${info.failedModel} is unavailable (circuit open): using ${info.nextModel}`;
  const what = RETRY_KIND_LABEL[info.kind] ?? "LLM error";
  const next = info.nextModel === info.failedModel ? "retrying" : `falling back to ${info.nextModel}`;
  return `${what} on ${info.failedModel}: ${next}${info.backoffMs > 0 ? ` in ${(info.backoffMs / 1000).toFixed(1)}s` : ""}`;
}

function renderPrompt(system: string, contents: Content[]): string {
  const lines = contents.map((c) => {
    const body = (c.parts ?? [])
      .map((p) => {
        if (p.text) return p.text;
        if (p.functionCall) return `CALL ${p.functionCall.name}(${JSON.stringify(redactArgs(p.functionCall.args ?? {}))})`;
        if (p.functionResponse) return `RESULT ${p.functionResponse.name} -> ${JSON.stringify(p.functionResponse.response)}`;
        return "";
      })
      .filter(Boolean)
      .join("\n");
    return `[${c.role}] ${body}`;
  });
  return `[system]\n${system}\n\n${lines.join("\n\n")}`;
}

function describeOutput(r: LLMResult): string {
  const calls = r.functionCalls.map((c) => `CALL ${c.name}(${JSON.stringify(redactArgs(c.args ?? {}))})`);
  return [r.text, ...calls].filter(Boolean).join("\n");
}

function capEvidence(items: string[]): string[] {
  const out: string[] = [];
  let used = 0;
  for (const item of items) {
    if (used + item.length > MAX_EVIDENCE_CHARS) break;
    out.push(item);
    used += item.length;
  }
  return out;
}

export function sessionState(s: Session): SessionState {
  return { verified: !!s.customerId, customerName: s.customerName, tier: s.tier, contractStatus: s.contractStatus, locked: s.locked };
}

export class Agent {
  constructor(
    private readonly s: Settings,
    private readonly llm: LLMClient,
    private readonly store: SessionStore,
    private readonly tools: ToolExecutor,
  ) {}

  private history(session: Session): Content[] {
    const out: Content[] = [];
    for (const m of session.messages.slice(-this.s.historyWindow)) {
      const text = m.interrupted ? `${m.content} [interrupted by the user]`.trim() : m.content;
      if (!text) continue;
      const role = m.role === "user" ? "user" : "model";
      const prev = out.at(-1);
      if (prev?.role === role) prev.parts!.push({ text });
      else out.push({ role, parts: [{ text }] });
    }
    while (out[0]?.role === "model") out.shift();
    return out;
  }

  async *runTurn(input: TurnInput): AsyncGenerator<AgentEvent> {
    const session = this.store.getOrCreate(input.sessionId);
    const turnId = randomUUID();
    const trace = new Trace(session.id, turnId);
    const chaos = input.chaos ?? NO_CHAOS;
    const today = input.today ?? new Date();
    const { modality, signal } = input;

    yield { type: "session", sessionId: session.id, turnId, modality };
    session.messages.push({ role: "user", content: input.message, modality, turnId, ts: Date.now() });
    this.store.save(session);

    const contents = this.history(session);
    const evidence: string[] = [];
    const retrievals: RetrievalResult[] = [];
    let committed = "";
    let draft = "";
    let finalText = "";
    let citations: string[] = [];
    let interrupted = false;
    let escalated = false;
    let completed = false;
    let pendingLlm: { span: Span; label: string } | null = null;

    try {
      let answered = false;
      for (let step = 0; step < this.s.maxAgentSteps && !answered; step++) {
        const system = buildSystemPrompt(session, modality, today);
        const label = step === 0 ? "Understanding your request" : "Reasoning over results";
        const span = trace.start("llm.generate", "llm", renderPrompt(system, contents), { step });
        pendingLlm = { span, label };
        yield { type: "step", id: span.id, kind: "llm", name: "gemini", label, status: "running" };

        draft = "";
        let result: LLMResult | undefined;
        let retries = 0;
        for await (const ev of this.llm.stream({
          system,
          contents,
          tools: [{ functionDeclarations: this.tools.declarations }],
          chaos,
          signal,
        })) {
          if (ev.type === "text") {
            draft += ev.text;
            yield { type: "token", text: ev.text };
          } else if (ev.type === "reset") {
            draft = "";
            yield { type: "reset", text: committed };
          } else if (ev.type === "retry") {
            retries++;
            yield {
              type: "step",
              id: `${span.id}-retry${retries}`,
              kind: "system",
              name: "resilience",
              label: retryLabel(ev.info),
              status: "warning",
              detail: ev.info.message,
            };
          } else {
            result = ev.result;
          }
        }
        if (!result) throw new LLMUnavailable("unknown", "Model stream ended without a result");

        pendingLlm = null;
        trace.end(span, {
          status: retries ? "warning" : "ok",
          model: result.model,
          tokensIn: result.tokensIn,
          tokensOut: result.tokensOut,
          output: describeOutput(result),
          meta: { attempts: result.attempts, firstTokenMs: result.firstTokenMs },
        });
        yield {
          type: "step",
          id: span.id,
          kind: "llm",
          name: result.model,
          label,
          status: "ok",
          detail: `${result.model} · ${result.tokensIn} in / ${result.tokensOut} out tokens`,
          durationMs: span.durationMs,
        };
        yield { type: "trace", span };
        if (result.parts.length) contents.push({ role: "model", parts: result.parts });

        committed += draft;
        draft = "";
        if (!result.functionCalls.length) {
          answered = true;
          break;
        }

        const responses: Part[] = [];
        for (const call of result.functionCalls) {
          const name = call.name ?? "unknown";
          const args = (call.args ?? {}) as Record<string, unknown>;
          const toolLabel = this.tools.label(name, args, session);
          const tspan = trace.start(`tool.${name}`, "tool", JSON.stringify(redactArgs(args)));
          yield { type: "step", id: tspan.id, kind: "tool", name, label: toolLabel, status: "running", args: redactArgs(args) };

          const exec = this.tools.execute(name, args, { session, chaos, signal, today });
          let next = await exec.next();
          while (!next.done) {
            const p = next.value;
            yield {
              type: "step",
              id: tspan.id,
              kind: "tool",
              name,
              label: `${toolLabel} (retry ${p.attempt}/${p.maxAttempts - 1})`,
              status: "warning",
              detail: p.error,
            };
            next = await exec.next();
          }
          const outcome = next.value;
          const response = toModelResponse(outcome);
          evidence.push(...outcome.evidence);
          trace.end(tspan, {
            status: outcome.ok ? (outcome.attempts > 1 ? "warning" : "ok") : "error",
            output: JSON.stringify(response),
            error: outcome.error?.message,
            meta: { attempts: outcome.attempts },
          });
          yield {
            type: "step",
            id: tspan.id,
            kind: "tool",
            name,
            label: toolLabel,
            status: outcome.ok ? "ok" : "error",
            result: response,
            error: outcome.error?.message,
            durationMs: tspan.durationMs,
            attempts: outcome.attempts,
          };
          yield { type: "trace", span: tspan };
          if (outcome.retrieval) {
            const r = outcome.retrieval;
            retrievals.push(r);
            yield {
              type: "retrieval",
              stepId: tspan.id,
              query: r.query,
              tiers: r.tiers,
              topScore: r.topScore,
              threshold: r.threshold,
              confident: r.confident,
              chunks: r.chunks.map((c) => ({ source: c.source, score: c.score, tier: c.tier, preview: c.text.slice(0, 280) })),
            };
          }
          if (outcome.ticket) {
            escalated = true;
            yield { type: "escalation", ticket: outcome.ticket };
          }
          responses.push({ functionResponse: { id: call.id, name, response: response } });
        }
        contents.push({ role: "user", parts: responses });
        this.store.save(session);
      }

      if (!answered) {
        const ticket = this.tools.createTicket(session, "agent_step_limit", `Agent could not complete: "${input.message.slice(0, 200)}"`);
        escalated = true;
        finalText = `I wasn't able to finish this automatically, so I've escalated it to our support team (ticket ${ticket.id}). A human agent will follow up.`;
        yield { type: "escalation", ticket };
        yield { type: "replace", text: finalText, reason: "step_limit" };
      } else if (!committed.trim()) {
        finalText = "Sorry, I couldn't put together a response. Could you rephrase that?";
        yield { type: "replace", text: finalText, reason: "empty_response" };
      } else {
        const outcome = yield* this.verifyGrounding(input.message, committed.trim(), evidence, retrievals, session, trace, signal);
        finalText = outcome.text;
        citations = outcome.citations;
        escalated ||= outcome.escalated;
      }
      completed = true;
    } catch (err) {
      if (err instanceof UserAbortError) {
        interrupted = true;
      } else {
        const kind = err instanceof LLMUnavailable ? err.kind : "internal";
        const message = err instanceof Error ? err.message : String(err);
        if (!(err instanceof LLMUnavailable)) console.error("Agent turn failed", err);
        if (pendingLlm) {
          const { span, label } = pendingLlm;
          trace.end(span, { status: "error", error: message });
          yield { type: "step", id: span.id, kind: "llm", name: "gemini", label, status: "error", error: message, durationMs: span.durationMs };
          yield { type: "trace", span };
        }
        const ticket = this.tools.createTicket(session, "service_degraded", `Assistant unavailable (${kind}) for: "${input.message.slice(0, 200)}"`);
        escalated = true;
        finalText =
          modality === "voice"
            ? `Sorry, I'm having trouble on my end right now. I've opened ticket ${ticket.id} so a person can follow up, or you can try again in a minute.`
            : `I'm having trouble reaching my reasoning service right now, so I can't answer reliably. I've logged ticket **${ticket.id}** so a human agent can follow up, or you can try again in a minute.`;
        yield { type: "error", kind, message, recoverable: true };
        yield { type: "escalation", ticket };
        yield { type: "replace", text: finalText, reason: "llm_unavailable" };
        completed = true;
      }
    } finally {
      if (!completed) {
        interrupted = true;
        finalText = (committed + draft).trim();
      }
      const reply: Message = { role: "assistant", content: finalText, modality, turnId, ts: Date.now(), interrupted, escalated, citations };
      session.messages.push(reply);
      if (evidence.length) session.lastEvidence = capEvidence(evidence.toReversed()).toReversed();
      this.store.save(session);
      this.store.saveTrace(session.id, turnId, trace.toJSON());
    }

    yield {
      type: "done",
      turnId,
      text: finalText,
      citations,
      interrupted,
      escalated,
      summary: trace.summary(),
      state: sessionState(session),
    };
  }

  private async *verifyGrounding(
    question: string,
    answer: string,
    turnEvidence: string[],
    retrievals: RetrievalResult[],
    session: Session,
    trace: Trace,
    signal?: AbortSignal,
  ): AsyncGenerator<AgentEvent, { text: string; citations: string[]; escalated: boolean }> {
    const facts = session.customerId
      ? [`SESSION verified customer ${session.customerName} (${session.customerId}); tier=${session.tier ?? "unknown"}; contract=${session.contractStatus ?? "unknown"}`]
      : ["SESSION customer identity not verified"];
    // What was said earlier is evidence as much as a policy excerpt is: it is the only thing a claim
    // about the conversation itself can be checked against. Placed after this turn's tool results so
    // those always survive the cap, and before evidence carried over from previous turns.
    const transcript = session.messages
      .slice(-TRANSCRIPT_EVIDENCE_MESSAGES)
      .filter((m) => m.content.trim())
      .map((m) => `TRANSCRIPT ${m.role === "user" ? "customer" : "assistant"}: ${m.content.slice(0, TRANSCRIPT_EVIDENCE_CHARS)}`);
    const evidence = capEvidence([...facts, ...turnEvidence, ...transcript, ...session.lastEvidence]);
    const prompt = buildVerifierPrompt(question, answer, evidence);
    const span = trace.start("guardrail.verify_grounding", "verify", prompt);
    yield { type: "step", id: span.id, kind: "verify", name: "grounding", label: "Verifying answer against policies", status: "running" };

    let passed: boolean;
    let action: "pass" | "retracted" | "unverified";
    let verdict;
    try {
      const res = await this.llm.generateJson({
        model: this.s.verifierModel,
        prompt,
        jsonSchema: GROUNDING_JSON_SCHEMA,
        parse: (v) => GroundingVerdictSchema.parse(v),
        signal,
      });
      verdict = res.value;
      passed = groundingPassed(verdict, this.s.groundingMinConfidence);
      action = passed ? "pass" : "retracted";
      trace.end(span, {
        status: passed ? "ok" : "warning",
        model: res.model,
        tokensIn: res.tokensIn,
        tokensOut: res.tokensOut,
        output: JSON.stringify(verdict),
      });
    } catch (err) {
      if (err instanceof UserAbortError) throw err;
      // Verifier down: fail open (flagged "unverified"), unless retrieval itself was weak, then fail closed.
      const weakRetrieval = retrievals.length > 0 && !retrievals.some((r) => r.confident);
      passed = !weakRetrieval;
      action = passed ? "unverified" : "retracted";
      verdict = { verdict: "unknown", confidence: 0, unsupported_claims: [], reasoning: `Verifier unavailable: ${err instanceof Error ? err.message : String(err)}` };
      trace.end(span, { status: "error", error: verdict.reasoning });
    }

    yield {
      type: "step",
      id: span.id,
      kind: "verify",
      name: "grounding",
      label: action === "pass" ? "Answer verified against sources" : action === "unverified" ? "Verification unavailable (answer unverified)" : "Answer failed verification",
      status: action === "pass" ? "ok" : action === "unverified" ? "warning" : "error",
      detail: `${verdict.verdict} (confidence ${verdict.confidence})`,
      durationMs: span.durationMs,
    };
    yield { type: "trace", span };
    yield {
      type: "grounding",
      verdict: verdict.verdict,
      confidence: verdict.confidence,
      unsupportedClaims: verdict.unsupported_claims,
      reasoning: verdict.reasoning,
      action,
    };

    if (passed) {
      const sources = [
        ...new Set(retrievals.flatMap((r) => r.chunks.filter((c) => c.score >= r.threshold).map((c) => c.source))),
      ];
      const cited = sources.filter((s) => answer.includes(s));
      return { text: answer, citations: cited.length ? cited : sources.slice(0, 3), escalated: false };
    }

    // The answer is retracted either way. It is only worth a human's time when the turn actually tried to
    // answer from policy: a conversational reply that failed the check just needs retrying, not a ticket.
    const answeredFromPolicy = retrievals.some((r) => r.confident);
    if (!answeredFromPolicy) {
      const text =
        "Sorry, I can't stand that answer up against our support documents, so I'd rather not give it to you. Could you rephrase the question, or tell me if you'd like a human agent?";
      yield { type: "replace", text, reason: "grounding_failed_no_evidence" };
      return { text, citations: [], escalated: false };
    }

    const ticket = this.tools.createTicket(
      session,
      "unverified_answer",
      `Could not ground an answer to: "${question.slice(0, 200)}". Unsupported: ${verdict.unsupported_claims.join("; ") || "n/a"}`,
    );
    const text = `I couldn't verify that answer against our official policies, so I don't want to give you incorrect information. I've escalated this to a human agent (ticket ${ticket.id}), and they'll follow up with a confirmed answer.`;
    yield { type: "escalation", ticket };
    yield { type: "replace", text, reason: "grounding_failed" };
    return { text, citations: [], escalated: true };
  }
}
