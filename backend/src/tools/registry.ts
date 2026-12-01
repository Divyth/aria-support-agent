import { randomInt } from "node:crypto";
import type { FunctionDeclaration } from "@google/genai";
import { z } from "zod";
import type { Settings } from "../config.js";
import type { Chaos } from "../infra/chaos.js";
import type { Session, Ticket } from "../infra/sessionStore.js";
import { UserAbortError, abortableSleep, throwIfAborted } from "../llm/resilience.js";
import type { RetrievalResult, Retriever } from "../rag/retriever.js";
import { applyPatch, findByEmail, getCustomer } from "./mockDb.js";
import { evaluate, isoDateIn } from "./policyEngine.js";

export type ToolName =
  | "verify_identity"
  | "get_subscription_tier"
  | "get_contract_status"
  | "search_support_docs"
  | "execute_action"
  | "escalate_to_human";

export interface ToolOutcome {
  name: string;
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
  attempts: number;
  escalate?: { team: string; reason: string };
  retrieval?: RetrievalResult;
  ticket?: Ticket;
  /** Facts the grounding verifier may treat as evidence. */
  evidence: string[];
}

export type ToolProgress = { type: "retry"; attempt: number; maxAttempts: number; error: string; backoffMs: number };

export interface ToolContext {
  session: Session;
  chaos: Chaos;
  signal?: AbortSignal;
  today?: Date;
}

const MAX_FAILED_VERIFICATIONS = 3;
const READ_TOOLS = new Set<ToolName>(["verify_identity", "get_subscription_tier", "get_contract_status", "search_support_docs"]);
const ACCOUNT_TOOLS = new Set<ToolName>(["get_subscription_tier", "get_contract_status", "execute_action"]);
const ACTION_PREREQUISITES: ToolName[] = ["get_subscription_tier", "get_contract_status"];

const boolish = z.union([z.boolean(), z.enum(["true", "false"]).transform((v) => v === "true")]);

const ARG_SCHEMAS = {
  verify_identity: z.object({ email: z.string().min(3), pin: z.coerce.string().min(1) }),
  get_subscription_tier: z.object({}).passthrough(),
  get_contract_status: z.object({}).passthrough(),
  search_support_docs: z.object({ query: z.string().min(2) }),
  execute_action: z.object({
    action: z.enum(["issue_refund", "cancel_subscription", "change_plan"]),
    new_tier: z.enum(["free", "pro", "enterprise"]).optional(),
    reason: z.string().optional(),
    user_confirmed: boolish.default(false),
  }),
  escalate_to_human: z.object({
    reason: z.string().min(1),
    summary: z.string().min(1),
    priority: z.enum(["low", "normal", "high"]).default("normal"),
  }),
} satisfies Record<ToolName, z.ZodType>;

export const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: "verify_identity",
    description:
      "Verify the customer's identity with their account email and 4-digit support PIN. Required before any account-specific tool. Never guess credentials.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        email: { type: "string", description: "Account email address" },
        pin: { type: "string", description: "4-digit support PIN" },
      },
      required: ["email", "pin"],
    },
  },
  {
    name: "get_subscription_tier",
    description: "Get the verified customer's plan tier, billing cycle, seats, last charge and payment method status.",
  },
  {
    name: "get_contract_status",
    description: "Get the verified customer's contract status (active, expiring_soon, in_dispute, past_due...), renewal date and account manager.",
  },
  {
    name: "search_support_docs",
    description:
      "Search Acme Cloud support policies and plan guides. Results are filtered to the customer's tier once known. Use for every policy, pricing or how-to question.",
    parametersJsonSchema: {
      type: "object",
      properties: { query: { type: "string", description: "A focused search query, e.g. 'Pro monthly refund window'" } },
      required: ["query"],
    },
  },
  {
    name: "execute_action",
    description:
      "Perform an account action for the verified customer. Requires get_subscription_tier and get_contract_status first, and user_confirmed=true only after the customer explicitly confirmed.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["issue_refund", "cancel_subscription", "change_plan"] },
        new_tier: { type: "string", enum: ["free", "pro", "enterprise"], description: "Only for change_plan" },
        reason: { type: "string", description: "Customer's stated reason" },
        user_confirmed: { type: "boolean", description: "True only if the customer explicitly confirmed this exact action" },
      },
      required: ["action", "user_confirmed"],
    },
  },
  {
    name: "escalate_to_human",
    description:
      "Create a ticket for a human support agent. Use when policy requires a specialist team, the answer is not in the docs, the customer asks for a human, or tools keep failing.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        reason: { type: "string" },
        summary: { type: "string", description: "Concise handoff summary for the human agent" },
        priority: { type: "string", enum: ["low", "normal", "high"] },
      },
      required: ["reason", "summary"],
    },
  },
];

