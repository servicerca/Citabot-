import {
  canSyncBoostOrderStatus,
  matchesBoostOrderPayment,
  matchesSubscriptionConfiguration,
  matchesSubscriptionPayment,
  matchesSubscriptionActivation,
  hasCurrentPaidSubscriptionPeriod,
  resolveCurrentSubscriptionPeriodEnd,
  getExpectedSubscriptionPrice,
  getVerifiedSubscriptionInvoiceDate,
} from "./payment-validation.ts";

function assert(condition: unknown, message = "Assertion failed"): asserts condition {
  if (!condition) throw new Error(message);
}

const order = { amount: 5000, currency: "COP", status: "pending" };
const exactPayment = { status: "approved", transaction_amount: 5000, currency_id: "COP" };

Deno.test("accepts an approved payment matching the stored order", () => {
  assert(matchesBoostOrderPayment(exactPayment, order), "Exact approved COP payment should match.");
});

Deno.test("allows idempotent replays for an already-paid order", () => {
  assert(
    matchesBoostOrderPayment(exactPayment, { ...order, status: "paid" }),
    "A duplicate approved notification for a paid order must be safe to retry.",
  );
  assert(canSyncBoostOrderStatus("paid", "paid"), "Paid-to-paid is an idempotent replay.");
});

Deno.test("rejects underpayments and overpayments", () => {
  assert(!matchesBoostOrderPayment(
    { status: "approved", transaction_amount: 4999, currency_id: "COP" },
    order,
  ), "Underpayment must not activate a boost.");
  assert(!matchesBoostOrderPayment(
    { status: "approved", transaction_amount: 5001, currency_id: "COP" },
    order,
  ), "Overpayment must be reconciled rather than silently activating.");
});

Deno.test("rejects a different or missing currency", () => {
  assert(!matchesBoostOrderPayment(
    { status: "approved", transaction_amount: 5000, currency_id: "USD" },
    order,
  ), "Different currency must not activate a boost.");
  assert(!matchesBoostOrderPayment(
    { status: "approved", transaction_amount: 5000 },
    order,
  ), "Missing currency must fail closed.");
});

Deno.test("requires provider status approved", () => {
  assert(!matchesBoostOrderPayment(
    { status: "pending", transaction_amount: 5000, currency_id: "COP" },
    order,
  ), "Pending payment must not match a paid order.");
});

Deno.test("rejects invalid or non-positive amounts", () => {
  for (const amount of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "not-a-number", ""]) {
    assert(!matchesBoostOrderPayment(
      { status: "approved", transaction_amount: 5000, currency_id: "COP" },
      { ...order, amount },
    ), "Invalid expected amount must fail closed.");
    assert(!matchesBoostOrderPayment(
      { status: "approved", transaction_amount: amount, currency_id: "COP" },
      order,
    ), "Invalid received amount must fail closed.");
  }
});

Deno.test("matches currency case-insensitively and amounts to two decimals", () => {
  assert(matchesBoostOrderPayment(
    { status: "approved", transaction_amount: "5000.00", currency_id: "cop" },
    order,
  ), "Normalized valid amounts/currency should match.");
});

Deno.test("never reactivates a failed, cancelled, expired or refunded order", () => {
  for (const status of ["failed", "cancelled", "expired", "refunded"]) {
    assert(!matchesBoostOrderPayment(exactPayment, { ...order, status }),
      status + " order must not activate after a late approved notification.");
    assert(!canSyncBoostOrderStatus(status, "paid"),
      status + " order must not transition to paid.");
  }
});

