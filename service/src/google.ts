import { ApiError, calendarId, callbackPath, digest, eventId, record, retryAfter, text, webhookPath } from "./core.js";
import type { Settings } from "./core.js";

const requiredScopes = [
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events.owned",
];
/** Scopes the consent screen lets the user decline without failing the connection. */
export const optionalScopes = {
  freebusy: "https://www.googleapis.com/auth/calendar.freebusy",
  rooms: "https://www.googleapis.com/auth/admin.directory.resource.calendar.readonly",
} as const;
export type Feature = keyof typeof optionalScopes;
const scopes = [...requiredScopes, ...Object.values(optionalScopes)];
export const watchTtl = 86400;
export const responses = ["accepted", "tentative", "declined"] as const;
export type Rsvp = typeof responses[number];
export type CreateEvent = { title: string; start: string; end: string; showAs: "busy" | "free";
  invitation?: { guests: string[]; notify: boolean }; rooms?: string[];
  description?: string; location?: string; conference?: "meet" };
export type UpdateEvent = { title?: string; time?: { start: string; end: string }; description?: string;
  location?: string; guests?: { add: string[]; remove: string[] } };
type ResponseStatus = Rsvp | "needsAction";
export type EventTime = { date: string; timeZone?: string } | { dateTime: string; timeZone?: string };
export interface EventRef { calendarId: string; eventId: string }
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
  /** Guests Google lists on this copy, excluding rooms and other resources. */
  attendeeCount?: number;
}
export interface Attendee {
  email: string; displayName?: string; responseStatus: ResponseStatus; comment?: string;
  optional?: true; self?: true; resource?: true; organizer?: true;
}
export interface EntryPoint { type: string; uri: string; label?: string }
export interface Attachment { fileUrl: string; title?: string; mimeType?: string }
/** The full event Google reports on request. It is never stored. */
export interface EventDetails extends CalendarEvent {
  creator?: Person;
  attendees?: Attendee[];
  attendeesOmitted?: true;
  description?: string;
  htmlLink?: string;
  hangoutLink?: string;
  conference?: { name?: string; entryPoints: EntryPoint[] };
  attachments?: Attachment[];
  eventType?: string;
  transparency?: "opaque" | "transparent";
  /** The series' RRULE, EXRULE, RDATE and EXDATE lines as Google reports them. Only a recurring series has them. */
  recurrence?: string[];
}
export type EventsQuery = { timeMin: string; timeMax: string; q?: string; pageCursor?: string; limit: number };
export type InstancesQuery = { timeMin?: string; timeMax?: string; pageCursor?: string; limit: number };
export type GoogleWrite = { event: CalendarEvent; googleConfirmedAt?: number };
export type FreeBusyQuery = { timeMin: string; timeMax: string; calendars: string[] };
export interface Room {
  email: string; name: string; buildingId?: string; floorName?: string; capacity?: number;
  resourceType?: string; category?: string; features: string[];
}
export interface Building { id: string; name: string; floorNames: string[] }
type BusyCalendar = { busy: { start: string; end: string }[]; errors?: { domain: string; reason: string }[] };
type EventCopy = { event: CalendarEvent; iCalUid?: string };
const copyFields = "id,iCalUID,status,summary,start,end";
export interface Observed {
  event: CalendarEvent;
  pending: boolean;
  /** Google's last-modified time of this copy, kept for delivery tracing only. */
  updatedAt?: string;
}
export const eventTypes = ["invitation.received", "event.created", "event.updated", "event.cancelled", "event.rsvp_changed"] as const;
type EventType = typeof eventTypes[number];
export type Payload = {
  type: EventType; ref: EventRef; event: CalendarEvent; changedFields: string[];
  reason?: "provider_cancelled_or_removed";
} | { type: "connection.gap"; reason: "provider_cursor_expired"; changedFields: [] };

export class GoogleError extends Error {
  constructor(readonly status: number, readonly reason?: string, readonly retry?: number) {
    super("Calendar provider request failed");
  }
}

export function providerError(error: GoogleError) {
  if (error.status === 404 || error.status === 410) return new ApiError("NOT_FOUND");
  if (error.status === 412) return new ApiError("VERSION_CONFLICT");
  if (error.status === 429 || ["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"].includes(error.reason ?? "")) {
    return new ApiError("RATE_LIMITED", error.retry ?? 5);
  }
  if (error.status === 403) return new ApiError("FORBIDDEN");
  return new ApiError("PROVIDER_UNAVAILABLE", error.retry ?? 5);
}

const malformed = () => new GoogleError(502);
const encoded = (value: string) => encodeURIComponent(value);
const date = /^\d{4}-\d{2}-\d{2}$/;
const dateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const version = /^"[\x21\x23-\x7e]{1,256}"$/;
const validICalUid = (value: unknown): value is string => text(value, 1024) && !/[\x00-\x20\x7f]/.test(value);

function eventCopy(calendar: string, value: unknown): EventCopy {
  const copy = record(value);
  if (!copy || (copy.iCalUID !== undefined && !validICalUid(copy.iCalUID))) throw malformed();
  return { event: observe(calendar, copy).event, iCalUid: copy.iCalUID };
}

export function validVersion(value: unknown): value is string {
  return typeof value === "string" && value.endsWith('"') && version.test(value);
}

function validDate(value: string) {
  const parsed = new Date(value);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === value;
}

function writeTime(value: unknown) {
  if (!text(value, 29) || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,3})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/.test(value) ||
      /[\r\n]/.test(value) || !validDate(value.slice(0, 10))) throw new ApiError("INVALID_ARGUMENT");
  const utc = new Date(value).toISOString();
  if (utc.length !== 24 || utc.startsWith("0000")) throw new ApiError("INVALID_ARGUMENT");
  return utc;
}

