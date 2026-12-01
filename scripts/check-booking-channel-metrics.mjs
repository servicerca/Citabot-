import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const helperStart = html.indexOf("function cbBookingChannelMetrics(");
const helperEnd = html.indexOf("function cbRenderDashboard()", helperStart);
assert.ok(helperStart >= 0 && helperEnd > helperStart, "Booking channel helper must exist before the dashboard renderer.");

const context = {};
vm.runInNewContext(
  html.slice(helperStart, helperEnd) +
    "\nglobalThis.cbBookingChannelMetrics = cbBookingChannelMetrics;",
  context,
);

const appointments = [
  { id: "web-complete", service_id: "service-1", privacy_consent_at: "2026-11-01T10:00:00Z", status: "completed" },
  { id: "web-confirmed", service_id: "service-2", privacy_consent_at: "2026-11-02T10:00:00Z", status: "confirmed" },
  { id: "web-cancelled", service_id: "service-1", privacy_consent_at: "2026-11-03T10:00:00Z", status: "cancelled" },
  { id: "web-no-show", service_id: "service-1", privacy_consent_at: "2026-11-04T10:00:00Z", status: "no_show" },
  { id: "untracked-complete", service_id: "service-2", privacy_consent_at: null, status: "completed" },
];

const services = [
  { id: "service-1", price: 50000 },
  { id: "service-2", price: 35000 },
];

const actual = JSON.parse(JSON.stringify(context.cbBookingChannelMetrics(appointments, services)));
assert.deepEqual(actual, {
  publicBookings: 2,
  publicCompleted: 1,
  publicCompletedListedValue: 50000,
  untrackedBookings: 1,
});

assert.match(html, /Reservas del enlace público/);
assert.match(html, /Origen de reservas/);
assert.match(html, /no equivale a pagos recibidos/i);
assert.match(html, /cbBookingChannelMetrics\(as,currentData\.services\)/);

console.log("CitaBot booking-channel metrics: public-consent attribution, cancelled/no-show exclusions, catalog-price fallback and cautious value labels: OK");
