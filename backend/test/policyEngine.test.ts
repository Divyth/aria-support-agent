import { describe, expect, it } from "vitest";
import { CUSTOMERS, type Customer } from "../src/tools/mockDb.js";
import { evaluate } from "../src/tools/policyEngine.js";

const today = new Date("2026-11-25T12:00:00Z");
const customer = (email: string, patch: Partial<Customer> = {}): Customer => ({
  ...structuredClone(CUSTOMERS.find((c) => c.email === email)!),
  ...patch,
});

describe("refunds", () => {
  it("gives a full refund for a recent Pro monthly charge", () => {
    const d = evaluate("issue_refund", customer("alice@example.com"), {}, today);
    expect(d.allowed).toBe(true);
    expect(d.details).toMatchObject({ amount: 40, invoiceId: "INV-88121" });
    expect(d.effects).toEqual({ refundsLast12Months: 1 });
  });

  it("prorates annual refunds inside the 30-day window", () => {
    const d = evaluate("issue_refund", customer("bob@example.com", { lastCharge: { invoiceId: "X", amount: 192, daysAgo: 10 } }), {}, today);
    expect(d.allowed).toBe(true);
    expect(d.details?.amount).toBe(186.74);
  });

  it("rejects refunds outside the window", () => {
    expect(evaluate("issue_refund", customer("bob@example.com"), {}, today).code).toBe("outside_window");
  });

  it("enforces one refund per 12 months and past-due exclusion", () => {
    expect(evaluate("issue_refund", customer("alice@example.com", { refundsLast12Months: 1 }), {}, today).code).toBe("refund_limit");
    expect(evaluate("issue_refund", customer("frank@example.com"), {}, today).code).toBe("past_due");
  });

  it("has nothing to refund on Free", () => {
    expect(evaluate("issue_refund", customer("erin@example.com"), {}, today).code).toBe("no_charges");
  });
});

describe("escalation-only paths", () => {
  it.each(["issue_refund", "cancel_subscription", "change_plan"] as const)("routes Enterprise %s to account management", (action) => {
    const d = evaluate(action, customer("carol@example.com"), { newTier: "pro" }, today);
    expect(d).toMatchObject({ allowed: false, code: "enterprise_managed", escalate: { team: "account_management" } });
  });

  it("blocks every change while a billing dispute is open", () => {
    const d = evaluate("cancel_subscription", customer("dev@example.com"), {}, today);
    expect(d).toMatchObject({ allowed: false, code: "billing_dispute_open", escalate: { team: "billing" } });
  });

  it("sends new Enterprise deals to sales", () => {
    expect(evaluate("change_plan", customer("alice@example.com"), { newTier: "enterprise" }, today).escalate?.team).toBe("sales");
  });
});

describe("cancellations and plan changes", () => {
  it("schedules Pro cancellation for the end of the billing period", () => {
    const d = evaluate("cancel_subscription", customer("alice@example.com"), {}, today);
    expect(d.allowed).toBe(true);
    expect(d.details).toMatchObject({ effectiveDate: "2026-12-20", refundIncluded: false });
  });

  it("lets past-due accounts cancel but keeps the balance due", () => {
    const d = evaluate("cancel_subscription", customer("frank@example.com"), {}, today);
    expect(d.allowed).toBe(true);
    expect(d.details?.outstandingBalanceDue).toBe(true);
  });

  it("requires a payment method to upgrade", () => {
    expect(evaluate("change_plan", customer("erin@example.com"), { newTier: "pro" }, today).code).toBe("payment_method_required");
    expect(evaluate("change_plan", customer("erin@example.com", { hasPaymentMethod: true }), { newTier: "pro" }, today).allowed).toBe(true);
  });

  it("only downgrades accounts within Free limits", () => {
    expect(evaluate("change_plan", customer("alice@example.com"), { newTier: "free" }, today).code).toBe("exceeds_free_limits");
    expect(evaluate("change_plan", customer("bob@example.com"), { newTier: "free" }, today).code).toBe("downgrade_scheduled");
  });
});
