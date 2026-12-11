export const calendarTypes = ["invitation.received", "event.created", "event.updated", "event.cancelled", "event.rsvp_changed"] as const;
const rsvpStatuses = ["accepted", "tentative", "declined"] as const;
export type CalendarType = typeof calendarTypes[number];
export type Rsvp = typeof rsvpStatuses[number];
export interface EventRef { calendarId: string; eventId: string }
export type EventTime = ({ date: string } | { dateTime: string }) & { timeZone?: string };
export type ResponseStatus = Rsvp | "needsAction";
export interface Person { email?: string; displayName?: string; self?: true }
export interface CalendarEvent {
  ref: EventRef;
  status: "confirmed" | "tentative" | "cancelled";
  version?: string;
  title?: string;
  start?: EventTime;
  end?: EventTime;
  location?: string;
  myResponse?: ResponseStatus;
  recurringEventId?: string;
  originalStartTime?: EventTime;
  organizer?: Person;
  /** Guests Google lists on the linked calendar's copy, excluding rooms and other resources. */
  attendeeCount?: number;
}
export interface Attendee {
  email: string; displayName?: string; responseStatus: ResponseStatus;
  /** The note the attendee sent with the response. */
  comment?: string;
  optional?: true; self?: true; resource?: true; organizer?: true;
}
export interface ConferenceEntryPoint { type: string; uri: string; label?: string }
export interface Attachment { fileUrl: string; title?: string; mimeType?: string }
/** The full event Google reports when it is read. Cancelled events carry only the snapshot fields. */
export interface EventDetails extends CalendarEvent {
  creator?: Person;
  attendees?: Attendee[];
  /** Google left out other guests, for example because the organizer hides the guest list. */
  attendeesOmitted?: true;
  description?: string;
  htmlLink?: string;
  hangoutLink?: string;
  conference?: { name?: string; entryPoints: ConferenceEntryPoint[] };
  attachments?: Attachment[];
  /** Google's event type, such as `default`, `focusTime`, `outOfOffice` or `workingLocation`. */
  eventType?: string;
  transparency?: "opaque" | "transparent";
  /**
   * Google's RRULE, EXRULE, RDATE and EXDATE lines, unchanged. Only a recurring series read by its own ID has them;
   * instances and single events do not. Notifications never carry them.
   */
  recurrence?: string[];
}
interface Delivery {
  schemaVersion: 1;
  notificationId: string;
  cursor: string;
  connectionId: string;
  observedAt: string;
  changedFields: string[];
}
export type CalendarNotification<T extends CalendarType = CalendarType> = Delivery & {
  type: T; ref: EventRef; event: CalendarEvent; reason?: "provider_cancelled_or_removed";
  /** `this_consumer` when Google reports exactly the revision this consumer's confirmed write produced. */
  origin: "this_consumer" | "other";
};
export type ProviderGap = Delivery & { type: "connection.gap"; reason: "provider_cursor_expired" };
export interface Room {
  email: string;
  name: string;
  buildingId?: string;
  floorName?: string;
  capacity?: number;
  resourceType?: string;
  category?: string;
  features: string[];
}
export interface Building { id: string; name: string; floorNames: string[] }
export interface FreeBusyQuery { timeMin: string; timeMax: string; calendars: string[] }
export interface BusyPeriod { start: string; end: string }
export interface FreeBusyError { domain: string; reason: string }
export interface CalendarBusy { busy: BusyPeriod[]; errors?: FreeBusyError[] }
export interface FreeBusyResult { timeMin: string; timeMax: string; calendars: Record<string, CalendarBusy> }
export type Notification = CalendarNotification | ProviderGap;

const retryableCodes = new Set([
  "NETWORK_ERROR", "NETWORK_TIMEOUT", "PROVIDER_UNAVAILABLE", "INTERNAL", "RATE_LIMITED", "SYNC_PENDING", "CONNECTION_BUSY",
]);

/**
 * Whether the same call can succeed later. Wait `retryAfter` seconds when it is set, otherwise back off exponentially.
 * Repeated writes stay safe: a create with the same idempotency key, an update or cancellation with the same `ifMatch`.
 * `OUTCOME_UNKNOWN` is not retryable as is: repeat a create with the same key, and read the event before other writes.
 */
export function isRetryable(error: unknown): boolean {
  return error instanceof CalendarError && retryableCodes.has(error.code);
}

export class CalendarError extends Error {
  constructor(readonly code: string, readonly status?: number, readonly requestId?: string, readonly retryAfter?: number,
    /** Google OAuth scopes the connection must be reauthorized with, reported with `INSUFFICIENT_SCOPE`. */
    readonly missingScopes?: string[]) {
    super(code);
    this.name = "CalendarError";
  }
}

