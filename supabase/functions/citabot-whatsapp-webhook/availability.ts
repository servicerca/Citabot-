export type AvailabilityService = { id: string; name: string; duration_minutes: number };
export type AvailabilityStaff = { id: string; name: string };
export type AvailabilityAppointment = {
  staff_id: string | null;
  starts_at: string;
  ends_at: string;
  status: string;
};
export type AvailabilityHour = {
  day_of_week: number;
  opens_at?: string | null;
  closes_at?: string | null;
  opening_time?: string | null;
  closing_time?: string | null;
  is_open?: boolean | null;
  closed?: boolean | null;
};
export type AvailabilitySlot = { time: string; staffNames: string[] };

export function normalizeAvailabilityText(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9:/\s-]/g, " ").replace(/\s+/g, " ").trim();
}

function localDateString(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.filter((part) => part.type !== "literal")
    .map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addCalendarDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const value = new Date(Date.UTC(year, month - 1, day + days));
  return [
    value.getUTCFullYear(),
    String(value.getUTCMonth() + 1).padStart(2, "0"),
    String(value.getUTCDate()).padStart(2, "0"),
  ].join("-");
}

function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [year, month, day] = date.split("-").map(Number);
  const value = new Date(Date.UTC(year, month - 1, day));
  return value.getUTCFullYear() === year && value.getUTCMonth() + 1 === month && value.getUTCDate() === day;
}

export function parseRequestedLocalDate(
  message: string,
  now: Date,
  timeZone: string,
): string | null {
  const text = normalizeAvailabilityText(message);
  const today = localDateString(now, timeZone);
  if (/\bpasado manana\b/.test(text)) return addCalendarDays(today, 2);
  if (/\bmanana\b/.test(text)) return addCalendarDays(today, 1);
  if (/\bhoy\b/.test(text)) return today;

  const iso = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (iso && isValidDate(iso[1])) return iso[1];

  const local = text.match(/\b(\d{1,2})[/-](\d{1,2})[/-](20\d{2})\b/);
  if (local) {
    const date = `${local[3]}-${String(Number(local[2])).padStart(2, "0")}-${String(Number(local[1])).padStart(2, "0")}`;
    return isValidDate(date) ? date : null;
  }
  return null;
}

export function parseRequestedLocalTime(message: string): string | null {
  const text = normalizeAvailabilityText(message);
  let match = text.match(/\b(?:a las?|a la)\s*(\d{1,2})(?::([0-5]\d))?\s*(am|pm)?\s*(de la manana|de la tarde|de la noche)?\b/);
  if (!match) match = text.match(/\b(\d{1,2}):([0-5]\d)\s*(am|pm)?\b/);
  if (!match) return null;

  let hour = Number(match[1]);
  const minute = Number(match[2] ?? "0");
  const suffix = match[3] ?? "";
  const period = match[4] ?? "";
  if (hour < 1 || hour > 24 || minute > 59) return null;
  if (suffix === "pm" || period === "de la tarde" || period === "de la noche") {
    if (hour < 12) hour += 12;
  } else if (suffix === "am" && hour === 12) {
    hour = 0;
  }
  if ((period === "de la manana" || period === "de la noche") && hour === 12) hour = 0;
  if (hour > 23) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function timeToMinutes(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = String(value).match(/^(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 24 || minute > 59 || (hour === 24 && minute !== 0)) return null;
  return hour * 60 + minute;
}

export function zonedLocalDateTimeToUtc(date: string, time: string, timeZone: string): Date | null {
  if (!isValidDate(date) || timeToMinutes(time) === null) return null;
  let [year, month, day] = date.split("-").map(Number);
  let [hour, minute] = time.split(":").map(Number);
  if (hour === 24) {
    const next = addCalendarDays(date, 1).split("-").map(Number);
    [year, month, day] = next;
    hour = 0;
  }
  let timestamp = Date.UTC(year, month - 1, day, hour, minute);
  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit",
      day: "2-digit", hour: "2-digit", minute: "2-digit",
    });
    for (let iteration = 0; iteration < 3; iteration++) {
      const parts = Object.fromEntries(formatter.formatToParts(new Date(timestamp))
        .filter((part) => part.type !== "literal")
        .map((part) => [part.type, Number(part.value)]));
      const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
      const desired = Date.UTC(year, month - 1, day, hour, minute);
      const adjustment = desired - represented;
      if (adjustment === 0) break;
      timestamp += adjustment;
    }
    const finalParts = Object.fromEntries(formatter.formatToParts(new Date(timestamp))
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]));
    if (finalParts.year !== year || finalParts.month !== month || finalParts.day !== day ||
        finalParts.hour !== hour || finalParts.minute !== minute) return null;
  } catch {
    return null;
  }
  const result = new Date(timestamp);
  return Number.isNaN(result.getTime()) ? null : result;
}

export type ParsedAvailabilityRequest =
  | { state: "not_booking" }
  | { state: "needs_service" }
  | { state: "needs_date"; service: AvailabilityService }
  | { state: "needs_staff"; service: AvailabilityService; date: string; availableStaff: AvailabilityStaff[] }
  | { state: "ready"; service: AvailabilityService; date: string; requestedTime: string | null; staff: AvailabilityStaff | null };

