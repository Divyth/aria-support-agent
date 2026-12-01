import type { Customer, CustomerPatch, Tier } from "./mockDb.js";

export type ActionName = "issue_refund" | "cancel_subscription" | "change_plan";

export interface ActionParams {
  newTier?: Tier;
  reason?: string;
}

export interface Decision {
  allowed: boolean;
  code: string;
  reason: string;
  policyRef: string;
  /** When true the agent should hand off to a human team instead of retrying. */
  escalate?: { team: string };
  effects?: CustomerPatch;
  details?: Record<string, unknown>;
}

export const MONTHLY_REFUND_WINDOW_DAYS = 14;
export const ANNUAL_REFUND_WINDOW_DAYS = 30;
export const FREE_STORAGE_LIMIT_GB = 5;
export const FREE_SEAT_LIMIT = 2;
export const PRO_PRICE_PER_SEAT = 20;

const deny = (code: string, reason: string, policyRef: string, escalateTeam?: string): Decision => ({
  allowed: false,
  code,
  reason,
  policyRef,
  ...(escalateTeam ? { escalate: { team: escalateTeam } } : {}),
});

export function isoDateIn(days: number, today: Date): string {
  const d = new Date(today);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function commonBlocks(c: Customer, action: ActionName): Decision | null {
  if (c.tier === "enterprise") {
    return deny(
      "enterprise_managed",
      `Enterprise ${action.replace("_", " ")} requests are handled by the customer's account manager (${c.contract.accountManager ?? "assigned AM"}) under the contract terms.`,
      "guide_enterprise § Contract changes",
      "account_management",
    );
  }
  if (c.contract.status === "in_dispute") {
    return deny(
      "billing_dispute_open",
      "The account has an open billing dispute; support agents cannot change the subscription until the billing team resolves it.",
      "billing_and_payments § Billing disputes",
      "billing",
    );
  }
  return null;
}

export function evaluate(action: ActionName, c: Customer, params: ActionParams, today = new Date()): Decision {
  const blocked = commonBlocks(c, action);
  if (blocked) return blocked;

  if (action === "issue_refund") {
    if (c.tier === "free" || !c.lastCharge) {
      return deny("no_charges", "Free plan accounts have no charges to refund.", "refund_policy § Free plan");
    }
    if (c.contract.status === "past_due") {
      return deny(
        "past_due",
        "Accounts with a past-due balance are not eligible for refunds until the balance is paid.",
        "refund_policy § Exclusions",
      );
    }
    if (c.refundsLast12Months >= 1) {
      return deny("refund_limit", "Pro accounts are limited to one refund per rolling 12 months.", "refund_policy § Pro plan");
    }
    const window = c.billingCycle === "annual" ? ANNUAL_REFUND_WINDOW_DAYS : MONTHLY_REFUND_WINDOW_DAYS;
    if (c.lastCharge.daysAgo > window) {
      return deny(
        "outside_window",
        `The last charge was ${c.lastCharge.daysAgo} days ago; ${c.billingCycle} Pro refunds must be requested within ${window} days of the charge.`,
        "refund_policy § Pro plan",
      );
    }
    const amount =
      c.billingCycle === "annual"
        ? Math.round(((c.lastCharge.amount * (365 - c.lastCharge.daysAgo)) / 365) * 100) / 100
        : c.lastCharge.amount;
    return {
      allowed: true,
      code: "refund_issued",
      reason: c.billingCycle === "annual" ? "Prorated refund for the unused portion of the annual term." : "Full refund of the last monthly charge.",
      policyRef: "refund_policy § Pro plan",
      effects: { refundsLast12Months: c.refundsLast12Months + 1 },
      details: {
        amount,
        currency: "USD",
        invoiceId: c.lastCharge.invoiceId,
        arrivesBy: isoDateIn(10, today),
        note: "Refunds return to the original payment method within 5-10 business days.",
      },
    };
  }

  if (action === "cancel_subscription") {
    if (c.tier === "free") {
      return deny(
        "nothing_to_cancel",
        "Free plans have no paid subscription to cancel. Deleting the account and its data requires a data deletion request.",
        "cancellation_policy § Free plan",
        "privacy",
      );
    }
    if (c.contract.status === "cancellation_scheduled") {
      return deny("already_scheduled", "A cancellation is already scheduled for this subscription.", "cancellation_policy § Pro plan");
    }
    const effectiveInDays = c.contract.renewsInDays ?? 0;
    return {
      allowed: true,
      code: "cancellation_scheduled",
      reason: "Pro subscriptions cancel at the end of the current billing period; access continues until then.",
      policyRef: "cancellation_policy § Pro plan",
      effects: { contract: { status: "cancellation_scheduled" } },
      details: {
        effectiveDate: isoDateIn(effectiveInDays, today),
        accessUntil: isoDateIn(effectiveInDays, today),
        outstandingBalanceDue: c.contract.status === "past_due",
        refundIncluded: false,
        dataRetention: "Data is retained for 30 days after the subscription ends, then permanently deleted.",
      },
    };
  }

  const newTier = params.newTier;
  if (!newTier) return deny("missing_new_tier", "change_plan requires new_tier.", "plans_and_pricing § Changing plans");
  if (newTier === c.tier) return deny("no_change", `The account is already on the ${c.tier} plan.`, "plans_and_pricing § Changing plans");
  if (newTier === "enterprise") {
    return deny("sales_required", "Enterprise plans are custom contracts arranged by the sales team.", "plans_and_pricing § Changing plans > Enterprise", "sales");
  }
  if (c.contract.status === "past_due") {
    return deny("past_due", "Plan changes are unavailable until the past-due balance is paid.", "billing_and_payments § Failed payments");
  }
  if (newTier === "pro") {
    if (!c.hasPaymentMethod) {
      return deny(
        "payment_method_required",
        "Upgrading to Pro requires a payment method on file. The customer can add one under Settings > Billing.",
        "plans_and_pricing § Changing plans > Upgrades",
      );
    }
    return {
      allowed: true,
      code: "plan_upgraded",
      reason: "Upgrades take effect immediately and are billed monthly from today.",
      policyRef: "plans_and_pricing § Changing plans > Upgrades",
      effects: {
        tier: "pro",
        billingCycle: "monthly",
        lastCharge: { invoiceId: `INV-${Math.floor(10000 + Math.random() * 89999)}`, amount: PRO_PRICE_PER_SEAT * c.seats, daysAgo: 0 },
        contract: { renewsInDays: 30 },
      },
      details: { newTier: "pro", effectiveDate: isoDateIn(0, today), chargeToday: PRO_PRICE_PER_SEAT * c.seats, currency: "USD" },
    };
  }
  if (c.storageUsedGb > FREE_STORAGE_LIMIT_GB || c.seats > FREE_SEAT_LIMIT) {
    return deny(
      "exceeds_free_limits",
      `Downgrading to Free requires at most ${FREE_STORAGE_LIMIT_GB} GB of storage and ${FREE_SEAT_LIMIT} users; the account uses ${c.storageUsedGb} GB and ${c.seats} seat(s).`,
      "plans_and_pricing § Changing plans > Downgrades",
    );
  }
  const effectiveInDays = c.contract.renewsInDays ?? 0;
  return {
    allowed: true,
    code: "downgrade_scheduled",
    reason: "Downgrades take effect at the end of the current billing period, with no partial refund.",
    policyRef: "plans_and_pricing § Changing plans > Downgrades",
    effects: { pendingPlanChange: { to: "free", effectiveInDays } },
    details: { newTier: "free", effectiveDate: isoDateIn(effectiveInDays, today) },
  };
}