Deno.test("refunds can be recorded without allowing stale events to reverse them", () => {
  assert(canSyncBoostOrderStatus("pending", "refunded"), "A provider-confirmed refund can resolve a pending order.");
  assert(canSyncBoostOrderStatus("paid", "refunded"), "A paid order can transition to refunded.");
  assert(canSyncBoostOrderStatus("failed", "refunded"), "A confirmed refund must be recorded even after a failure state.");
  assert(canSyncBoostOrderStatus("refunded", "refunded"), "Duplicate refund notifications are safe.");
  assert(!canSyncBoostOrderStatus("refunded", "paid"), "A stale approval must not reverse a refund.");
  assert(!canSyncBoostOrderStatus("paid", "pending"), "A stale pending notification must not downgrade a paid order.");
  assert(!canSyncBoostOrderStatus("paid", "failed"), "A stale failure notification must not downgrade a paid order.");
});

Deno.test("unknown or malformed order states fail closed", () => {
  assert(!canSyncBoostOrderStatus(undefined, "paid"), "Missing stored status must be rejected.");
  assert(!canSyncBoostOrderStatus("pending", "unexpected"), "Unknown provider state must not be persisted.");
  assert(!matchesBoostOrderPayment(exactPayment, { amount: 5000, currency: "COP" }),
    "Missing stored order status must fail closed.");
});

Deno.test("accepts exact Professional and Premium subscription prices in COP", () => {
  assert(matchesSubscriptionPayment(
    { status: "approved", transaction_amount: 59900, currency_id: "COP" },
    "professional",
  ), "Professional must match COP 59,900.");
  assert(matchesSubscriptionPayment(
    { status: "approved", transaction_amount: "69900.00", currency_id: "cop" },
    "premium",
  ), "Premium must match COP 69,900.");
});

Deno.test("rejects subscription underpayment and overpayment", () => {
  for (const plan of ["professional", "premium"]) {
    const expected = plan === "professional" ? 59900 : 69900;
    assert(!matchesSubscriptionPayment(
      { status: "approved", transaction_amount: expected - 1, currency_id: "COP" },
      plan,
    ), plan + " underpayment must never activate a subscription.");
    assert(!matchesSubscriptionPayment(
      { status: "approved", transaction_amount: expected + 1, currency_id: "COP" },
      plan,
    ), plan + " overpayment must never activate a subscription.");
  }
});

Deno.test("rejects subscription payment with a missing or incorrect currency", () => {
  assert(!matchesSubscriptionPayment(
    { status: "approved", transaction_amount: 59900, currency_id: "USD" },
    "professional",
  ), "A different currency must not activate a subscription.");
  assert(!matchesSubscriptionPayment(
    { status: "approved", transaction_amount: 59900 },
    "professional",
  ), "A missing currency must fail closed; it must not default to COP.");
});

Deno.test("rejects unsupported plans, non-approved status and malformed subscription amounts", () => {
  assert(!matchesSubscriptionPayment(
    { status: "approved", transaction_amount: 59900, currency_id: "COP" },
    "free",
  ), "Free must not be activated from a provider payment.");
  assert(!matchesSubscriptionPayment(
    { status: "approved", transaction_amount: 59900, currency_id: "COP" },
    "unknown",
  ), "Unknown plans must fail closed.");
  assert(!matchesSubscriptionPayment(
    { status: "pending", transaction_amount: 59900, currency_id: "COP" },
    "professional",
  ), "Pending payments must not activate.");
  for (const amount of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "invalid", ""]) {
    assert(!matchesSubscriptionPayment(
      { status: "approved", transaction_amount: amount, currency_id: "COP" },
      "professional",
    ), "Invalid or non-positive subscription amount must fail closed.");
  }
});


Deno.test("accepts authorized monthly preapprovals matching each CitaBot plan", () => {
  assert(matchesSubscriptionConfiguration({
    status: "authorized",
    auto_recurring: { frequency: 1, frequency_type: "months", transaction_amount: 59900, currency_id: "COP" },
  }, "professional"), "Professional preapproval must be COP 59,900 monthly.");
  assert(matchesSubscriptionConfiguration({
    status: "authorized",
    auto_recurring: { frequency: 1, frequency_type: "months", transaction_amount: 69900, currency_id: "COP" },
  }, "premium"), "Premium preapproval must be COP 69,900 monthly.");
});