export function parseAvailabilityRequest(
  message: string,
  options: {
    now: Date;
    timeZone: string;
    services: AvailabilityService[];
    staff: AvailabilityStaff[];
  },
): ParsedAvailabilityRequest {
  const text = normalizeAvailabilityText(message);
  const bookingIntent = /\b(cita|reserv\w*|disponib\w*|hay espacio|tienen espacio|agenda|agendar|turno)\b/.test(text);
  if (!bookingIntent) return { state: "not_booking" };

  const rankedServices = options.services.map((service) => {
    const words = normalizeAvailabilityText(service.name).split(" ").filter((word) => word.length >= 4);
    const fullNameMatch = normalizeAvailabilityText(service.name).length >= 2 &&
      text.includes(normalizeAvailabilityText(service.name));
    const matchedWords = words.filter((word) => text.includes(word)).length;
    const score = fullNameMatch ? 100 + words.length : (words.length ? matchedWords / words.length : 0);
    return { service, score, fullNameMatch };
  }).filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || normalizeAvailabilityText(b.service.name).length - normalizeAvailabilityText(a.service.name).length);
  if (!rankedServices.length) return { state: "needs_service" };
  if (rankedServices.length > 1 && rankedServices[0].score === rankedServices[1].score &&
      !rankedServices[0].fullNameMatch && !rankedServices[1].fullNameMatch) {
    return { state: "needs_service" };
  }

  const service = rankedServices[0].service;
  const date = parseRequestedLocalDate(message, options.now, options.timeZone);
  if (!date) return { state: "needs_date", service };

  const messageWords = new Set(text.split(" "));
  const staffMatches = options.staff.filter((person) => {
    const tokens = normalizeAvailabilityText(person.name).split(" ").filter((word) => word.length >= 3);
    return tokens.some((token) => messageWords.has(token));
  });
  if (staffMatches.length > 1) {
    return { state: "needs_staff", service, date, availableStaff: staffMatches };
  }
  const explicitStaffRequest = /\bcon\s+(?!cualquier\b|quien\b|el que\b|la que\b)[a-z]/.test(text);
  if (explicitStaffRequest && options.staff.length > 0 && staffMatches.length === 0) {
    return { state: "needs_staff", service, date, availableStaff: options.staff };
  }
  return {
    state: "ready",
    service,
    date,
    requestedTime: parseRequestedLocalTime(message),
    staff: staffMatches[0] ?? null,
  };
}

export function computeAvailabilitySlots(input: {
  date: string;
  timeZone: string;
  now: Date;
  hours: AvailabilityHour[];
  serviceDurationMinutes: number;
  staff: AvailabilityStaff[];
  selectedStaffId?: string | null;
  appointments: AvailabilityAppointment[];
  requestedTime?: string | null;
  maxSlots?: number;
}): { closed: boolean; hoursConfigured: boolean; slots: AvailabilitySlot[] } {
  const [year, month, day] = input.date.split("-").map(Number);
  if (!isValidDate(input.date) || !Number.isSafeInteger(input.serviceDurationMinutes) ||
      input.serviceDurationMinutes < 1 || input.serviceDurationMinutes > 1440) {
    return { closed: true, hoursConfigured: false, slots: [] };
  }
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const dayHours = input.hours.find((row) => row.day_of_week === dayOfWeek);
  if (!dayHours) return { closed: true, hoursConfigured: false, slots: [] };
  const opening = timeToMinutes(dayHours.opens_at ?? dayHours.opening_time);
  const closing = timeToMinutes(dayHours.closes_at ?? dayHours.closing_time);
  const isClosed = dayHours.closed ?? (dayHours.is_open === false);
  if (isClosed || opening === null || closing === null || closing <= opening) {
    return { closed: true, hoursConfigured: true, slots: [] };
  }

  const resources: Array<AvailabilityStaff | null> = input.staff.length
    ? (input.selectedStaffId
      ? input.staff.filter((person) => person.id === input.selectedStaffId)
      : input.staff)
    : [null];
  if (!resources.length) return { closed: false, hoursConfigured: true, slots: [] };

  const candidateTimes: number[] = [];
  if (input.requestedTime) {
    const requested = timeToMinutes(input.requestedTime);
    if (requested !== null) candidateTimes.push(requested);
  } else {
    for (let candidate = opening; candidate + input.serviceDurationMinutes <= closing; candidate += 15) {
      candidateTimes.push(candidate);
    }
  }

  const slots: AvailabilitySlot[] = [];
  for (const candidate of candidateTimes) {
    if (candidate < opening || candidate + input.serviceDurationMinutes > closing) continue;
    const time = `${String(Math.floor(candidate / 60)).padStart(2, "0")}:${String(candidate % 60).padStart(2, "0")}`;
    const start = zonedLocalDateTimeToUtc(input.date, time, input.timeZone);
    const endTime = `${String(Math.floor((candidate + input.serviceDurationMinutes) / 60)).padStart(2, "0")}:${String((candidate + input.serviceDurationMinutes) % 60).padStart(2, "0")}`;
    const end = zonedLocalDateTimeToUtc(input.date, endTime, input.timeZone);
    if (!start || !end || end <= start || start.getTime() <= input.now.getTime()) continue;

    const freeStaff = resources.filter((person) => {
      const resourceAppointments = input.appointments.filter((appointment) =>
        appointment.status !== "cancelled" && appointment.status !== "no_show" &&
        (person ? appointment.staff_id === person.id : appointment.staff_id === null)
      );
      return !resourceAppointments.some((appointment) => {
        const busyStart = Date.parse(appointment.starts_at);
        const busyEnd = Date.parse(appointment.ends_at);
        return Number.isFinite(busyStart) && Number.isFinite(busyEnd) &&
          start.getTime() < busyEnd && busyStart < end.getTime();
      });
    });
    if (freeStaff.length) {
      slots.push({ time, staffNames: freeStaff.map((person) => person?.name ?? "Sin profesional asignado") });
    }
    if (input.requestedTime && slots.length) break;
    if (!input.requestedTime && slots.length >= (input.maxSlots ?? 5)) break;
  }

  return { closed: false, hoursConfigured: true, slots };
}

