import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const read = path => readFile(new URL(path, root), "utf8");

const [subscribe, sync, webhook, checkout, validation, webhookValidation] = await Promise.all([
  read("supabase/functions/citabot-mercadopago-subscribe/index.ts"),
  read("supabase/functions/citabot-commercial-sync/index.ts"),
  read("supabase/functions/citabot-mercadopago-webhook/index.ts"),
  read("supabase/functions/citabot-commercial-checkout/index.ts"),
  read("supabase/functions/_shared/citabot-payment-validation.ts"),
  read("supabase/functions/citabot-mercadopago-webhook/payment-validation.ts"),
]);

assert.ok(validation.includes("export function getExpectedSubscriptionPrice("));
assert.ok(validation.includes("export function matchesSubscriptionConfiguration("));
assert.ok(validation.includes("export function matchesSubscriptionActivation("));
assert.ok(validation.includes("export function hasCurrentPaidSubscriptionPeriod("));
assert.ok(validation.includes("export function getVerifiedSubscriptionInvoiceDate("));
assert.ok(validation.includes("date_approved"));
assert.ok(validation.includes("maximumMonthlyWindowMs"));
assert.ok(webhookValidation.includes("getExpectedSubscriptionPrice"));
assert.ok(webhookValidation.includes("getVerifiedSubscriptionInvoiceDate"));

for (const [name, source] of [
  ["Professional recovery", subscribe],
  ["commercial sync", sync],
  ["webhook preapproval sync", webhook],
  ["Premium recovery", checkout],
]) {
  assert.ok(source.includes("getExpectedSubscriptionPrice("), name + " must use the shared server-side plan price.");
  assert.ok(source.includes("getVerifiedSubscriptionInvoiceDate("), name + " must validate the provider's original payment date.");
  assert.ok(source.includes("/v1/payments/"), name + " must retrieve the transaction from Mercado Pago.");
  assert.ok(source.includes("provider_transaction_id"), name + " must use the actual transaction ID, not the preapproval ID.");
  assert.ok(source.includes("matchesSubscriptionConfiguration("), name + " must validate the authorized monthly contract.");
  assert.doesNotMatch(source, /paidInvoice(?:\.data)?\?*\.created_at/,
    name + " must not substitute local ledger insertion time for provider approval time.");
}

for (const [name, source] of [
  ["Professional recovery", subscribe],
  ["commercial sync", sync],
  ["Premium recovery", checkout],
]) {
  assert.ok(source.includes('select("provider_transaction_id")'), name + " must retrieve the provider payment ID from the ledger.");
  assert.ok(source.includes('eq("currency", "COP")') || source.includes('eq("currency","COP")'), name + " must require COP ledger evidence.");
  assert.ok(source.includes("getExpectedSubscriptionPrice(prior.plan)") || source.includes("getExpectedSubscriptionPrice(sub.data.plan)"));
  assert.ok(source.includes("business_id"), name + " must scope invoice evidence to a business.");
}

assert.ok(webhook.includes("matchesSubscriptionActivation("));
assert.ok(webhook.includes("invoice?.date_approved ?? invoice?.date_created"));
assert.ok(webhook.includes("payment?.date_approved ?? payment?.date_created"));
assert.ok(subscribe.includes("awaiting_first_invoice"));
assert.ok(checkout.includes("awaiting_first_invoice"));
assert.ok(sync.includes("commercial_subscription_invoice_lookup"));
assert.ok(webhook.includes("subscription_confirmed_invoice_lookup"));

for (const [name, source] of [["commercial sync", sync], ["webhook", webhook], ["Premium checkout", checkout]]) {
  assert.ok(!source.includes("auto_recurring?.end_date"), name + " must not treat the contract end date as a paid billing period.");
}
assert.match(validation, /payment\.id/);
assert.match(validation, /expectedPaymentId/);
assert.match(validation, /payment\.date_approved/);
assert.match(validation, /matchesSubscriptionActivation\(payment, preapproval, plan\)/);

console.log("CitaBot subscriptions: actual Mercado Pago transaction, exact amount/COP, approved invoice date and current monthly period: OK");