function writeTitle(title: unknown) {
  if (!text(title, 512) || !title.trim() || !title.isWellFormed() || /[\x00-\x1f\x7f]/.test(title)) {
    throw new ApiError("INVALID_ARGUMENT");
  }
  return title;
}

/** Free text: well-formed, without control characters other than tab and line breaks where `multiline`. */
function writeText(value: unknown, max: number, multiline: boolean) {
  if (typeof value !== "string" || value.length > max || !value.isWellFormed() ||
      (multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/).test(value)) {
    throw new ApiError("INVALID_ARGUMENT");
  }
  return value;
}

/** Description and location of a create or update. On create an empty value is the same as none. */
function writeDetails(input: Record<string, unknown>, omitEmpty: boolean) {
  const result: { description?: string; location?: string } = {};
  if (input.description !== undefined) result.description = writeText(input.description, 8192, true);
  if (input.location !== undefined) result.location = writeText(input.location, 1024, false);
  if (omitEmpty) {
    if (result.description === "") delete result.description;
    if (result.location === "") delete result.location;
  }
  return result;
}

const roomEmail = (email: string) => email.toLowerCase().endsWith("@resource.calendar.google.com");

/** A comment sent with an RSVP. */
export function rsvpComment(value: unknown) {
  return value === undefined ? undefined : writeText(value, 1024, true);
}

function writeRange(input: Record<string, unknown>) {
  const start = writeTime(input.start);
  const end = writeTime(input.end);
  if (end <= start) throw new ApiError("INVALID_ARGUMENT");
  return { start, end };
}

export function createInput(input: Record<string, unknown>): CreateEvent {
  const { showAs = "busy" } = input;
  if (showAs !== "busy" && showAs !== "free") throw new ApiError("INVALID_ARGUMENT");
  const notify = guestNotification(input.notifyGuests);
  const guests = guestEmails(input.guests);
  if (guests.length && notify === undefined) throw new ApiError("INVALID_ARGUMENT");
  const rooms = guestEmails(input.rooms, 4);
  if (rooms.some(room => !roomEmail(room)) || guests.some(roomEmail)) throw new ApiError("INVALID_ARGUMENT");
  if (input.conference !== undefined && input.conference !== "meet") throw new ApiError("INVALID_ARGUMENT");
  // Optional fields join the fingerprint only when set, which preserves the fingerprint of earlier creates.
  return { title: writeTitle(input.title), ...writeRange(input), showAs,
    ...(guests.length && notify !== undefined ? { invitation: { guests, notify } } : {}),
    ...(rooms.length ? { rooms } : {}), ...writeDetails(input, true),
    ...(input.conference === "meet" ? { conference: "meet" as const } : {}) };
}

export function freeBusyInput(input: Record<string, unknown>): FreeBusyQuery {
  const { start, end } = writeRange({ start: input.timeMin, end: input.timeMax });
  const { calendars } = input;
  if (!Array.isArray(calendars) || !calendars.length || calendars.length > 50 ||
      calendars.some(id => typeof id !== "string" || /[\x00-\x20\x7f]/.test(id) || !calendarId.test(id)) ||
      new Set(calendars).size !== calendars.length) throw new ApiError("INVALID_ARGUMENT");
  return { timeMin: start, timeMax: end, calendars };
}

function guestEmails(value: unknown, max = 12) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw new ApiError("INVALID_ARGUMENT");
  const seen = new Set<string>();
  return value.map(address => {
    if (!text(address, 254) || /\s/.test(address)) throw new ApiError("INVALID_ARGUMENT");
    const [local, domain, extra] = address.split("@");
    if (!local || local.length > 64 || !/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i.test(local) ||
        !domain || extra !== undefined || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(domain)) {
      throw new ApiError("INVALID_ARGUMENT");
    }
    const normalized = local + "@" + domain.toLowerCase();
    const key = normalized.toLowerCase();
    if (seen.has(key)) throw new ApiError("INVALID_ARGUMENT");
    seen.add(key);
    return normalized;
  }).sort();
}

export function guestNotification(value: unknown) {
  if (value !== undefined && typeof value !== "boolean") throw new ApiError("INVALID_ARGUMENT");
  return value;
}

export function updateInput(input: Record<string, unknown>): UpdateEvent {
  const add = guestEmails(input.addGuests);
  const remove = guestEmails(input.removeGuests);
  const removed = new Set(remove.map(email => email.toLowerCase()));
  if ([...add, ...remove].some(roomEmail) || add.some(email => removed.has(email.toLowerCase()))) {
    throw new ApiError("INVALID_ARGUMENT");
  }
  const result: UpdateEvent = {
    ...(input.title === undefined ? {} : { title: writeTitle(input.title) }),
    ...(input.start === undefined && input.end === undefined ? {} : { time: writeRange(input) }),
    ...writeDetails(input, false),
    ...(add.length || remove.length ? { guests: { add, remove } } : {}),
  };
  if (!Object.keys(result).length) throw new ApiError("INVALID_ARGUMENT");
  return result;
}

function eventTime(value: unknown): EventTime | undefined {
  if (value === undefined) return undefined;
  const input = record(value);
  if (!input) throw malformed();
  const timeZone = text(input.timeZone, 128) ? { timeZone: input.timeZone } : {};
  if (text(input.date, 10) && date.test(input.date) && validDate(input.date)) {
    return { date: input.date, ...timeZone };
  }
  if (text(input.dateTime, 64) && dateTime.test(input.dateTime) && validDate(input.dateTime.slice(0, 10)) &&
      Number.isFinite(Date.parse(input.dateTime))) {
    return { dateTime: input.dateTime, ...timeZone };
  }
  throw malformed();
}