export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const credentialPattern = /^[A-Za-z0-9_-]{43}$/;
export const calendarPattern = /^(?!\.{1,2}$)[A-Za-z0-9_@.+#-]{1,512}$/;
export const eventPattern = /^[A-Za-z0-9_-]{1,1024}$/;
const version = /^"[\x21\x23-\x7e]{1,256}"$/;
const cursor = /^[1-9]\d{0,18}\.[A-Za-z0-9_-]{43}$/;
const date = /^\d{4}-\d{2}-\d{2}$/;
const dateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
export const scopePattern = /^https:\/\/www\.googleapis\.com\/auth\/[a-z.]{1,128}$/;
const fields = ["status", "title", "start", "end", "location", "myResponse", "recurringEventId", "originalStartTime"];

export function requireValid(condition: unknown, code = "INVALID_RESPONSE"): asserts condition {
  if (!condition) throw new CalendarError(code);
}

export function object(value: unknown): Record<string, unknown> {
  requireValid(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

export const matches = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && pattern.test(value) && !value.endsWith("\n") && !value.endsWith("\r");

function validDate(value: string) {
  const parsed = new Date(value);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === value;
}

function validDateTime(value: unknown): value is string {
  return matches(value, dateTime) && validDate(value.slice(0, 10)) && Number.isFinite(Date.parse(value));
}

function checkTime(value: unknown) {
  const item = object(value);
  requireValid((matches(item.date, date) && validDate(item.date) && item.dateTime === undefined) ||
    (validDateTime(item.dateTime) && item.date === undefined));
  requireValid(item.timeZone === undefined ||
    (typeof item.timeZone === "string" && item.timeZone.length >= 1 && item.timeZone.length <= 128));
}

const responseStatuses = ["needsAction", ...rsvpStatuses];
const optionalTrue = (value: unknown) => value === undefined || value === true;
const optionalString = (value: unknown, max: number) =>
  value === undefined || (typeof value === "string" && value.length >= 1 && value.length <= max);

function checkPerson(value: unknown) {
  const person = object(value);
  requireValid(optionalString(person.email, 512) && optionalString(person.displayName, 8192) && optionalTrue(person.self));
}

function checkRef(value: unknown): asserts value is EventRef {
  const ref = object(value);
  requireValid(matches(ref.calendarId, calendarPattern) && matches(ref.eventId, eventPattern));
}

export function decodeEvent(value: unknown): CalendarEvent {
  const item = object(value);
  checkRef(item.ref);
  requireValid(item.status === "confirmed" || item.status === "tentative" || item.status === "cancelled");
  requireValid(item.version === undefined || matches(item.version, version));
  for (const field of ["title", "location"]) {
    requireValid(item[field] === undefined || (typeof item[field] === "string" && item[field].length <= 8192));
  }
  for (const field of ["start", "end", "originalStartTime"]) {
    if (item[field] !== undefined) checkTime(item[field]);
  }
  requireValid(item.myResponse === undefined || item.myResponse === "needsAction" ||
    rsvpStatuses.includes(item.myResponse as Rsvp));
  requireValid(item.recurringEventId === undefined || matches(item.recurringEventId, eventPattern));
  if (item.organizer !== undefined) checkPerson(item.organizer);
  requireValid(item.attendeeCount === undefined ||
    (Number.isSafeInteger(item.attendeeCount) && (item.attendeeCount as number) >= 0));
  return item as unknown as CalendarEvent;
}

export function decodeEventDetails(value: unknown): EventDetails {
  const item = object(decodeEvent(value));
  if (item.creator !== undefined) checkPerson(item.creator);
  requireValid(item.attendees === undefined || (Array.isArray(item.attendees) && item.attendees.every(entry => {
    const attendee = object(entry);
    return optionalString(attendee.email, 512) && attendee.email !== undefined &&
      responseStatuses.includes(attendee.responseStatus as string) && optionalString(attendee.displayName, 8192) &&
      optionalString(attendee.comment, 8192) &&
      ["optional", "self", "resource", "organizer"].every(flag => optionalTrue(attendee[flag]));
  })));
  requireValid(optionalTrue(item.attendeesOmitted) && (item.description === undefined || typeof item.description === "string") &&
    ["htmlLink", "hangoutLink"].every(field => optionalString(item[field], 4096)) &&
    optionalString(item.eventType, 64) &&
    (item.transparency === undefined || item.transparency === "opaque" || item.transparency === "transparent"));
  if (item.conference !== undefined) {
    const conference = object(item.conference);
    requireValid(optionalString(conference.name, 8192) && Array.isArray(conference.entryPoints) &&
      conference.entryPoints.every(entry => {
        const point = object(entry);
        return requiredText(point.type, 64) && requiredText(point.uri, 4096) && optionalString(point.label, 8192);
      }));
  }
  requireValid(item.attachments === undefined || (Array.isArray(item.attachments) && item.attachments.every(entry => {
    const attachment = object(entry);
    return requiredText(attachment.fileUrl, 4096) && optionalString(attachment.title, 8192) &&
      optionalString(attachment.mimeType, 255);
  })));
  requireValid(item.recurrence === undefined || (Array.isArray(item.recurrence) && item.recurrence.length >= 1 &&
    item.recurrence.length <= 1000 && item.recurrence.every(line => requiredText(line, 8192)) &&
    item.recurringEventId === undefined));
  return item as unknown as EventDetails;
}

const requiredText = (value: unknown, max: number) => typeof value === "string" && value.length >= 1 && value.length <= max;
const optionalText = (value: unknown, max: number) => value === undefined || requiredText(value, max);

export function decodeRoom(value: unknown): Room {
  const item = object(value);
  requireValid(matches(item.email, calendarPattern) && requiredText(item.name, 8192) &&
    ["buildingId", "floorName", "resourceType", "category"].every(field => optionalText(item[field], 8192)) &&
    (item.capacity === undefined || (Number.isSafeInteger(item.capacity) && (item.capacity as number) >= 0)) &&
    Array.isArray(item.features) && item.features.every(feature => typeof feature === "string" && feature.length <= 8192));
  return item as unknown as Room;
}

export function decodeBuilding(value: unknown): Building {
  const item = object(value);
  requireValid(requiredText(item.id, 1024) && requiredText(item.name, 8192) && Array.isArray(item.floorNames) &&
    item.floorNames.every(floor => typeof floor === "string" && floor.length <= 8192));
  return item as unknown as Building;
}

export function decodeFreeBusy(value: unknown): FreeBusyResult {
  const item = object(value);
  requireValid(validDateTime(item.timeMin) && validDateTime(item.timeMax));
  for (const [id, entry] of Object.entries(object(item.calendars))) {
    const calendar = object(entry);
    requireValid(requiredText(id, 1024) && Array.isArray(calendar.busy) &&
      calendar.busy.every(period => validDateTime(object(period).start) && validDateTime(object(period).end)) &&
      (calendar.errors === undefined || (Array.isArray(calendar.errors) && calendar.errors.every(error =>
        requiredText(object(error).domain, 128) && requiredText(object(error).reason, 128)))));
  }
  return item as unknown as FreeBusyResult;
}

export function decodeNotification(value: unknown, connectionId?: string): Notification {
  const item = object(value);
  requireValid(item.schemaVersion === 1 && matches(item.connectionId, uuid) &&
    (connectionId === undefined || connectionId === item.connectionId));
  requireValid(matches(item.cursor, cursor) && item.notificationId === item.connectionId + ":" + item.cursor.split(".")[0] &&
    validDateTime(item.observedAt));
  requireValid(Array.isArray(item.changedFields) && item.changedFields.every(field => fields.includes(field)) &&
    new Set(item.changedFields).size === item.changedFields.length);
  if (item.type === "connection.gap") {
    requireValid(item.reason === "provider_cursor_expired" && item.ref === undefined && item.event === undefined &&
      item.origin === undefined && item.changedFields.length === 0);
  } else {
    requireValid(calendarTypes.includes(item.type as CalendarType) && item.changedFields.length > 0);
    checkRef(item.ref);
    const event = decodeEvent(item.event);
    requireValid(event.ref.calendarId === item.ref.calendarId && event.ref.eventId === item.ref.eventId);
    requireValid(item.type === "event.cancelled" ? item.reason === "provider_cancelled_or_removed" &&
      event.status === "cancelled" : item.reason === undefined && event.status !== "cancelled");
    requireValid(item.origin === "this_consumer" || item.origin === "other");
  }
  return item as unknown as Notification;
}

export function validateRsvp(ref: EventRef, status: Rsvp, ifMatch?: string, comment?: string) {
  requireValid(ref && matches(ref.calendarId, calendarPattern) && matches(ref.eventId, eventPattern) &&
    rsvpStatuses.includes(status) && (ifMatch === undefined || matches(ifMatch, version)) &&
    (comment === undefined || (typeof comment === "string" && comment.length <= 1024)), "INVALID_ARGUMENT");
}

export function validateManagement(ref: EventRef, ifMatch: unknown) {
  requireValid(ref && matches(ref.calendarId, calendarPattern) && matches(ref.eventId, eventPattern) &&
    matches(ifMatch, version), "INVALID_ARGUMENT");
}

export function validatedUrl(value: string, originOnly = false) {
  try {
    requireValid(typeof value === "string" && value.length <= 8192 && /^https?:\/\//.test(value) && !/[\s\\\x00-\x1f\x7f]/.test(value));
    const url = new URL(value);
    requireValid(!url.username && !url.password && !url.hash &&
      (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))));
    requireValid(!originOnly || (url.pathname === "/" && !url.search));
    return url;
  } catch {
    throw new CalendarError(originOnly ? "INVALID_ARGUMENT" : "INVALID_RESPONSE");
  }
}
