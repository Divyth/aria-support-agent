export type Tier = "free" | "pro" | "enterprise";
export type ContractStatus = "active" | "expiring_soon" | "in_dispute" | "past_due" | "cancellation_scheduled";

export interface Customer {
  customerId: string;
  name: string;
  email: string;
  pin: string;
  tier: Tier;
  billingCycle: "monthly" | "annual" | null;
  seats: number;
  contract: {
    status: ContractStatus;
    startDaysAgo: number;
    renewsInDays: number | null;
    accountManager: string | null;
  };
  // Dates are relative to "today" so demo scenarios never go stale.
  lastCharge: { invoiceId: string; amount: number; daysAgo: number } | null;
  refundsLast12Months: number;
  storageUsedGb: number;
  hasPaymentMethod: boolean;
  pendingPlanChange?: { to: Tier; effectiveInDays: number } | null;
  scenario: string;
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object | null ? DeepPartial<NonNullable<T[K]>> | null : T[K] };
export type CustomerPatch = DeepPartial<Customer>;

export const CUSTOMERS: Customer[] = [
  {
    customerId: "CUS-1001",
    name: "Alice Chen",
    email: "alice@example.com",
    pin: "1234",
    tier: "pro",
    billingCycle: "monthly",
    seats: 2,
    contract: { status: "active", startDaysAgo: 210, renewsInDays: 25, accountManager: null },
    lastCharge: { invoiceId: "INV-88121", amount: 40, daysAgo: 5 },
    refundsLast12Months: 0,
    storageUsedGb: 12.4,
    hasPaymentMethod: true,
    scenario: "Pro monthly, charged 5 days ago: refund eligible, cancellation allowed",
  },
  {
    customerId: "CUS-1002",
    name: "Bob Martinez",
    email: "bob@example.com",
    pin: "2345",
    tier: "pro",
    billingCycle: "annual",
    seats: 1,
    contract: { status: "active", startDaysAgo: 60, renewsInDays: 305, accountManager: null },
    lastCharge: { invoiceId: "INV-77410", amount: 192, daysAgo: 60 },
    refundsLast12Months: 0,
    storageUsedGb: 3.1,
    hasPaymentMethod: true,
    scenario: "Pro annual, charged 60 days ago: outside refund window, can downgrade to Free",
  },
  {
    customerId: "CUS-1003",
    name: "Carol Okafor",
    email: "carol@example.com",
    pin: "3456",
    tier: "enterprise",
    billingCycle: "annual",
    seats: 120,
    contract: { status: "expiring_soon", startDaysAgo: 340, renewsInDays: 25, accountManager: "Dana Lee" },
    lastCharge: { invoiceId: "INV-61002", amount: 28800, daysAgo: 340 },
    refundsLast12Months: 0,
    storageUsedGb: 2210,
    hasPaymentMethod: true,
    scenario: "Enterprise: refunds, cancellation and plan changes go through the account manager",
  },
  {
    customerId: "CUS-1004",
    name: "Dev Patel",
    email: "dev@example.com",
    pin: "4567",
    tier: "pro",
    billingCycle: "monthly",
    seats: 5,
    contract: { status: "in_dispute", startDaysAgo: 400, renewsInDays: 12, accountManager: null },
    lastCharge: { invoiceId: "INV-90233", amount: 100, daysAgo: 3 },
    refundsLast12Months: 0,
    storageUsedGb: 41,
    hasPaymentMethod: true,
    scenario: "Pro with an open billing dispute: account changes blocked, escalate to billing",
  },
  {
    customerId: "CUS-1005",
    name: "Erin Walsh",
    email: "erin@example.com",
    pin: "5678",
    tier: "free",
    billingCycle: null,
    seats: 1,
    contract: { status: "active", startDaysAgo: 30, renewsInDays: null, accountManager: null },
    lastCharge: null,
    refundsLast12Months: 0,
    storageUsedGb: 3.2,
    hasPaymentMethod: false,
    scenario: "Free plan, no payment method: upgrade blocked until a card is added",
  },
  {
    customerId: "CUS-1006",
    name: "Frank Novak",
    email: "frank@example.com",
    pin: "6789",
    tier: "pro",
    billingCycle: "monthly",
    seats: 3,
    contract: { status: "past_due", startDaysAgo: 150, renewsInDays: 2, accountManager: null },
    lastCharge: { invoiceId: "INV-91877", amount: 60, daysAgo: 10 },
    refundsLast12Months: 1,
    storageUsedGb: 8,
    hasPaymentMethod: true,
    scenario: "Pro, past-due balance and a refund already used this year",
  },
];

const byId = new Map(CUSTOMERS.map((c) => [c.customerId, c]));
const byEmail = new Map(CUSTOMERS.map((c) => [c.email, c]));

function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === undefined) return structuredClone(base);
  if (patch === null || typeof patch !== "object" || Array.isArray(patch) || base === null || typeof base !== "object") {
    return structuredClone(patch) as T;
  }
  const out = structuredClone(base) as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    out[key] = deepMerge(out[key], value);
  }
  return out as T;
}

export function findByEmail(email: string): Customer | undefined {
  return byEmail.get(email.trim().toLowerCase());
}

export function getCustomer(customerId: string, patches: Record<string, CustomerPatch>): Customer {
  const base = byId.get(customerId);
  if (!base) throw new Error(`Unknown customer ${customerId}`);
  return deepMerge(base, patches[customerId]);
}

export function applyPatch(patches: Record<string, CustomerPatch>, customerId: string, changes: CustomerPatch): void {
  patches[customerId] = deepMerge(patches[customerId] ?? {}, changes);
}

export function demoDirectory() {
  return CUSTOMERS.map(({ email, pin, name, tier, scenario }) => ({ email, pin, name, tier, scenario }));
}