const clean = (value: string, max: number) => value.slice(0, max).toWellFormed().replaceAll("\0", "\ufffd");
const cleanText = (value: string) => clean(value, 8192);

function selfAttendee(input: Record<string, unknown>) {
  if (input.attendees === undefined) return undefined;
  if (!Array.isArray(input.attendees)) throw malformed();
  const matches = input.attendees.map(record).filter(item => item?.self === true);
  return matches.length === 1 ? matches[0] : undefined;
}

export function observe(calendar: string, value: unknown): Observed {
  const input = record(value);
  if (!input || !text(input.id, 1024) || !eventId.test(input.id)) throw malformed();
  const status = input.status ?? "confirmed";
  if (status !== "confirmed" && status !== "tentative" && status !== "cancelled") throw malformed();
  const event: CalendarEvent = { ref: { calendarId: calendar, eventId: input.id }, status };
  if (text(input.recurringEventId, 1024) && eventId.test(input.recurringEventId)) event.recurringEventId = input.recurringEventId;
  const original = eventTime(input.originalStartTime);
  if (original) event.originalStartTime = original;
  const updatedAt = typeof input.updated === "string" && input.updated.length <= 64 &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(input.updated) &&
    Number.isFinite(Date.parse(input.updated)) ? input.updated : undefined;
  const stamp = updatedAt ? { updatedAt } : {};
  if (status === "cancelled") return { event, pending: false, ...stamp };

  if (validVersion(input.etag)) event.version = input.etag;
  if (typeof input.summary === "string") event.title = cleanText(input.summary);
  if (typeof input.location === "string") event.location = cleanText(input.location);
  const start = eventTime(input.start);
  const end = eventTime(input.end);
  if (start) event.start = start;
  if (end) event.end = end;
  const self = selfAttendee(input);
  const reply = self?.responseStatus;
  if (responseStatus(reply)) event.myResponse = reply;
  const organizer = person(input.organizer);
  if (organizer) event.organizer = organizer;
  event.attendeeCount = Array.isArray(input.attendees)
    ? input.attendees.filter(value => record(value)?.resource !== true).length : 0;
  return {
    event,
    pending: event.myResponse === "needsAction" && self?.organizer !== true && record(input.organizer)?.self !== true,
    ...stamp,
  };
}

const responseStatus = (value: unknown): value is ResponseStatus =>
  value === "accepted" || value === "tentative" || value === "declined" || value === "needsAction";
const email = (value: unknown): value is string => text(value, 512) && !/[\x00-\x20\x7f]/.test(value);
const link = (value: unknown): value is string =>
  text(value, 4096) && /^https:\/\/[^\s\x00-\x1f\x7f]+$/.test(value);

function person(value: unknown): Person | undefined {
  const input = record(value);
  if (!input) return undefined;
  const result: Person = {};
  if (email(input.email)) result.email = input.email;
  if (text(input.displayName, 1024)) result.displayName = cleanText(input.displayName);
  if (input.self === true) result.self = true;
  return Object.keys(result).length ? result : undefined;
}

function attendee(value: unknown): Attendee | undefined {
  const input = record(value);
  if (!input || !email(input.email)) return undefined;
  const result: Attendee = { email: input.email,
    responseStatus: responseStatus(input.responseStatus) ? input.responseStatus : "needsAction" };
  if (text(input.displayName, 1024)) result.displayName = cleanText(input.displayName);
  if (text(input.comment, 8192)) result.comment = cleanText(input.comment);
  for (const flag of ["optional", "self", "resource", "organizer"] as const) {
    if (input[flag] === true) result[flag] = true;
  }
  return result;
}

function conference(value: unknown) {
  const input = record(value);
  if (!input || !Array.isArray(input.entryPoints)) return undefined;
  const entryPoints = input.entryPoints.slice(0, 50).flatMap((item): EntryPoint[] => {
    const entry = record(item);
    if (!entry || !text(entry.entryPointType, 64) || !text(entry.uri, 4096) ||
        !/^[a-z][a-z0-9+.-]*:[^\s\x00-\x1f\x7f]+$/i.test(entry.uri)) return [];
    return [{ type: entry.entryPointType, uri: entry.uri,
      ...(text(entry.label, 1024) ? { label: cleanText(entry.label) } : {}) }];
  });
  const name = record(input.conferenceSolution)?.name;
  return { ...(text(name, 1024) ? { name: cleanText(name) } : {}), entryPoints };
}

/** Requested from Google for reads that return the full event. */
const detailFields = "id,status,etag,summary,location,start,end,recurringEventId,originalStartTime,organizer," +
  "creator,attendees(email,displayName,responseStatus,comment,optional,self,resource,organizer),attendeesOmitted," +
  "description,htmlLink,hangoutLink,conferenceData(conferenceSolution(name),entryPoints(entryPointType,uri,label))," +
  "attachments(fileUrl,title,mimeType),eventType,transparency,recurrence";
const recurrenceLine = /^(?:RRULE|EXRULE|RDATE|EXDATE)[:;][\x20-\x7e]+$/;

/** Google's recurrence lines of a series, passed through unchanged. Anything else is a malformed provider response. */
function recurrence(value: unknown) {
  if (!Array.isArray(value) || value.length > 1000 ||
      !value.every(line => typeof line === "string" && line.length <= 8192 && recurrenceLine.test(line))) throw malformed();
  return value.length ? [...value as string[]] : undefined;
}

