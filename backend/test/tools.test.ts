import { beforeAll, describe, expect, it } from "vitest";
import { NO_CHAOS } from "../src/infra/chaos.js";
import { newSession, type Session } from "../src/infra/sessionStore.js";
import { Retriever } from "../src/rag/retriever.js";
import { MemoryVectorStore } from "../src/rag/vectorStore.js";
import { type ToolOutcome, type ToolProgress, ToolExecutor, redactArgs, toModelResponse } from "../src/tools/registry.js";
import { fakeEmbed, testSettings } from "./helpers.js";

let tools: ToolExecutor;

beforeAll(async () => {
  const settings = testSettings();
  const retriever = new Retriever(settings, { embed: fakeEmbed }, new MemoryVectorStore());
  await retriever.ensureIndex();
  tools = new ToolExecutor(settings, retriever);
});

async function run(session: Session, name: string, args: Record<string, unknown> = {}, toolFailureRate = 0) {
  const progress: ToolProgress[] = [];
  const gen = tools.execute(name, args, { session, chaos: { ...NO_CHAOS, toolFailureRate }, today: new Date("2026-11-25T12:00:00Z") });
  let next = await gen.next();
  while (!next.done) {
    progress.push(next.value);
    next = await gen.next();
  }
  return { outcome: next.value as ToolOutcome, progress };
}

async function verified(email = "alice@example.com", pin = "1234") {
  const session = newSession();
  await run(session, "verify_identity", { email, pin });
  return session;
}

describe("identity gating", () => {
  it("blocks account tools until identity is verified", async () => {
    const { outcome } = await run(newSession(), "get_subscription_tier");
    expect(outcome.error?.code).toBe("identity_not_verified");
  });

  it("verifies case-insensitively and records the customer", async () => {
    const session = newSession();
    const { outcome } = await run(session, "verify_identity", { email: " Alice@Example.com ", pin: 1234 });
    expect(outcome.ok).toBe(true);
    expect(session.customerName).toBe("Alice Chen");
  });

  it("uses one message for wrong email or PIN and locks after 3 failures", async () => {
    const session = newSession();
    const a = await run(session, "verify_identity", { email: "nobody@example.com", pin: "0000" });
    const b = await run(session, "verify_identity", { email: "alice@example.com", pin: "0000" });
    expect(a.outcome.error?.message.split(".")[0]).toBe(b.outcome.error?.message.split(".")[0]);
    const c = await run(session, "verify_identity", { email: "alice@example.com", pin: "9999" });
    expect(c.outcome.error?.code).toBe("verification_locked");
    expect(c.outcome.escalate?.team).toBe("account_security");
    const d = await run(session, "verify_identity", { email: "alice@example.com", pin: "1234" });
    expect(d.outcome.error?.code).toBe("verification_locked");
    expect(session.customerId).toBeNull();
  });

  it("switches accounts cleanly when a second customer verifies in the same session", async () => {
    const session = await verified();
    await run(session, "get_subscription_tier");
    await run(session, "get_contract_status");
    expect(session.fetched).toHaveLength(2);

    const { outcome } = await run(session, "verify_identity", { email: "carol@example.com", pin: "3456" });
    expect(outcome.ok).toBe(true);
    expect(session.customerName).toBe("Carol Okafor");
    // Alice's tier/contract must not carry over, or an action could run against the wrong account.
    expect(session).toMatchObject({ tier: null, contractStatus: null, fetched: [] });
    const blocked = await run(session, "execute_action", { action: "issue_refund", user_confirmed: true });
    expect(blocked.outcome.error?.code).toBe("prerequisites_missing");
  });

  it("signs the session out when a verification attempt fails", async () => {
    const session = await verified();
    const { outcome } = await run(session, "verify_identity", { email: "carol@example.com", pin: "0000" });
    expect(outcome.error?.code).toBe("verification_failed");
    expect(session.customerId).toBeNull();
    expect(outcome.error?.message).toContain("signed out");
    const { outcome: after } = await run(session, "get_subscription_tier");
    expect(after.error?.code).toBe("identity_not_verified");
  });

  it("redacts PINs from anything shown in the UI or traces", () => {
    expect(redactArgs({ email: "a@b.c", pin: "1234" })).toEqual({ email: "a@b.c", pin: "••••" });
  });
});

