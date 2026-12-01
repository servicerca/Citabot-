import { assertEquals } from "jsr:@std/assert";
import {
  buildAvailabilityConversationText,
  computeAvailabilitySlots,
  formatAvailabilityReply,
  parseAvailabilityRequest,
  parseRequestedLocalDate,
  parseRequestedLocalTime,
  zonedLocalDateTimeToUtc,
} from "./availability.ts";

const now = new Date("2026-12-01T13:00:00.000Z"); // 08:00 in Bogota

Deno.test("parses service and relative date without guessing unsupported input", () => {
  const request = parseAvailabilityRequest("Quiero una cita para corte mañana a las 10", {
    now,
    timeZone: "America/Bogota",
    services: [{ id: "s1", name: "Corte de cabello", duration_minutes: 30 }],
    staff: [],
  });
  assertEquals(request.state, "ready");
  if (request.state === "ready") {
    assertEquals(request.date, "2026-12-02");
    assertEquals(request.requestedTime, "10:00");
    assertEquals(request.service.id, "s1");
  }
  assertEquals(parseRequestedLocalDate("el 31/02/2026", now, "America/Bogota"), null);
});

Deno.test("parses 12-hour and 24-hour times safely", () => {
  assertEquals(parseRequestedLocalTime("a las 8 de la noche"), "20:00");
  assertEquals(parseRequestedLocalTime("a las 12 de la noche"), "00:00");
  assertEquals(parseRequestedLocalTime("a las 9:15 am"), "09:15");
  assertEquals(parseRequestedLocalTime("a las 17:30"), "17:30");
  assertEquals(parseRequestedLocalTime("a las 25:00"), null);
});

Deno.test("converts Bogota local time to UTC and respects the business date", () => {
  assertEquals(zonedLocalDateTimeToUtc("2026-12-02", "09:30", "America/Bogota")?.toISOString(), "2026-12-02T14:30:00.000Z");
});

Deno.test("supports a business closing at midnight without accepting a nonexistent local time", () => {
  assertEquals(zonedLocalDateTimeToUtc("2026-12-02", "24:00", "America/Bogota")?.toISOString(), "2026-12-03T05:00:00.000Z");
  // New York advances its clock over this local time; it must not be treated as real.
  assertEquals(zonedLocalDateTimeToUtc("2026-03-08", "02:30", "America/New_York"), null);
});

Deno.test("does not offer times outside hours or overlapping appointments", () => {
  const result = computeAvailabilitySlots({
    date: "2026-12-02",
    timeZone: "America/Bogota",
    now,
    hours: [{ day_of_week: 3, opening_time: "09:00:00", closing_time: "12:00:00", is_open: true }],
    serviceDurationMinutes: 60,
    staff: [{ id: "st1", name: "Ana" }],
    appointments: [{
      staff_id: "st1", starts_at: "2026-12-02T14:00:00.000Z",
      ends_at: "2026-12-02T15:00:00.000Z", status: "confirmed",
    }],
    maxSlots: 10,
  });
  assertEquals(result.hoursConfigured, true);
  assertEquals(result.slots.some((slot) => slot.time === "09:00"), false);
  assertEquals(result.slots.some((slot) => slot.time === "09:45"), false);
  assertEquals(result.slots.some((slot) => slot.time === "10:00"), true);
  assertEquals(result.slots.some((slot) => slot.time === "10:15"), true);
  assertEquals(result.slots.some((slot) => slot.time === "11:00"), true);
  assertEquals(result.slots.some((slot) => slot.time === "11:15"), false);
});

Deno.test("checks cancelled/no-show appointments as non-blocking", () => {
  const result = computeAvailabilitySlots({
    date: "2026-12-02",
    timeZone: "America/Bogota",
    now,
    hours: [{ day_of_week: 3, opens_at: "09:00", closes_at: "11:00", closed: false }],
    serviceDurationMinutes: 30,
    staff: [{ id: "st1", name: "Ana" }],
    appointments: [
      { staff_id: "st1", starts_at: "2026-12-02T14:00:00.000Z", ends_at: "2026-12-02T14:30:00.000Z", status: "cancelled" },
      { staff_id: "st1", starts_at: "2026-12-02T14:30:00.000Z", ends_at: "2026-12-02T15:00:00.000Z", status: "no_show" },
    ],
    maxSlots: 10,
  });
  assertEquals(result.slots.some((slot) => slot.time === "09:00"), true);
  assertEquals(result.slots.some((slot) => slot.time === "09:30"), true);
});

Deno.test("unassigned bookings are checked only against other unassigned bookings", () => {
  const result = computeAvailabilitySlots({
    date: "2026-12-02",
    timeZone: "America/Bogota",
    now,
    hours: [{ day_of_week: 3, opens_at: "09:00", closes_at: "10:00", closed: false }],
    serviceDurationMinutes: 30,
    staff: [],
    appointments: [
      { staff_id: "st1", starts_at: "2026-12-02T14:00:00.000Z", ends_at: "2026-12-02T14:30:00.000Z", status: "confirmed" },
      { staff_id: null, starts_at: "2026-12-02T14:00:00.000Z", ends_at: "2026-12-02T14:30:00.000Z", status: "confirmed" },
    ],
    maxSlots: 3,
  });
  assertEquals(result.slots.some((slot) => slot.time === "09:00"), false);
  assertEquals(result.slots.some((slot) => slot.time === "09:30"), true);
});