export function details(calendar: string, value: unknown): EventDetails {
  const { event } = observe(calendar, value);
  if (event.status === "cancelled") return event;
  const input = record(value)!;
  const result: EventDetails = { ...event };
  const creator = person(input.creator);
  if (creator) result.creator = creator;
  result.attendees = (Array.isArray(input.attendees) ? input.attendees : [])
    .flatMap(item => attendee(item) ?? []);
  if (input.attendeesOmitted === true) result.attendeesOmitted = true;
  if (typeof input.description === "string") result.description = clean(input.description, 65_536);
  if (link(input.htmlLink)) result.htmlLink = input.htmlLink;
  if (link(input.hangoutLink)) result.hangoutLink = input.hangoutLink;
  const meeting = conference(input.conferenceData);
  if (meeting) result.conference = meeting;
  result.attachments = (Array.isArray(input.attachments) ? input.attachments.slice(0, 100) : []).flatMap(item => {
    const file = record(item);
    if (!file || !link(file.fileUrl)) return [];
    return [{ fileUrl: file.fileUrl, ...(text(file.title, 1024) ? { title: cleanText(file.title) } : {}),
      ...(text(file.mimeType, 255) && /^[\x21-\x7e]+$/.test(file.mimeType) ? { mimeType: file.mimeType } : {}) }];
  });
  result.eventType = text(input.eventType, 64) && /^[A-Za-z]+$/.test(input.eventType) ? input.eventType : "default";
  result.transparency = input.transparency === "transparent" ? "transparent" : "opaque";
  if (input.recurrence !== undefined && event.recurringEventId === undefined) {
    const rules = recurrence(input.recurrence);
    if (rules) result.recurrence = rules;
  }
  return result;
}

const validCursor = (value: unknown): value is string | undefined => value === undefined || (text(value, 4096) && /^[\x21-\x7e]+$/.test(value));

export function eventsQuery(input: { timeMin: unknown; timeMax: unknown; q: unknown; pageCursor: unknown }, limit: number):
  EventsQuery {
  const { start, end } = writeRange({ start: input.timeMin, end: input.timeMax });
  const { q, pageCursor } = input;
  if (q !== undefined && (!text(q, 1024) || !q.trim() || !q.isWellFormed() || /[\x00-\x1f\x7f]/.test(q))) {
    throw new ApiError("INVALID_ARGUMENT");
  }
  if (!validCursor(pageCursor)) throw new ApiError("INVALID_ARGUMENT");
  return { timeMin: start, timeMax: end, limit, ...(q === undefined ? {} : { q }),
    ...(pageCursor === undefined ? {} : { pageCursor }) };
}

/** Both bounds are optional. When both are given, `timeMax` follows `timeMin`. */
export function instancesQuery(input: { timeMin: unknown; timeMax: unknown; pageCursor: unknown }, limit: number):
  InstancesQuery {
  const timeMin = input.timeMin === undefined ? undefined : writeTime(input.timeMin);
  const timeMax = input.timeMax === undefined ? undefined : writeTime(input.timeMax);
  if (timeMin !== undefined && timeMax !== undefined && timeMax <= timeMin) throw new ApiError("INVALID_ARGUMENT");
  if (!validCursor(input.pageCursor)) throw new ApiError("INVALID_ARGUMENT");
  return { limit, ...(timeMin === undefined ? {} : { timeMin }), ...(timeMax === undefined ? {} : { timeMax }),
    ...(input.pageCursor === undefined ? {} : { pageCursor: input.pageCursor as string }) };
}

const tracked = ["status", "title", "start", "end", "location", "myResponse", "recurringEventId", "originalStartTime"] as const;

export function classify(before: CalendarEvent | undefined, after: Observed): Payload | undefined {
  const { event, pending } = after;
  const common = { ref: event.ref, event };
  if (event.status === "cancelled") {
    if (!before || before.status === "cancelled") return;
    return { ...common, type: "event.cancelled", changedFields: ["status"], reason: "provider_cancelled_or_removed" };
  }
  const changedFields = tracked.filter(field =>
    JSON.stringify(before?.[field]) !== JSON.stringify(event[field]));
  if (!before) return { ...common, type: pending ? "invitation.received" : "event.created", changedFields };
  if (!changedFields.length) return;
  return { ...common, type: changedFields.length === 1 && changedFields[0] === "myResponse"
    ? "event.rsvp_changed" : "event.updated", changedFields };
}

/** A guest the notification policy applies to: neither a room nor the linked organizer. */
const guest = (attendee: Record<string, unknown>) =>
  attendee.resource !== true && (attendee.self !== true || attendee.organizer !== true);

/** Google replaces the attendee list on patch, so every kept attendee is sent back with its reply. */
function writableAttendee(attendee: Record<string, unknown>) {
  const fields = ["email", "displayName", "optional", "resource", "responseStatus", "comment", "additionalGuests"];
  return Object.fromEntries(fields.filter(field => attendee[field] !== undefined).map(field => [field, attendee[field]]));
}

/** Adds guests not yet listed and removes listed ones. Rooms and the organizer stay as they are. */
function editGuests(current: Record<string, unknown>[], change: { add: string[]; remove: string[] }, calendar: string) {
  const key = (value: unknown) => typeof value === "string" ? value.toLowerCase() : "";
  if (change.add.some(email => key(email) === key(calendar))) throw new ApiError("INVALID_ARGUMENT");
  const removed = new Set(change.remove.map(key));
  const kept = current.filter(attendee => !(guest(attendee) && removed.has(key(attendee.email))));
  const listed = new Set(kept.map(attendee => key(attendee.email)));
  return [...kept, ...change.add.filter(email => !listed.has(key(email))).map(email => ({ email }))];
}

