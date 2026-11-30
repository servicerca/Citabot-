import { SUBSCRIPTION_MONTHLY_PRICES_COP } from "./citabot-pricing.ts";

export type ProviderBoostPayment = {
  status?: unknown;
  transaction_amount?: unknown;
  currency_id?: unknown;
};

export type BoostOrderExpectation = {
  amount?: unknown;
  currency?: unknown;
  status?: unknown;
};

export type ProviderSubscriptionPayment = {
  id?: unknown;
  status?: unknown;
  transaction_amount?: unknown;
  currency_id?: unknown;
  date_approved?: unknown;
  date_created?: unknown;
};

export type ProviderSubscriptionConfiguration = {
  status?: unknown;
  auto_recurring?: {
    frequency?: unknown;
    frequency_type?: unknown;
    transaction_amount?: unknown;
    currency_id?: unknown;
  } | null;
};

const BOOST_ORDER_STATUSES = new Set([
  "pending",
  "paid",
  "failed",
  "cancelled",
  "expired",
  "refunded",
]);

const subscriptionPriceLookup: Readonly<Record<string, number>> = SUBSCRIPTION_MONTHLY_PRICES_COP;

export function getExpectedSubscriptionPrice(plan: unknown): number | null {
  if (typeof plan !== "string" || !Object.prototype.hasOwnProperty.call(subscriptionPriceLookup, plan)) {
    return null;
  }
  return subscriptionPriceLookup[plan];
}

function toMinorUnits(value: unknown): number | null {
  const amount =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;

  if (!Number.isFinite(amount) || amount <= 0) return null;
  return Math.round(amount * 100);
}

/**
 * Subscription activation requires the exact server-configured monthly price
 * for the plan and an explicit COP currency from Mercado Pago's authoritative
 * payment response. A valid webhook signature alone does not prove price.
 */
export function matchesSubscriptionPayment(
  payment: ProviderSubscriptionPayment,
  plan: unknown,
): boolean {
  const expectedAmount = getExpectedSubscriptionPrice(plan);
  const paidCurrency =
    typeof payment.currency_id === "string"
      ? payment.currency_id.trim().toUpperCase()
      : "";
  const paidAmount = toMinorUnits(payment.transaction_amount);

  return payment.status === "approved"
    && expectedAmount !== null
    && paidCurrency === "COP"
    && paidAmount !== null
    && paidAmount === Math.round(expectedAmount * 100);
}



/**
 * An "authorized" preapproval can activate a plan before the first invoice
 * arrives. Validate the provider's recurring configuration too, so a signed
 * notification cannot activate a different price, currency or billing cadence.
 */
export function matchesSubscriptionConfiguration(
  preapproval: ProviderSubscriptionConfiguration,
  plan: unknown,
): boolean {
  const expectedAmount = getExpectedSubscriptionPrice(plan);
  const recurring = preapproval.auto_recurring;
  const configuredCurrency = typeof recurring?.currency_id === "string"
    ? recurring.currency_id.trim().toUpperCase()
    : "";
  const configuredAmount = toMinorUnits(recurring?.transaction_amount);

  return preapproval.status === "authorized"
    && expectedAmount !== null
    && recurring?.frequency === 1
    && recurring?.frequency_type === "months"
    && configuredCurrency === "COP"
    && configuredAmount !== null
    && configuredAmount === Math.round(expectedAmount * 100);
}

/**
 * A subscription can be activated only when both the individual invoice and
 * the provider's current recurring preapproval match the local plan policy.
 */
export function matchesSubscriptionActivation(
  payment: ProviderSubscriptionPayment,
  preapproval: ProviderSubscriptionConfiguration | null | undefined,
  plan: unknown,
): boolean {
  return Boolean(preapproval)
    && matchesSubscriptionPayment(payment, plan)
    && matchesSubscriptionConfiguration(preapproval as ProviderSubscriptionConfiguration, plan);
}

/**
 * Reject out-of-order provider updates that would resurrect a terminal order
 * or downgrade a paid/refunded order. Provider notifications are retried and
 * may arrive after a cancellation, expiration, or refund.
 */
export function canSyncBoostOrderStatus(
  currentStatus: unknown,
  incomingStatus: unknown,
): boolean {
  if (
    typeof currentStatus !== "string"
    || typeof incomingStatus !== "string"
    || !BOOST_ORDER_STATUSES.has(currentStatus)
    || !BOOST_ORDER_STATUSES.has(incomingStatus)
  ) return false;

  if (currentStatus === "pending") return true;
  if (currentStatus === "paid") return incomingStatus === "paid" || incomingStatus === "refunded";
  if (currentStatus === "refunded") return incomingStatus === "refunded";

  // Failed/cancelled/expired orders are terminal. A confirmed refund may still
  // need to be recorded, but a late approval must never activate an entitlement.
  return incomingStatus === currentStatus || incomingStatus === "refunded";
}