class TransientToolError extends Error {}

const evidenceOf = (name: string, data: unknown) => `TOOL ${name} -> ${JSON.stringify(data)}`;

export function redactArgs(args: Record<string, unknown>): Record<string, unknown> {
  return "pin" in args ? { ...args, pin: "••••" } : args;
}

/** Drops the verified customer and everything read for them. Returns true if someone was signed in. */
function clearIdentity(session: Session): boolean {
  const had = session.customerId !== null;
  session.customerId = null;
  session.customerName = null;
  session.tier = null;
  session.contractStatus = null;
  session.fetched = [];
  return had;
}

export class ToolExecutor {
  readonly declarations = TOOL_DECLARATIONS;

  constructor(
    private readonly s: Settings,
    private readonly retriever: Retriever,
  ) {}

  label(name: string, args: Record<string, unknown>, session: Session): string {
    switch (name) {
      case "verify_identity":
        return "Verifying identity";
      case "get_subscription_tier":
        return "Checking subscription tier";
      case "get_contract_status":
        return "Checking contract status";
      case "search_support_docs":
        return session.tier ? `Searching ${session.tier}-tier support docs` : "Searching support docs";
      case "execute_action":
        return `Executing: ${String(args.action ?? "action").replace(/_/g, " ")}`;
      case "escalate_to_human":
        return "Escalating to a human agent";
      default:
        return name;
    }
  }

  createTicket(session: Session, reason: string, summary: string, priority: Ticket["priority"] = "normal"): Ticket {
    const ticket: Ticket = { id: `TCK-${randomInt(10000, 99999)}`, reason, summary, priority, createdAt: Date.now() };
    session.tickets.push(ticket);
    return ticket;
  }