function eventPage(calendar: string, value: unknown, limit: number): { events: EventDetails[]; nextPageCursor?: string } {
  const result = record(value);
  if (!result || (result.items !== undefined && (!Array.isArray(result.items) || result.items.length > limit))) {
    throw malformed();
  }
  const events = ((result.items as unknown[] | undefined) ?? []).map(item => details(calendar, item));
  if (result.nextPageToken === undefined) return { events };
  if (!text(result.nextPageToken, 4096) || !/^[\x21-\x7e]+$/.test(result.nextPageToken)) throw malformed();
  return { events, nextPageCursor: result.nextPageToken };
}

export class Google {
  constructor(private readonly config: Settings, private readonly endpoints = {
    auth: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    calendar: "https://www.googleapis.com/calendar/v3",
    userinfo: "https://openidconnect.googleapis.com/v1/userinfo",
    directory: "https://admin.googleapis.com/admin/directory/v1",
  }) {}

  private get redirectUri() { return this.config.baseUrl + callbackPath; }

  authorization(state: string, verifier: string, features: readonly Feature[], incremental = false) {
    const url = new URL(this.endpoints.auth);
    url.search = new URLSearchParams({
      client_id: this.config.googleClientId, redirect_uri: this.redirectUri, response_type: "code",
      scope: ["openid", ...requiredScopes, ...features.map(feature => optionalScopes[feature])].join(" "),
      access_type: "offline", prompt: "select_account consent", state,
      code_challenge: digest(verifier), code_challenge_method: "S256",
      ...(incremental ? { include_granted_scopes: "true" } : {}),
    }).toString();
    return url.href;
  }

  private async request(url: string, init: RequestInit, deadline?: AbortSignal): Promise<unknown> {
    let result: Response;
    try {
      const timeout = AbortSignal.timeout(12_000);
      const signal = deadline ? AbortSignal.any([timeout, deadline]) : timeout;
      result = await fetch(url, { ...init, redirect: "error", signal });
    } catch {
      throw new GoogleError(503);
    }
    if (result.ok && result.status === 204) return undefined;
    const body: unknown = await result.json().catch(() => undefined);
    if (!result.ok) {
      const info = record(body)?.error;
      const details = record(info)?.errors;
      const reason = typeof info === "string" ? info : Array.isArray(details) ? record(details[0])?.reason : undefined;
      throw new GoogleError(result.status, typeof reason === "string" ? reason : undefined,
        retryAfter(result.headers.get("retry-after")));
    }
    return body;
  }

  private async token(params: Record<string, string>) {
    const result = record(await this.request(this.endpoints.token, {
      method: "POST",
      body: new URLSearchParams({
        ...params, client_id: this.config.googleClientId, client_secret: this.config.googleClientSecret,
      }),
    }));
    if (!result || !text(result.access_token, 8192) || !/^[\x21-\x7e]+$/.test(result.access_token) ||
        typeof result.expires_in !== "number" || !Number.isFinite(result.expires_in) || result.expires_in <= 0) {
      throw malformed();
    }
    const granted = typeof result.scope === "string" ? result.scope.split(" ") : requiredScopes;
    if (!requiredScopes.every(scope => granted.includes(scope))) {
      throw new GoogleError(403, "insufficient_scope");
    }
    return {
      access: result.access_token,
      scopes: scopes.filter(scope => granted.includes(scope)),
      refresh: text(result.refresh_token, 8192) ? result.refresh_token : undefined,
      expiresAt: Date.now() + result.expires_in * 1000,
    };
  }

  exchange(code: string, verifier: string) {
    return this.token({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: this.redirectUri });
  }

  refresh(value: string) {
    return this.token({ grant_type: "refresh_token", refresh_token: value });
  }

  private calendar(access: string, path: string, method = "GET", body?: object, etag?: string, deadline?: AbortSignal) {
    const headers: Record<string, string> = { authorization: `Bearer ${access}` };
    if (body) headers["content-type"] = "application/json";
    if (etag) headers["if-match"] = etag;
    return this.request(this.endpoints.calendar + path, { method, headers, body: body && JSON.stringify(body) }, deadline);
  }

  async primary(access: string) {
    const result = record(await this.calendar(access, "/users/me/calendarList/primary"));
    if (!result || !text(result.id, 512) || !calendarId.test(result.id) || result.id === "primary" ||
        /\s/.test(result.id)) throw malformed();
    if (result.primary !== true || result.accessRole !== "owner") throw new GoogleError(403, "primary_role_mismatch");
    return result.id;
  }

  async subject(access: string) {
    const identity = record(await this.request(this.endpoints.userinfo, {
      method: "GET", headers: { authorization: `Bearer ${access}` },
    }));
    if (typeof identity?.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(identity.sub)) throw malformed();
    return identity.sub;
  }

  async event(access: string, calendar: string, id: string) {
    const params = new URLSearchParams({ fields: detailFields });
    const event = details(calendar, await this.calendar(access, `/calendars/${encoded(calendar)}/events/${encoded(id)}?${params}`));
    if (event.ref.eventId !== id) throw malformed();
    return event;
  }

  /** One page of expanded event instances overlapping the range, in start order. */
  async events(access: string, calendar: string, query: EventsQuery) {
    const params = new URLSearchParams({ singleEvents: "true", orderBy: "startTime", timeMin: query.timeMin,
      timeMax: query.timeMax, maxResults: String(query.limit), fields: `nextPageToken,items(${detailFields})` });
    if (query.q !== undefined) params.set("q", query.q);
    if (query.pageCursor !== undefined) params.set("pageToken", query.pageCursor);
    return eventPage(calendar, await this.calendar(access, `/calendars/${encoded(calendar)}/events?${params}`), query.limit);
  }