export function formatAvailabilityReply(input: {
  serviceName: string;
  date: string;
  slots: AvailabilitySlot[];
  requestedTime: string | null;
  timeZone: string;
  staffWasRequested: boolean;
}): string {
  const dateLabel = new Intl.DateTimeFormat("es-CO", {
    timeZone: "UTC", day: "numeric", month: "long", year: "numeric",
  }).format(new Date(`${input.date}T12:00:00Z`));

  if (!input.slots.length) {
    return input.requestedTime
      ? `Al consultar la agenda, no aparece libre la hora ${input.requestedTime} para ${input.serviceName} el ${dateLabel}. No he creado ni apartado ninguna cita. ¿Te sirve revisar otro horario o día?`
      : `No encuentro horarios libres para ${input.serviceName} el ${dateLabel}. No he creado ni apartado ninguna cita. ¿Quieres revisar otro día?`;
  }

  const options = input.slots.map((slot) => {
    const staff = input.staffWasRequested ? "" : (slot.staffNames.length ? ` (${slot.staffNames.slice(0, 3).join(", ")})` : "");
    return `${slot.time}${staff}`;
  }).join(", ");
  const requestedAvailable = Boolean(input.requestedTime && input.slots.some((slot) => slot.time === input.requestedTime));
  if (requestedAvailable) {
    const slot = input.slots[0];
    const person = slot.staffNames[0] ? ` con ${slot.staffNames[0]}` : "";
    return `Al consultar la agenda, ${input.requestedTime} aparece libre para ${input.serviceName} el ${dateLabel}${person}. Esta consulta no aparta el horario: la cita solo queda confirmada al completar el proceso de reserva del negocio.`;
  }
  return `Al consultar la agenda, estos horarios aparecen libres para ${input.serviceName} el ${dateLabel}: ${options}. Son horarios sujetos a confirmación al completar la reserva; todavía no hay ninguna cita apartada.`;
}


export type AvailabilityConversationMessage = { direction: string; body: string };

export function buildAvailabilityConversationText(
  recentMessages: AvailabilityConversationMessage[],
  currentMessage: string,
): string {
  const history = recentMessages.map((message) => ({
    direction: message.direction,
    body: String(message.body ?? ""),
  }));

  // The inbound message that triggered this reply is already stored before
  // aiReply runs. Remove that one copy so it is not repeated in the context.
  const last = history[history.length - 1];
  if (
    last?.direction === "inbound" &&
    normalizeAvailabilityText(last.body) === normalizeAvailabilityText(currentMessage)
  ) {
    history.pop();
  }

  let assistantIndex = -1;
  for (let index = history.length - 1; index >= 0; index--) {
    if (history[index].direction === "outbound") {
      assistantIndex = index;
      break;
    }
  }
  if (assistantIndex < 0) return currentMessage;

  const assistantPrompt = normalizeAvailabilityText(history[assistantIndex].body);
  const awaitingService =
    /\b(que servicio|cual servicio|que tipo de servicio)\b/.test(assistantPrompt);
  const awaitingDate =
    /\b(que dia|que fecha|cuando te gustaria|cuando deseas venir|que dia te gustaria venir)\b/.test(assistantPrompt);
  const awaitingStaff =
    /\b(con que profesional|que profesional|cual profesional|elige un profesional|selecciona un profesional)\b/.test(assistantPrompt);

  if (!awaitingService && !awaitingDate && !awaitingStaff) return currentMessage;

  // Only carry forward the most recent customer message immediately before
  // the assistant's unanswered follow-up; do not blend older unrelated topics.
  for (let index = assistantIndex - 1; index >= 0; index--) {
    const message = history[index];
    if (message.direction !== "inbound" || !message.body.trim()) continue;
    return `${message.body.trim()} ${currentMessage.trim()}`.trim();
  }

  return currentMessage;
}