describe("execute_action guardrails", () => {
  it("requires tier and contract lookups first", async () => {
    const session = await verified();
    const { outcome } = await run(session, "execute_action", { action: "issue_refund", user_confirmed: true });
    expect(outcome.error?.code).toBe("prerequisites_missing");
  });

  it("requires explicit confirmation", async () => {
    const session = await verified();
    await run(session, "get_subscription_tier");
    await run(session, "get_contract_status");
    const { outcome } = await run(session, "execute_action", { action: "issue_refund", user_confirmed: false });
    expect(outcome.error?.code).toBe("confirmation_required");
  });

  it("executes, persists the change in the session overlay and enforces the refund limit", async () => {
    const session = await verified();
    await run(session, "get_subscription_tier");
    await run(session, "get_contract_status");
    const first = await run(session, "execute_action", { action: "issue_refund", user_confirmed: "true" });
    expect(first.outcome.ok).toBe(true);
    expect(first.outcome.data).toMatchObject({ status: "success", amount: 40 });
    const second = await run(session, "execute_action", { action: "issue_refund", user_confirmed: true });
    expect(second.outcome.error?.code).toBe("refund_limit");
    // A different session sees the pristine mock DB.
    expect(newSession().dbPatch).toEqual({});
  });

  it("surfaces escalation hints to the model", async () => {
    const session = await verified("dev@example.com", "4567");
    await run(session, "get_subscription_tier");
    await run(session, "get_contract_status");
    const { outcome } = await run(session, "execute_action", { action: "cancel_subscription", user_confirmed: true });
    expect(toModelResponse(outcome)).toMatchObject({ ok: false, escalate: true, escalation_team: "billing" });
  });
});

describe("resilience", () => {
  it("retries read tools on transient failures, then reports them as unavailable", async () => {
    const session = await verified();
    const { outcome, progress } = await run(session, "get_contract_status", {}, 1);
    expect(progress.map((p) => p.attempt)).toEqual([1, 2]);
    expect(outcome).toMatchObject({ ok: false, attempts: 3, error: { code: "upstream_unavailable" } });
  });

  it("never retries actions and states that nothing changed", async () => {
    const session = await verified();
    await run(session, "get_subscription_tier");
    await run(session, "get_contract_status");
    const { outcome, progress } = await run(session, "execute_action", { action: "issue_refund", user_confirmed: true }, 1);
    expect(progress).toHaveLength(0);
    expect(outcome.error?.message).toContain("NO changes were made");
    expect(session.dbPatch).toEqual({});
  });

  it("keeps escalation available even in chaos mode", async () => {
    const session = newSession();
    const { outcome } = await run(session, "escalate_to_human", { reason: "test", summary: "summary" }, 1);
    expect(outcome.ok).toBe(true);
    expect(session.tickets).toHaveLength(1);
  });
});

describe("search_support_docs", () => {
  it("filters to general + tier-specific docs once the tier is known", async () => {
    const session = await verified();
    await run(session, "get_subscription_tier");
    const { outcome } = await run(session, "search_support_docs", { query: "refund window for monthly Pro charges" });
    expect(outcome.retrieval?.tiers).toEqual(["all", "pro"]);
    expect(outcome.retrieval?.chunks.every((c) => ["all", "pro"].includes(c.tier))).toBe(true);
    expect(outcome.retrieval?.chunks[0].docId).toMatch(/refund_policy|guide_pro/);
    expect(outcome.evidence.length).toBeGreaterThan(0);
  });

  it("escalates below the confidence threshold and withholds the weak matches", async () => {
    const session = newSession();
    const { outcome } = await run(session, "search_support_docs", { query: "zzzz qqqq xylophone" });
    expect(outcome.data).toMatchObject({ confident: false, escalated: true, results: [] });
    expect(outcome.data?.note).toMatch(/Do NOT answer from general knowledge/);
    expect(session.tickets).toHaveLength(1);
    expect(outcome.ticket?.reason).toBe("low_confidence_retrieval");
    expect(outcome.data?.ticket_id).toBe(outcome.ticket?.id);
    // No POLICY evidence: weak chunks must not be usable as grounding for an answer.
    expect(outcome.evidence.some((e) => e.startsWith("POLICY ["))).toBe(false);
  });
});