  /**
   * One page of a series' instances, including cancelled ones, sorted by start. Google does not document the order of
   * its instances results, so each page is sorted here; a cancelled instance sorts by its original start.
   */
  async instances(access: string, calendar: string, id: string, query: InstancesQuery) {
    const path = `/calendars/${encoded(calendar)}/events/${encoded(id)}`;
    if (query.pageCursor === undefined) {
      const series = record(await this.calendar(access, `${path}?${new URLSearchParams({ fields: "id,status,recurrence" })}`));
      if (!series || series.id !== id) throw malformed();
      if (series.status === "cancelled") throw new ApiError("NOT_FOUND");
      if (series.recurrence === undefined || !recurrence(series.recurrence)) throw new ApiError("INVALID_ARGUMENT");
    }
    const params = new URLSearchParams({ showDeleted: "true", maxResults: String(query.limit),
      fields: `nextPageToken,items(${detailFields})` });
    if (query.timeMin !== undefined) params.set("timeMin", query.timeMin);
    if (query.timeMax !== undefined) params.set("timeMax", query.timeMax);
    if (query.pageCursor !== undefined) params.set("pageToken", query.pageCursor);
    const page = eventPage(calendar, await this.calendar(access, `${path}/instances?${params}`), query.limit);
    if (page.events.some(event => event.recurringEventId !== id)) throw malformed();
    const startOf = (event: EventDetails) => {
      const time = event.start ?? event.originalStartTime;
      return time ? Date.parse("dateTime" in time ? time.dateTime : time.date + "T00:00:00Z") : Number.POSITIVE_INFINITY;
    };
    page.events.sort((a, b) => startOf(a) - startOf(b));
    return page;
  }

  async readCopy(access: string, calendar: string, id: string, deadline: AbortSignal) {
    if (!text(id, 1024) || /\s/.test(id) || !eventId.test(id)) throw new ApiError("INVALID_ARGUMENT");
    const params = new URLSearchParams({ fields: copyFields });
    const path = `/calendars/${encoded(calendar)}/events/${encoded(id)}?${params}`;
    try {
      const copy = eventCopy(calendar, await this.calendar(access, path, "GET", undefined, undefined, deadline));
      if (copy.event.ref.eventId !== id) throw malformed();
      return copy;
    } catch (error) {
      if (error instanceof GoogleError && (error.status === 404 || error.status === 410)) return undefined;
      throw error;
    }
  }

  async findCopy(access: string, calendar: string, uid: string, deadline: AbortSignal) {
    if (!validICalUid(uid)) throw new ApiError("INVALID_ARGUMENT");
    const params = new URLSearchParams({ iCalUID: uid, maxResults: "2", fields: `nextPageToken,items(${copyFields})` });
    const path = `/calendars/${encoded(calendar)}/events`;
    let match: EventCopy | undefined;
    const pages = new Set<string>();
    for (let page = 0; page < 10; page++) {
      const response = record(await this.calendar(access, `${path}?${params}`, "GET", undefined, undefined, deadline));
      if (!response || (response.items !== undefined && !Array.isArray(response.items))) throw malformed();
      for (const value of response.items ?? []) {
        const copy = eventCopy(calendar, value);
        if (copy.iCalUid !== uid || match) throw malformed();
        match = copy;
      }
      if (response.nextPageToken === undefined) return match;
      if (!text(response.nextPageToken, 8192) || pages.has(response.nextPageToken)) throw malformed();
      pages.add(response.nextPageToken);
      params.set("pageToken", response.nextPageToken);
    }
    throw malformed();
  }

  async list(access: string, calendar: string, syncToken: string | null) {
    const path = `/calendars/${encoded(calendar)}/events`;
    const params = new URLSearchParams({ singleEvents: "true", showDeleted: "true", maxResults: "2500" });
    if (syncToken) params.set("syncToken", syncToken);
    const observed = new Map<string, Observed>();
    const pages = new Set<string>();
    const deadline = AbortSignal.timeout(60_000);
    for (let page = 0; page < 1000; page++) {
      const result = record(await this.calendar(access, `${path}?${params}`, "GET", undefined, undefined, deadline));
      if (!result || (result.items !== undefined && !Array.isArray(result.items))) throw malformed();
      for (const item of result.items ?? []) {
        const entry = observe(calendar, item);
        observed.set(entry.event.ref.eventId, entry);
        if (observed.size > 100_000) throw malformed();
      }
      if (result.nextPageToken === undefined && text(result.nextSyncToken, 8192)) {
        return { observed, syncToken: result.nextSyncToken };
      }
      if (!text(result.nextPageToken, 8192) || pages.has(result.nextPageToken)) throw malformed();
      pages.add(result.nextPageToken);
      params.set("pageToken", result.nextPageToken);
    }
    throw malformed();
  }

  async watch(access: string, calendar: string, id: string, token: string) {
    const result = record(await this.calendar(access, `/calendars/${encoded(calendar)}/events/watch`, "POST", {
      id, type: "web_hook", address: this.config.baseUrl + webhookPath, token,
      params: { ttl: String(watchTtl) },
    }));
    const expires = Number(result?.expiration);
    if (result?.id !== id || !text(result.resourceId, 1024) || !Number.isSafeInteger(expires) ||
        expires <= Date.now() || expires > Date.now() + 31 * 86400_000) throw malformed();
    return { resourceId: result.resourceId, expiresAt: new Date(expires) };
  }

  async stop(access: string, id: string, resourceId: string) {
    await this.calendar(access, "/channels/stop", "POST", { id, resourceId });
  }