Deno.test("rejects preapprovals with a mismatched amount, currency or cadence", () => {
  const base = { status: "authorized", auto_recurring: { frequency: 1, frequency_type: "months", transaction_amount: 59900, currency_id: "COP" } };
  assert(!matchesSubscriptionConfiguration({
    ...base,
    auto_recurring: { ...base.auto_recurring, transaction_amount: 59899 },
  }, "professional"), "An underpriced preapproval must not activate Professional.");
  assert(!matchesSubscriptionConfiguration({
    ...base,
    auto_recurring: { ...base.auto_recurring, transaction_amount: 59901 },
  }, "professional"), "An overpriced preapproval must be reconciled.");
  assert(!matchesSubscriptionConfiguration({
    ...base,
    auto_recurring: { ...base.auto_recurring, currency_id: "USD" },
  }, "professional"), "A foreign-currency preapproval must fail closed.");
  assert(!matchesSubscriptionConfiguration({
    ...base,
    auto_recurring: { ...base.auto_recurring, frequency: 2 },
  }, "professional"), "A different billing frequency must fail closed.");
  assert(!matchesSubscriptionConfiguration({
    ...base,
    auto_recurring: { ...base.auto_recurring, frequency_type: "days" },
  }, "professional"), "A different frequency type must fail closed.");
  assert(!matchesSubscriptionConfiguration({
    ...base,
    auto_recurring: { ...base.auto_recurring, currency_id: undefined },
  }, "professional"), "A missing currency must fail closed.");
  assert(!matchesSubscriptionConfiguration(base, "free"), "Unsupported plans must fail closed.");
  assert(!matchesSubscriptionConfiguration({
    ...base, status: "pending",
  }, "professional"), "A pending preapproval must not activate.");
});
Deno.test("subscription activation requires both the exact invoice and authorized recurring preapproval", () => {
  const payment = { status: "approved", transaction_amount: 59900, currency_id: "COP" };
  const validPreapproval = {
    status: "authorized",
    auto_recurring: { frequency: 1, frequency_type: "months", transaction_amount: 59900, currency_id: "COP" },
  };
  const invalidPreapproval = {
    status: "authorized",
    auto_recurring: { frequency: 1, frequency_type: "months", transaction_amount: 59800, currency_id: "COP" },
  };
  const invalidPayment = { status: "approved", transaction_amount: 59800, currency_id: "COP" };

  assert(matchesSubscriptionActivation(payment, validPreapproval, "professional"),
    "Exact invoice plus matching authorized preapproval may activate.");
  assert(!matchesSubscriptionActivation(payment, invalidPreapproval, "professional"),
    "A correct invoice must not bypass a mismatched recurring preapproval.");
  assert(!matchesSubscriptionActivation(invalidPayment, validPreapproval, "professional"),
    "A matching preapproval must not bypass an incorrect invoice.");
  assert(!matchesSubscriptionActivation(payment, null, "professional"),
    "Missing provider preapproval must fail closed.");
});


Deno.test("paid subscription access requires a recent invoice inside the current monthly period", () => {
  const now = Date.parse("2026-11-09T12:00:00.000Z");
  const future = "2026-12-09T12:00:00.000Z";
  const currentInvoice = "2026-11-09T11:50:00.000Z";
  const staleInvoice = "2026-10-01T12:00:00.000Z";
  const futureInvoice = "2026-11-09T12:10:00.000Z";
  const past = "2026-11-08T12:00:00.000Z";
  assert(hasCurrentPaidSubscriptionPeriod("authorized", currentInvoice, future, now));
  assert(!hasCurrentPaidSubscriptionPeriod("authorized", null, future, now));
  assert(!hasCurrentPaidSubscriptionPeriod("authorized", staleInvoice, future, now));
  assert(!hasCurrentPaidSubscriptionPeriod("authorized", futureInvoice, future, now));
  assert(!hasCurrentPaidSubscriptionPeriod("pending", currentInvoice, future, now));
  assert(!hasCurrentPaidSubscriptionPeriod("authorized", currentInvoice, past, now));
  assert(!hasCurrentPaidSubscriptionPeriod("authorized", currentInvoice, null, now));
});
Deno.test("paid-plan prices are explicit and unsupported plans have no price", () => {
  assert(getExpectedSubscriptionPrice("professional") === 59900);
  assert(getExpectedSubscriptionPrice("premium") === 69900);
  assert(getExpectedSubscriptionPrice("free") === null);
});