  async *execute(name: string, rawArgs: Record<string, unknown>, ctx: ToolContext): AsyncGenerator<ToolProgress, ToolOutcome> {
    const fail = (code: string, message: string, extra: Partial<ToolOutcome> = {}): ToolOutcome => ({
      name,
      ok: false,
      error: { code, message },
      attempts: 1,
      evidence: [evidenceOf(name, { ok: false, code, message })],
      ...extra,
    });

    if (!(name in ARG_SCHEMAS)) return fail("unknown_tool", `No tool named ${name}`);
    const tool = name as ToolName;
    const parsed = ARG_SCHEMAS[tool].safeParse(rawArgs);
    if (!parsed.success) return fail("invalid_arguments", z.prettifyError(parsed.error));
    const args = parsed.data as Record<string, unknown>;
    const { session } = ctx;

    if (ACCOUNT_TOOLS.has(tool) && !session.customerId) {
      return fail("identity_not_verified", "Ask the customer for their account email and support PIN, then call verify_identity.");
    }
    if (tool === "verify_identity" && session.locked) {
      return fail("verification_locked", "Too many failed verification attempts. Do not retry; escalate to a human agent.", {
        escalate: { team: "account_security", reason: "Identity verification locked after repeated failures" },
      });
    }
    if (tool === "execute_action") {
      const missing = ACTION_PREREQUISITES.filter((t) => !session.fetched.includes(t));
      if (missing.length) return fail("prerequisites_missing", `Call ${missing.join(" and ")} before executing an action.`);
      if (!args.user_confirmed) {
        return fail(
          "confirmation_required",
          "Explain exactly what will happen (amounts, effective dates) and ask the customer to confirm explicitly before retrying with user_confirmed=true.",
        );
      }
    }

    const maxAttempts = READ_TOOLS.has(tool) ? 1 + this.s.toolMaxRetries : 1;
    let lastError = "";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      throwIfAborted(ctx.signal);
      try {
        if (tool !== "search_support_docs") {
          await abortableSleep(randomInt(this.s.toolMinLatencyMs, this.s.toolMaxLatencyMs + 1), ctx.signal);
        }
        if (tool !== "escalate_to_human" && Math.random() < ctx.chaos.toolFailureRate) {
          throw new TransientToolError(`${tool} upstream timed out (simulated by chaos mode)`);
        }
        const outcome = await this.run(tool, args, ctx);
        return { ...outcome, attempts: attempt };
      } catch (err) {
        if (err instanceof UserAbortError) throw err;
        lastError = err instanceof Error ? err.message : String(err);
        if (attempt < maxAttempts) {
          const backoffMs = 300 * 2 ** (attempt - 1);
          yield { type: "retry", attempt, maxAttempts, error: lastError, backoffMs };
          await abortableSleep(backoffMs, ctx.signal);
        }
      }
    }
    const message =
      tool === "execute_action"
        ? `The action service failed (${lastError}). NO changes were made to the account.`
        : `${tool} is temporarily unavailable after ${maxAttempts} attempts (${lastError}).`;
    return { ...fail("upstream_unavailable", message), attempts: maxAttempts };
  }

  private async run(tool: ToolName, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
    const { session } = ctx;
    const today = ctx.today ?? new Date();
    const ok = (data: Record<string, unknown>, extra: Partial<ToolOutcome> = {}): ToolOutcome => ({
      name: tool,
      ok: true,
      data,
      attempts: 1,
      evidence: [evidenceOf(tool, data)],
      ...extra,
    });
    const denied = (code: string, message: string, extra: Partial<ToolOutcome> = {}): ToolOutcome => ({
      name: tool,
      ok: false,
      error: { code, message },
      attempts: 1,
      evidence: [evidenceOf(tool, { ok: false, code, message })],
      ...extra,
    });

    switch (tool) {
      case "verify_identity": {
        const customer = findByEmail(String(args.email));
        if (!customer || customer.pin !== String(args.pin).trim()) {
          session.failedVerifications += 1;
          // A failed attempt means an unverified party is driving the session, so drop any identity it
          // already held rather than letting them keep acting as the previous customer.
          const signedOut = clearIdentity(session);
          if (session.failedVerifications >= MAX_FAILED_VERIFICATIONS) {
            session.locked = true;
            return denied("verification_locked", "Verification failed too many times; verification is now locked. Escalate to a human agent.", {
              escalate: { team: "account_security", reason: "Identity verification locked after repeated failures" },
            });
          }
          const left = MAX_FAILED_VERIFICATIONS - session.failedVerifications;
          // Same message whether the email or the PIN was wrong, so accounts can't be enumerated.
          return denied(
            "verification_failed",
            `The email and PIN do not match our records. ${left} attempt(s) remaining.${
              signedOut ? " The previously verified account has been signed out of this session." : ""
            }`,
          );
        }
        // Switching accounts mid-session: drop everything fetched for the previous customer.
        if (session.customerId !== customer.customerId) clearIdentity(session);
        session.customerId = customer.customerId;
        session.customerName = customer.name;
        session.failedVerifications = 0;
        return ok({ verified: true, customer_id: customer.customerId, name: customer.name });
      }

      case "get_subscription_tier": {
        const c = getCustomer(session.customerId!, session.dbPatch);
        session.tier = c.tier;
        if (!session.fetched.includes(tool)) session.fetched.push(tool);
        return ok({
          tier: c.tier,
          billing_cycle: c.billingCycle,
          seats: c.seats,
          last_charge: c.lastCharge
            ? { invoice_id: c.lastCharge.invoiceId, amount_usd: c.lastCharge.amount, date: isoDateIn(-c.lastCharge.daysAgo, today), days_ago: c.lastCharge.daysAgo }
            : null,
          payment_method_on_file: c.hasPaymentMethod,
          storage_used_gb: c.storageUsedGb,
          refunds_last_12_months: c.refundsLast12Months,
          pending_plan_change: c.pendingPlanChange
            ? { to: c.pendingPlanChange.to, effective_date: isoDateIn(c.pendingPlanChange.effectiveInDays, today) }
            : null,
        });
      }

      case "get_contract_status": {
        const c = getCustomer(session.customerId!, session.dbPatch);
        session.contractStatus = c.contract.status;
        if (!session.fetched.includes(tool)) session.fetched.push(tool);
        return ok({
          status: c.contract.status,
          start_date: isoDateIn(-c.contract.startDaysAgo, today),
          renewal_date: c.contract.renewsInDays === null ? null : isoDateIn(c.contract.renewsInDays, today),
          account_manager: c.contract.accountManager,
          open_billing_dispute: c.contract.status === "in_dispute",
          balance_past_due: c.contract.status === "past_due",
        });
      }

      case "search_support_docs": {
        let retrieval: RetrievalResult;
        try {
          retrieval = await this.retriever.search(String(args.query), session.tier);
        } catch (err) {
          throw new TransientToolError(`search backend error: ${err instanceof Error ? err.message : String(err)}`);
        }
        const relevant = retrieval.chunks.filter((c) => c.score >= retrieval.threshold);
        if (!retrieval.confident) {
          // Confidence threshold breached: the question is out of the knowledge base's scope. Escalate here
          // rather than leaving it to the model to decide, so a low-confidence answer can never be invented.
          const ticket = this.createTicket(
            session,
            "low_confidence_retrieval",
            `No confident policy match for: "${String(args.query).slice(0, 200)}" (top score ${retrieval.topScore} < ${retrieval.threshold}).`,
          );
          return {
            name: tool,
            ok: true,
            data: {
              confident: false,
              top_score: retrieval.topScore,
              threshold: retrieval.threshold,
              results: [],
              escalated: true,
              ticket_id: ticket.id,
              note: `No sufficiently relevant policy was found, so this has been escalated to a human agent as ticket ${ticket.id}. Do NOT answer from general knowledge or from these weak results. Tell the customer you could not confirm it, give them the ticket id, and say a human will follow up.`,
            },
            attempts: 1,
            retrieval,
            ticket,
            // Deliberately no policy evidence: weak matches must not be usable as grounding.
            evidence: [evidenceOf(tool, { confident: false, escalated: true, ticket_id: ticket.id })],
          };
        }
        return {
          name: tool,
          ok: true,
          data: {
            confident: true,
            top_score: retrieval.topScore,
            results: relevant.map((c) => ({ source: c.source, score: c.score, text: c.text })),
          },
          attempts: 1,
          retrieval,
          evidence: relevant.map((c) => `POLICY [${c.source}] ${c.text}`),
        };
      }

      case "execute_action": {
        const c = getCustomer(session.customerId!, session.dbPatch);
        const action = args.action as "issue_refund" | "cancel_subscription" | "change_plan";
        const decision = evaluate(action, c, { newTier: args.new_tier as never, reason: args.reason as string | undefined }, today);
        if (!decision.allowed) {
          return denied(decision.code, decision.reason, {
            data: { policy: decision.policyRef },
            evidence: [evidenceOf(tool, { action, allowed: false, code: decision.code, reason: decision.reason, policy: decision.policyRef })],
            ...(decision.escalate ? { escalate: { team: decision.escalate.team, reason: decision.reason } } : {}),
          });
        }
        if (decision.effects) applyPatch(session.dbPatch, c.customerId, decision.effects);
        const updated = getCustomer(c.customerId, session.dbPatch);
        session.tier = updated.tier;
        session.contractStatus = updated.contract.status;
        return ok({
          action,
          status: "success",
          confirmation_id: `ACT-${randomInt(100000, 999999)}`,
          result: decision.code,
          explanation: decision.reason,
          policy: decision.policyRef,
          ...decision.details,
        });
      }

      case "escalate_to_human": {
        const ticket = this.createTicket(session, String(args.reason), String(args.summary), args.priority as Ticket["priority"]);
        return ok(
          { ticket_id: ticket.id, priority: ticket.priority, expected_response: ticket.priority === "high" ? "within 4 business hours" : "within 1 business day" },
          { ticket },
        );
      }
    }
  }
}

export function toModelResponse(outcome: ToolOutcome): Record<string, unknown> {
  if (outcome.ok) return { ok: true, ...outcome.data };
  return {
    ok: false,
    error_code: outcome.error?.code,
    error: outcome.error?.message,
    ...(outcome.data ?? {}),
    ...(outcome.escalate ? { escalate: true, escalation_team: outcome.escalate.team } : {}),
  };
}