  async create(access: string, calendar: string, id: string, marker: string, input: CreateEvent,
    retry: boolean, confirmed: boolean): Promise<GoogleWrite> {
    const path = `/calendars/${encoded(calendar)}/events`;
    const find = async () => {
      try {
        return await this.calendar(access, `${path}/${encoded(id)}`);
      } catch (error) {
        if (error instanceof GoogleError && (error.status === 404 || error.status === 410)) return undefined;
        throw error;
      }
    };
    const checked = (value: unknown) => {
      const result = record(value);
      if (result?.id === id && result.status === "cancelled") throw new ApiError("NOT_FOUND");
      const properties = record(record(result?.extendedProperties)?.private);
      if (result?.id !== id || properties?.gabrielCreate !== marker) throw new ApiError("OUTCOME_UNKNOWN");
      return observe(calendar, result).event;
    };
    if (retry) {
      const existing = await find();
      if (existing !== undefined) return { event: checked(existing) };
      if (confirmed) throw new ApiError("NOT_FOUND");
    }
    try {
      const invite = input.invitation;
      const params = new URLSearchParams();
      if (invite) params.set("sendUpdates", invite.notify ? "all" : "none");
      if (input.conference) params.set("conferenceDataVersion", "1");
      const created = await this.calendar(access, path + (params.size ? "?" + params : ""), "POST", {
        id, summary: input.title, start: { dateTime: input.start }, end: { dateTime: input.end },
        transparency: input.showAs === "free" ? "transparent" : "opaque",
        reminders: { useDefault: false },
        extendedProperties: { private: { gabrielCreate: marker } },
        ...(input.description !== undefined && { description: input.description }),
        ...(input.location !== undefined && { location: input.location }),
        // The event ID doubles as the request ID, so a retried insert asks for the same meeting.
        ...(input.conference && { conferenceData: { createRequest: {
          requestId: id, conferenceSolutionKey: { type: "hangoutsMeet" } } } }),
        ...((invite || input.rooms) && { attendees: [
          ...(invite?.guests ?? []).map(email => ({ email })),
          ...(input.rooms ?? []).map(email => ({ email, resource: true })),
        ] }),
      });
      const googleConfirmedAt = Date.now();
      return { event: checked(created), googleConfirmedAt };
    } catch (error) {
      if (!(error instanceof GoogleError) || (error.status !== 409 && error.status < 500)) throw error;
      try {
        return { event: checked(await find()) };
      } catch {
        throw new ApiError("OUTCOME_UNKNOWN");
      }
    }
  }

  private async directoryPages<T>(access: string, path: string, fields: string, key: string, decode: (value: unknown) => T) {
    const params = new URLSearchParams({ maxResults: "500", fields: `nextPageToken,${key}(${fields})` });
    const items: T[] = [];
    const pages = new Set<string>();
    const deadline = AbortSignal.timeout(30_000);
    for (let page = 0; page < 20; page++) {
      const result = record(await this.request(`${this.endpoints.directory}/customer/my_customer/resources/${path}?${params}`,
        { method: "GET", headers: { authorization: `Bearer ${access}` } }, deadline));
      if (!result || (result[key] !== undefined && !Array.isArray(result[key]))) throw malformed();
      for (const item of (result[key] as unknown[] | undefined) ?? []) items.push(decode(item));
      if (result.nextPageToken === undefined) return items;
      if (!text(result.nextPageToken, 8192) || pages.has(result.nextPageToken)) throw malformed();
      pages.add(result.nextPageToken);
      params.set("pageToken", result.nextPageToken);
    }
    throw malformed();
  }

  rooms(access: string): Promise<Room[]> {
    const fields = "resourceName,resourceEmail,buildingId,floorName,capacity,resourceType,resourceCategory,featureInstances(feature(name))";
    return this.directoryPages(access, "calendars", fields, "items", value => {
      const item = record(value);
      if (!item || !text(item.resourceName, 1024) || !text(item.resourceEmail, 512) || !calendarId.test(item.resourceEmail) ||
          (item.featureInstances !== undefined && !Array.isArray(item.featureInstances)) ||
          (item.capacity !== undefined && (!Number.isSafeInteger(item.capacity) || (item.capacity as number) < 0))) {
        throw malformed();
      }
      const room: Room = { email: item.resourceEmail, name: cleanText(item.resourceName), features: [] };
      if (text(item.buildingId, 1024)) room.buildingId = item.buildingId;
      if (text(item.floorName, 1024)) room.floorName = cleanText(item.floorName);
      if (item.capacity !== undefined) room.capacity = item.capacity as number;
      if (text(item.resourceType, 1024)) room.resourceType = cleanText(item.resourceType);
      if (text(item.resourceCategory, 64)) room.category = item.resourceCategory;
      for (const instance of (item.featureInstances as unknown[] | undefined) ?? []) {
        const name = record(record(instance)?.feature)?.name;
        if (text(name, 1024)) room.features.push(cleanText(name));
      }
      return room;
    });
  }

  buildings(access: string): Promise<Building[]> {
    return this.directoryPages(access, "buildings", "buildingId,buildingName,floorNames", "buildings", value => {
      const item = record(value);
      if (!item || !text(item.buildingId, 1024) || (item.floorNames !== undefined && !Array.isArray(item.floorNames))) {
        throw malformed();
      }
      return { id: item.buildingId, name: text(item.buildingName, 1024) ? cleanText(item.buildingName) : item.buildingId,
        floorNames: ((item.floorNames as unknown[] | undefined) ?? []).filter(name => text(name, 1024)).map(cleanText) };
    });
  }

