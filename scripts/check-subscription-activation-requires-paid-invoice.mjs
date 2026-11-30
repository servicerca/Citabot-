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
assert.ok(validation.includes("export function hasCurrentPaidSubscriptionPeriod("));
assert.ok(validation.includes("maximumMonthlyWindowMs"));
assert.ok(validation.includes("export function matchesSubscriptionConfiguration("));
assert.ok(webhookValidation.includes("getExpectedSubscriptionPrice"));

for (const [name, source] of [["subscribe", subscribe], ["commercial sync", sync], ["webhook", webhook], ["premium checkout", checkout]]) {
  assert.ok(source.includes("hasCurrentPaidSubscriptionPeriod("), name + " must check a current paid invoice.");
  assert.ok(source.includes("matchesSubscriptionConfiguration("), name + " must check the recurring plan.");
  assert.ok(source.includes("getExpectedSubscriptionPrice("), name + " must use shared plan pricing.");
}
for (const [name, source] of [["subscribe", subscribe], ["commercial sync", sync], ["premium checkout", checkout]]) {
  assert.ok(source.includes('select("id,created_at")'), name + " must inspect invoice timing.");
  assert.ok(source.includes('eq("currency", "COP")') || source.includes('eq("currency","COP")'), name + " must require COP.");
  assert.ok(source.includes("getExpectedSubscriptionPrice(prior.plan)") || source.includes("getExpectedSubscriptionPrice(sub.data.plan)"));
  assert.ok(source.includes("business_id"), name + " must bind invoice evidence to a business.");
}
assert.ok(webhook.includes("matchesSubscriptionActivation("));
assert.ok(webhook.includes("paidInvoice?.created_at"));
assert.ok(webhook.includes("invoice?.date_approved ?? invoice?.date_created"));
assert.ok(webhook.includes("payment?.date_approved ?? payment?.date_created"));
assert.ok(subscribe.includes("awaiting_first_invoice"));
assert.ok(checkout.includes("awaiting_first_invoice"));
assert.ok(sync.includes("commercial_subscription_invoice_lookup"));
assert.ok(webhook.includes("subscription_confirmed_invoice_lookup"));

for (const [name, source] of [["commercial sync", sync], ["webhook", webhook], ["premium checkout", checkout]]) {
  assert.ok(!source.includes("auto_recurring?.end_date"), name + " must not use contract end date as a paid period.");
}
const webhookCalls = webhook.split("hasCurrentPaidSubscriptionPeriod(").slice(1);
assert.equal(webhookCalls.length, 3);
assert.ok(webhookCalls[0].includes("paidInvoice?.created_at"));
assert.ok(webhookCalls[1].includes("invoice?.date_approved"));
assert.ok(webhookCalls[2].includes("payment?.date_approved"));
for (const [name, source] of [["subscribe", subscribe], ["commercial sync", sync], ["premium checkout", checkout]]) {
  const calls = source.split("hasCurrentPaidSubscriptionPeriod(").slice(1);
  assert.equal(calls.length, 1, name + " should have one paid-period gate.");
  assert.ok(calls[0].includes("paidInvoice.data?.created_at"), name + " must pass an invoice timestamp.");
}
console.log("CitaBot recurring subscriptions require exact price, COP and current monthly paid invoice evidence: OK");