Deno.test("never presents an availability check as a reservation", () => {
  const reply = formatAvailabilityReply({
    serviceName: "Corte",
    date: "2026-12-02",
    slots: [{ time: "09:00", staffNames: ["Ana"] }],
    requestedTime: "09:00",
    timeZone: "America/Bogota",
    staffWasRequested: false,
  });
  assertEquals(reply.includes("aparece libre"), true);
  assertEquals(reply.includes("no aparta el horario"), true);
});

Deno.test("matches a requested professional by an unambiguous name token", () => {
  const request = parseAvailabilityRequest("Quiero una cita para corte mañana con Juan", {
    now, timeZone: "America/Bogota",
    services: [{ id: "s1", name: "Corte de cabello", duration_minutes: 30 }],
    staff: [{ id: "st1", name: "Juan Pérez" }, { id: "st2", name: "Ana Gómez" }],
  });
  assertEquals(request.state, "ready");
  if (request.state === "ready") assertEquals(request.staff?.id, "st1");
});

Deno.test("does not silently substitute another professional when one is named but not found", () => {
  const request = parseAvailabilityRequest("Quiero una cita para corte mañana con María", {
    now, timeZone: "America/Bogota",
    services: [{ id: "s1", name: "Corte de cabello", duration_minutes: 30 }],
    staff: [{ id: "st1", name: "Juan Pérez" }, { id: "st2", name: "Ana Gómez" }],
  });
  assertEquals(request.state, "needs_staff");
});

Deno.test("asks for one missing detail rather than guessing service or date", () => {
  assertEquals(parseAvailabilityRequest("Quiero reservar mañana", {
    now, timeZone: "America/Bogota",
    services: [{ id: "s1", name: "Corte", duration_minutes: 30 }], staff: [],
  }).state, "needs_service");
  assertEquals(parseAvailabilityRequest("Quiero una cita para corte", {
    now, timeZone: "America/Bogota",
    services: [{ id: "s1", name: "Corte", duration_minutes: 30 }], staff: [],
  }).state, "needs_date");
});

Deno.test("carries a service request forward when the assistant asks for a date", () => {
  const result = buildAvailabilityConversationText([
    { direction: "inbound", body: "Quiero una cita para corte de cabello" },
    { direction: "outbound", body: "Para corte de cabello, ¿qué día te gustaría venir?" },
    { direction: "inbound", body: "Mañana" },
  ], "Mañana");
  assertEquals(result, "Quiero una cita para corte de cabello Mañana");
  const request = parseAvailabilityRequest(result, {
    now, timeZone: "America/Bogota",
    services: [{ id: "s1", name: "Corte de cabello", duration_minutes: 30 }],
    staff: [],
  });
  assertEquals(request.state, "ready");
  if (request.state === "ready") assertEquals(request.date, "2026-12-02");
});

Deno.test("carries a date forward when the assistant asks which service", () => {
  const result = buildAvailabilityConversationText([
    { direction: "inbound", body: "Quiero reservar mañana" },
    { direction: "outbound", body: "¿Qué servicio deseas reservar? Estos son los servicios activos: corte, barba." },
    { direction: "inbound", body: "Corte" },
  ], "Corte");
  assertEquals(result, "Quiero reservar mañana Corte");
  const request = parseAvailabilityRequest(result, {
    now, timeZone: "America/Bogota",
    services: [{ id: "s1", name: "Corte", duration_minutes: 30 }],
    staff: [],
  });
  assertEquals(request.state, "ready");
  if (request.state === "ready") assertEquals(request.service.id, "s1");
});

Deno.test("carries booking context forward when the assistant asks for a professional", () => {
  const result = buildAvailabilityConversationText([
    { direction: "inbound", body: "Quiero una cita para corte mañana con María" },
    { direction: "outbound", body: "¿Con qué profesional deseas reservar? Los disponibles en el negocio son: Juan, Ana." },
    { direction: "inbound", body: "Con Juan" },
  ], "Con Juan");
  assertEquals(result, "Quiero una cita para corte mañana con María Con Juan");
  const request = parseAvailabilityRequest(result, {
    now, timeZone: "America/Bogota",
    services: [{ id: "s1", name: "Corte", duration_minutes: 30 }],
    staff: [{ id: "st1", name: "Juan Pérez" }, { id: "st2", name: "Ana Gómez" }],
  });
  assertEquals(request.state, "ready");
  if (request.state === "ready") assertEquals(request.staff?.id, "st1");
});

Deno.test("does not mix unrelated chat when no booking follow-up is pending", () => {
  const result = buildAvailabilityConversationText([
    { direction: "inbound", body: "Gracias por la información" },
    { direction: "outbound", body: "Con gusto, ¿en qué más puedo ayudarte?" },
    { direction: "inbound", body: "Mañana" },
  ], "Mañana");
  assertEquals(result, "Mañana");
});