  async freeBusy(access: string, query: FreeBusyQuery) {
    const result = record(await this.calendar(access, "/freeBusy", "POST", {
      timeMin: query.timeMin, timeMax: query.timeMax, items: query.calendars.map(id => ({ id })),
    }));
    const calendars = record(result?.calendars);
    if (!calendars) throw malformed();
    const entries = Object.entries(calendars);
    if (entries.length > 1000) throw malformed();
    return Object.fromEntries(entries.map(([id, value]): [string, BusyCalendar] => {
      const entry = record(value);
      if (!text(id, 1024) || !entry || (entry.busy !== undefined && (!Array.isArray(entry.busy) || entry.busy.length > 10_000)) ||
          (entry.errors !== undefined && !Array.isArray(entry.errors))) throw malformed();
      const busy = ((entry.busy as unknown[] | undefined) ?? []).map(period => {
        const range = record(period);
        if (!text(range?.start, 64) || !text(range.end, 64) || !dateTime.test(range.start) || !dateTime.test(range.end)) {
          throw malformed();
        }
        return { start: range.start, end: range.end };
      });
      const errors = ((entry.errors as unknown[] | undefined) ?? []).map(item => {
        const error = record(item);
        if (!text(error?.domain, 128) || !text(error.reason, 128)) throw malformed();
        return { domain: error.domain, reason: error.reason };
      });
      return [id, { busy, ...(entry.errors !== undefined ? { errors } : {}) }];
    }));
  }

  /**
   * Answers one event, or a whole recurring series when `id` is the series itself. Google then reports each instance's
   * new revision to the normal synchronization path.
   */
  async rsvp(access: string, calendar: string, id: string, status: Rsvp, ifMatch?: string, comment?: string) {
    const path = `/calendars/${encoded(calendar)}/events/${encoded(id)}`;
    const current = record(await this.calendar(access, path));
    const self = current && selfAttendee(current);
    if (!current || current.id !== id || current.status === "cancelled") throw new ApiError("NOT_FOUND");
    if (!self || !text(self.email, 512) || self.resource === true || self.organizer === true ||
        record(current.organizer)?.self === true) throw new ApiError("FORBIDDEN");
    if (!validVersion(current.etag)) throw malformed();
    if (ifMatch && ifMatch !== current.etag) throw new ApiError("VERSION_CONFLICT");

    let confirmed: unknown;
    try {
      confirmed = await this.calendar(access, path + "?sendUpdates=none", "PATCH", {
        attendeesOmitted: true,
        attendees: [{ email: self.email, responseStatus: status, ...(comment !== undefined && { comment }) }],
      }, current.etag);
    } catch (error) {
      if (error instanceof GoogleError && error.status >= 500) throw new ApiError("OUTCOME_UNKNOWN");
      throw error;
    }
    try {
      let result = observe(calendar, confirmed).event;
      if (!result.myResponse) result = observe(calendar, await this.calendar(access, path)).event;
      if (result.ref.eventId === id && result.myResponse && result.status !== "cancelled") return result;
    } catch {
      throw new ApiError("OUTCOME_UNKNOWN");
    }
    throw new ApiError("OUTCOME_UNKNOWN");
  }

  async manage(access: string, calendar: string, id: string, version: string,
    options: { notify?: boolean; patch?: UpdateEvent }): Promise<GoogleWrite> {
    const path = `/calendars/${encoded(calendar)}/events/${encoded(id)}`;
    const current = record(await this.calendar(access, path));
    if (!current || current.id !== id || current.status === "cancelled") throw new ApiError("NOT_FOUND");
    const attendees = current.attendees;
    if (record(current.organizer)?.self !== true || current.attendeesOmitted === true ||
        (attendees !== undefined && (!Array.isArray(attendees) || attendees.some(value => !record(value)))) ||
        current.recurrence !== undefined || current.recurringEventId !== undefined ||
        current.originalStartTime !== undefined || current.locked === true ||
        (current.eventType !== undefined && current.eventType !== "default")) throw new ApiError("FORBIDDEN");
    const event = observe(calendar, current).event;
    if (!event.start || !("dateTime" in event.start) || !event.end || !("dateTime" in event.end)) {
      throw new ApiError("FORBIDDEN");
    }
    if (!event.version) throw malformed();
    if (event.version !== version) throw new ApiError("VERSION_CONFLICT");
    const { notify, patch } = options;
    const before = (Array.isArray(attendees) ? attendees : []).map(value => record(value)!);
    const after = patch?.guests ? editGuests(before, patch.guests, calendar) : before;
    // Rooms follow the event without a guest notification policy.
    const hasGuests = [before, after].some(list => list.some(guest));
    if (hasGuests && notify === undefined) throw new ApiError("INVALID_ARGUMENT");
    const writePath = path + (hasGuests && notify ? "?sendUpdates=all" : "?sendUpdates=none");
    try {
      if (!patch) {
        await this.calendar(access, writePath, "DELETE", undefined, version);
        return { event: { ref: event.ref, status: "cancelled" }, googleConfirmedAt: Date.now() };
      }
      const changed = await this.calendar(access, writePath, "PATCH", {
        ...(patch.title === undefined ? {} : { summary: patch.title }),
        ...(patch.time && { start: { dateTime: patch.time.start }, end: { dateTime: patch.time.end } }),
        ...(patch.description !== undefined && { description: patch.description }),
        ...(patch.location !== undefined && { location: patch.location }),
        ...(patch.guests && { attendees: after.map(writableAttendee) }),
      }, version);
      const googleConfirmedAt = Date.now();
      const result = observe(calendar, changed).event;
      if (result.ref.eventId !== id || result.status === "cancelled" || !result.version) throw malformed();
      return { event: result, googleConfirmedAt };
    } catch (error) {
      if (error instanceof GoogleError && error.status >= 500) throw new ApiError("OUTCOME_UNKNOWN");
      throw error;
    }
  }
}