Deno.test("subscription recovery validates the provider payment ID, exact invoice and original approval date", () => {
  const now = Date.parse("2026-11-09T12:00:00.000Z");
  const periodEnd = "2026-12-09T12:00:00.000Z";
  const approvalDate = "2026-11-09T11:50:00.000Z";
  const preapproval = {
    status: "authorized",
    auto_recurring: { frequency: 1, frequency_type: "months", transaction_amount: 59900, currency_id: "COP" },
  };
  const payment = {
    id: 987654,
    status: "approved",
    transaction_amount: 59900,
    currency_id: "COP",
    date_approved: approvalDate,
    date_created: "2026-11-09T11:49:00.000Z",
  };

  assert(getVerifiedSubscriptionInvoiceDate(payment, preapproval, "professional", "987654", periodEnd, now) === approvalDate,
    "A provider-confirmed exact paid invoice in the current cycle must be accepted.");
  assert(getVerifiedSubscriptionInvoiceDate(payment, preapproval, "professional", "different-id", periodEnd, now) === null,
    "A different provider payment ID must fail closed.");
  assert(getVerifiedSubscriptionInvoiceDate({ ...payment, transaction_amount: 59899 }, preapproval, "professional", "987654", periodEnd, now) === null,
    "An underpayment must not activate the plan.");
  assert(getVerifiedSubscriptionInvoiceDate({ ...payment, currency_id: "USD" }, preapproval, "professional", "987654", periodEnd, now) === null,
    "A non-COP invoice must not activate the plan.");
  assert(getVerifiedSubscriptionInvoiceDate({ ...payment, date_approved: "2026-10-01T12:00:00.000Z" }, preapproval, "professional", "987654", periodEnd, now) === null,
    "A previous billing cycle must not renew access.");
  assert(getVerifiedSubscriptionInvoiceDate({ ...payment, date_approved: "2026-11-09T12:10:00.000Z" }, preapproval, "professional", "987654", periodEnd, now) === null,
    "A future-dated approval must fail closed.");
  assert(getVerifiedSubscriptionInvoiceDate(payment, { ...preapproval, auto_recurring: { ...preapproval.auto_recurring, transaction_amount: 59901 } }, "professional", "987654", periodEnd, now) === null,
    "A mismatched recurring contract must fail closed.");
  assert(getVerifiedSubscriptionInvoiceDate(payment, null, "professional", "987654", periodEnd, now) === null,
    "Missing preapproval data must fail closed.");
});

Deno.test("subscription period uses next billing date and rejects invalid dates", () => {
  const nextCharge = "2026-12-09T12:00:00.000Z";
  const storedPeriod = "2026-11-30T12:00:00.000Z";

  assert(resolveCurrentSubscriptionPeriodEnd(nextCharge, storedPeriod) === nextCharge,
    "A valid provider next-payment date must take precedence over the stored period.");
  assert(resolveCurrentSubscriptionPeriodEnd(null, storedPeriod) === storedPeriod,
    "A missing provider next-payment date may preserve the last verified period.");
  assert(resolveCurrentSubscriptionPeriodEnd(null, null) === null,
    "Missing provider and stored period dates must fail closed.");
  assert(resolveCurrentSubscriptionPeriodEnd("not-a-date", storedPeriod) === null,
    "A malformed provider date must not fall back to a stale stored period.");
});