/**
 * Compare the provider's authoritative payment response to our own order.
 * Payment signature validation alone does not prove the exact product price
 * or currency was received. Only pending/already-paid orders may be activated
 * idempotently; terminal orders require reconciliation instead.
 */
export function matchesBoostOrderPayment(
  payment: ProviderBoostPayment,
  order: BoostOrderExpectation,
): boolean {
  const paidCurrency =
    typeof payment.currency_id === "string"
      ? payment.currency_id.trim().toUpperCase()
      : "";
  const orderCurrency =
    typeof order.currency === "string"
      ? order.currency.trim().toUpperCase()
      : "";
  const paidAmount = toMinorUnits(payment.transaction_amount);
  const expectedAmount = toMinorUnits(order.amount);
  const orderStateEligible = order.status === "pending" || order.status === "paid";

  return payment.status === "approved"
    && orderStateEligible
    && orderCurrency.length > 0
    && paidCurrency === orderCurrency
    && paidAmount !== null
    && expectedAmount !== null
    && paidAmount === expectedAmount;
}


/**
 * A preapproval is not proof that an invoice was paid. Paid access can remain
 * active only when an approved invoice is recorded and the current period has
 * not expired. Missing evidence must fail closed.
 */
export function hasCurrentPaidSubscriptionPeriod(
  preapprovalStatus: unknown,
  invoiceCreatedAt: unknown,
  periodEnd: unknown,
  nowMs: number = Date.now(),
): boolean {
  if (preapprovalStatus !== "authorized") return false;
  if (typeof invoiceCreatedAt !== "string" || invoiceCreatedAt.trim() === "") return false;
  if (typeof periodEnd !== "string" || periodEnd.trim() === "") return false;
  const invoiceMs = Date.parse(invoiceCreatedAt);
  const endMs = Date.parse(periodEnd);
  const allowedFutureSkewMs = 5 * 60 * 1000;
  const maximumMonthlyWindowMs = 32 * 24 * 60 * 60 * 1000;
  return Number.isFinite(invoiceMs)
    && Number.isFinite(endMs)
    && endMs > nowMs
    && invoiceMs <= nowMs + allowedFutureSkewMs
    && invoiceMs <= endMs
    && invoiceMs >= endMs - maximumMonthlyWindowMs;
}


/**
 * Re-check a ledger payment against Mercado Pago's authoritative payment
 * response before a recovery/sync path grants access. Local created_at is not
 * the provider approval timestamp and must never stand in for it.
 */
export function getVerifiedSubscriptionInvoiceDate(
  payment: ProviderSubscriptionPayment,
  preapproval: ProviderSubscriptionConfiguration | null | undefined,
  plan: unknown,
  expectedPaymentId: unknown,
  periodEnd: unknown,
  nowMs: number = Date.now(),
): string | null {
  const returnedId = payment.id == null ? "" : String(payment.id);
  const expectedId = expectedPaymentId == null ? "" : String(expectedPaymentId);
  if (!returnedId || !expectedId || returnedId !== expectedId) return null;
  if (!matchesSubscriptionActivation(payment, preapproval, plan)) return null;

  const invoiceDate = typeof payment.date_approved === "string" && payment.date_approved.trim() !== ""
    ? payment.date_approved
    : typeof payment.date_created === "string" && payment.date_created.trim() !== ""
      ? payment.date_created
      : null;
  if (!invoiceDate || !preapproval) return null;

  return hasCurrentPaidSubscriptionPeriod(preapproval.status, invoiceDate, periodEnd, nowMs)
    ? invoiceDate
    : null;
}

/**
 * Resolve the end of the currently paid subscription period.
 * Mercado Pago's auto_recurring.end_date is the contract end, not the next
 * billing date, so it must never be used to grant a billing period.
 * A malformed provider date fails closed instead of falling back to stale data.
 */
export function resolveCurrentSubscriptionPeriodEnd(
  providerNextPaymentDate: unknown,
  storedPeriodEnd: unknown,
): string | null {
  const hasProviderDate = typeof providerNextPaymentDate === "string"
    && providerNextPaymentDate.trim() !== "";
  const candidate = hasProviderDate ? providerNextPaymentDate : storedPeriodEnd;

  if (typeof candidate !== "string" || candidate.trim() === "") return null;
  return Number.isFinite(Date.parse(candidate)) ? candidate : null;
}
