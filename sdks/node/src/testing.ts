import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { CalendarFeature, ClientOptions, Grant } from "./index.js";
import type {
  Attendee, Building, CalendarEvent, CalendarType, EventDetails, FreeBusyQuery, FreeBusyResult, Notification, Room,
} from "./wire.js";

const statuses: Record<string, number> = {
  INVALID_ARGUMENT: 400, AUTH_REQUIRED: 401, FORBIDDEN: 403, INSUFFICIENT_SCOPE: 403, NOT_FOUND: 404,
  VERSION_CONFLICT: 409, IDEMPOTENCY_CONFLICT: 409, SYNC_PENDING: 409, READER_BUSY: 409, CONNECTION_BUSY: 409,
  CURSOR_EXPIRED: 410, RATE_LIMITED: 429, INTERNAL: 500, OUTCOME_UNKNOWN: 502, PROVIDER_UNAVAILABLE: 503,
};
const scopes: Record<CalendarFeature, string> = {
  freebusy: "https://www.googleapis.com/auth/calendar.freebusy",
  rooms: "https://www.googleapis.com/auth/admin.directory.resource.calendar.readonly",
};
const snapshotFields = ["ref", "status", "version", "title", "start", "end", "location", "myResponse", "recurringEventId",
  "originalStartTime", "organizer", "attendeeCount"] as const;
const consentUrl = "https://consent.example.invalid/authorize";

export type FakeOperation = "connect" | "status" | "authorizeFeatures" | "addConsumer" | "events.list" | "events.listInstances" | "events.get" |
  "events.listInvitations" | "events.create" | "events.update" | "events.cancel" | "events.rsvp" | "rooms.list" |
  "rooms.listBuildings" | "freebusy.query" | "stream" | "ack" | "reset";
/** An error the fake returns in the service's error envelope. The HTTP status defaults to the code's status. */
export interface FakeError { code: string; status?: number; retryAfter?: number; missingScopes?: string[] }
export type FakeEventInput = Partial<Omit<EventDetails, "ref">> & { ref: { eventId: string; calendarId?: string } };
export type FakeNotificationInput =
  | { type: CalendarType; event: FakeEventInput; changedFields?: string[]; origin?: "this_consumer" | "other" }
  | { type: "connection.gap" };
export interface FakeCalendarOptions {
  calendarId?: string;
  /** Optional features the connection was granted. Defaults to none. */
  features?: CalendarFeature[];
  /** Features the simulated user grants on a consent screen. Defaults to every requested feature. */
  consentGrants?: CalendarFeature[];
  events?: FakeEventInput[];
  rooms?: Room[];
  buildings?: Building[];
  freeBusy?: (query: FreeBusyQuery) => FreeBusyResult["calendars"];
  /** Deliver a notification with origin `this_consumer` after each write, as the service does after its next sync. */
  echoWrites?: boolean;
}

class Failure extends Error {
  constructor(readonly error: FakeError) { super(error.code); }
}

const optionalText = (value: unknown) => value === undefined || typeof value === "string";
const room = (email: string) => email.toLowerCase().endsWith("@resource.calendar.google.com");

function emails(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(email => typeof email !== "string" || !email.includes("@"))) fail("INVALID_ARGUMENT");
  return value as string[];
}

const fail = (code: string, extra: Omit<FakeError, "code"> = {}): never => { throw new Failure({ code, ...extra }); };
const token = () => randomBytes(32).toString("base64url");
const timeOf = (value: { date?: string; dateTime?: string } | undefined) =>
  value ? Date.parse(value.dateTime ?? value.date + "T00:00:00Z") : NaN;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json", "X-Request-Id": randomUUID() },
});

function snapshot(event: EventDetails): CalendarEvent {
  const result: Record<string, unknown> = {};
  for (const field of snapshotFields) if (event[field] !== undefined) result[field] = event[field];
  return result as unknown as CalendarEvent;
}

function dateTime(value: unknown) {
  if (typeof value !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) {
    fail("INVALID_ARGUMENT");
  }
  return new Date(value as string).toISOString();
}

interface Reader { controller: ReadableStreamDefaultController<Uint8Array>; sent: number }

/**
 * An in-memory Gabriel Calendar service for tests. Pass `fetch` to the client, then script notifications,
 * acknowledgements, events and errors. It runs without network access and keeps one connection and consumer: it records
 * consumers added with `addConsumer()` but serves only its own.
 */
export class FakeCalendarService {
  readonly baseUrl = "https://calendar.example.invalid";
  readonly calendarId: string;
  readonly connectionId = randomUUID();
  readonly consumerId = randomUUID();
  readonly credential = token();
  readonly enrollmentToken = token();
  /** Notification IDs in the order the consumer acknowledged them. */
  readonly acknowledged: string[] = [];
  readonly requests: { operation: FakeOperation; method: string; path: string }[] = [];
  /** Grants paired by `addConsumer()`, in order. */
  readonly addedConsumers: Grant[] = [];
  readonly features: Set<CalendarFeature>;
  readonly fetch: typeof globalThis.fetch = (input, init) => this.handle(new Request(input, init));
  private readonly events = new Map<string, EventDetails>();
  private readonly notices: Notification[] = [];
  private readonly failures: { operation: FakeOperation; error: FakeError }[] = [];
  private readonly creates = new Map<string, { body: string; eventId: string }>();
  private readonly sessions = new Map<string, { credential: string; features: CalendarFeature[] }>();
  private readonly options: FakeCalendarOptions;
  private reader?: Reader;
  private expired = false;
  private checkpoint = 0;
  private sequence = 0;
  private created = 0;

  constructor(options: FakeCalendarOptions = {}) {
    this.options = options;
    this.calendarId = options.calendarId ?? "user@example.invalid";
    this.features = new Set(options.features ?? []);
    for (const event of options.events ?? []) this.putEvent(event);
  }

  clientOptions(): ClientOptions {
    return { baseUrl: this.baseUrl, connectionId: this.connectionId, consumerId: this.consumerId,
      getCredential: () => this.credential, fetch: this.fetch };
  }

  /** Adds or replaces an event. Omitted detail fields take Google's defaults. A cancelled event keeps only its input. */
  putEvent(input: FakeEventInput): EventDetails {
    if (input.status === "cancelled") {
      const event = { ...input, ref: { calendarId: this.calendarId, eventId: input.ref.eventId } } as EventDetails;
      this.events.set(event.ref.eventId, event);
      return event;
    }
    const attendees = input.attendees ?? [];
    const self = attendees.find(attendee => attendee.self);
    const event: EventDetails = {
      status: "confirmed", version: `"fake-${++this.created}"`, attendees, attachments: [], eventType: "default",
      transparency: "opaque", attendeeCount: attendees.filter(attendee => !attendee.resource).length,
      ...(self ? { myResponse: self.responseStatus } : {}),
      ...input,
      ref: { calendarId: this.calendarId, eventId: input.ref.eventId },
    };
    this.events.set(event.ref.eventId, event);
    return event;
  }

  getEvent(eventId: string): EventDetails | undefined { return this.events.get(eventId); }

  removeEvent(eventId: string) { this.events.delete(eventId); }

  /** Queues a notification and delivers it to an open stream. */
  notify(input: FakeNotificationInput): Notification {
    const seq = ++this.sequence;
    const cursor = `${seq}.${createHash("sha256").update(`${this.consumerId}:${seq}`).digest("base64url")}`;
    const common = { schemaVersion: 1 as const, notificationId: `${this.connectionId}:${seq}`, cursor,
      connectionId: this.connectionId, observedAt: new Date().toISOString() };
    let notice: Notification;
    if (input.type === "connection.gap") {
      notice = { ...common, type: "connection.gap", reason: "provider_cursor_expired", changedFields: [] };
    } else {
      const event = snapshot({ status: input.type === "event.cancelled" ? "cancelled" : "confirmed", ...input.event,
        ref: { calendarId: this.calendarId, eventId: input.event.ref.eventId } });
      notice = { ...common, type: input.type, ref: event.ref, event, origin: input.origin ?? "other",
        changedFields: input.changedFields ?? (input.type === "event.rsvp_changed" ? ["myResponse"] :
          input.type === "event.cancelled" ? ["status"] : ["title", "start", "end"]),
        ...(input.type === "event.cancelled" ? { reason: "provider_cancelled_or_removed" as const } : {}) };
    }
    this.notices.push(notice);
    this.pump();
    return notice;
  }

  /** Notifications the consumer has not acknowledged yet. */
  pending(): Notification[] {
    return this.notices.filter(notice => Number(notice.cursor.split(".")[0]) > this.checkpoint);
  }

  /** Makes the next `times` requests of an operation fail. A failing `stream` fails before it opens. */
  failNext(operation: FakeOperation, error: FakeError, times = 1) {
    for (let i = 0; i < times; i++) this.failures.push({ operation, error });
  }

  /**
   * Simulates retention overtaking the consumer: the stream and acknowledgements return `CURSOR_EXPIRED` until the
   * client resets its cursor, which skips every pending notification.
   */
  expireCursor() {
    this.expired = true;
    this.closeStream({ code: "CURSOR_EXPIRED" });
  }

  /** Closes the open stream, optionally sending an error event first, as the service does before it disconnects. */
  closeStream(error?: FakeError) {
    const reader = this.reader;
    if (!reader) return;
    this.reader = undefined;
    if (error) reader.controller.enqueue(this.frame("error", this.envelope(error, true)));
    reader.controller.close();
  }

  private frame(event: string, data: unknown) {
    return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private envelope(error: FakeError, stream = false) {
    const status = error.status ?? statuses[error.code] ?? 500;
    return { error: { code: error.code, message: error.code, ...(error.missingScopes ? { missingScopes: error.missingScopes } : {}) },
      requestId: randomUUID(), ...(stream ? { status, ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}) } : {}) };
  }

  private pump() {
    const reader = this.reader;
    if (!reader) return;
    for (const notice of this.notices) {
      const seq = Number(notice.cursor.split(".")[0]);
      if (seq <= Math.max(reader.sent, this.checkpoint)) continue;
      reader.controller.enqueue(this.frame("notification", notice));
      reader.sent = seq;
    }
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    let operation: FakeOperation | undefined;
    try {
      if (url.origin !== this.baseUrl) fail("NOT_FOUND");
      const route = this.route(request.method, url);
      operation = route.operation;
      this.requests.push({ operation, method: request.method, path: url.pathname + url.search });
      const auth = request.headers.get("authorization");
      if (auth !== "Bearer " + route.credential()) fail("AUTH_REQUIRED");
      const index = this.failures.findIndex(failure => failure.operation === operation);
      if (index >= 0) throw new Failure(this.failures.splice(index, 1)[0]!.error);
      const text = await request.text();
      const body = text ? JSON.parse(text) as Record<string, unknown> : {};
      return await route.run(body, request);
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      const envelope = this.envelope(error.error);
      const response = json(envelope, error.error.status ?? statuses[error.error.code] ?? 500);
      if (error.error.retryAfter) response.headers.set("Retry-After", String(error.error.retryAfter));
      return response;
    }
  }

  private route(method: string, url: URL): { operation: FakeOperation; credential: () => string;
    run: (body: Record<string, unknown>, request: Request) => Response | Promise<Response> } {
    const parts = url.pathname.split("/").slice(1).map(decodeURIComponent);
    const consumer = () => this.credential;
    if (parts[0] !== "v1") return fail("NOT_FOUND");
    if (parts[1] === "connect-sessions") {
      if (parts.length === 2 && method === "POST") {
        return { operation: "connect", credential: () => this.enrollmentToken, run: body => this.session(body.features) };
      }
      const session = this.sessions.get(parts[2] ?? "") ?? fail("NOT_FOUND");
      const credential = () => session.credential;
      if (parts.length === 3 && method === "GET") {
        return { operation: "connect", credential, run: () => json({ status: "connected", connectionId: this.connectionId,
          oauth: { phase: "completed", durationMs: 0 } }) };
      }
      if (parts.length === 4 && parts[3] === "consumer" && method === "POST") {
        return { operation: "connect", credential, run: () => json({ connectionId: this.connectionId,
          consumerId: this.consumerId, credential: this.credential }, 201) };
      }
      return fail("NOT_FOUND");
    }
    if (parts[1] !== "connections" || parts[2] !== this.connectionId) return fail("NOT_FOUND");
    const rest = parts.slice(3).join("/");
    if (!rest && method === "GET") return { operation: "status", credential: consumer, run: () => json(this.status()) };
    if (rest === "consumers" && method === "POST") {
      return { operation: "addConsumer", credential: consumer, run: () => {
        const grant = { connectionId: this.connectionId, consumerId: randomUUID(), credential: token() };
        this.addedConsumers.push(grant);
        return json(grant, 201);
      } };
    }
    if (rest === "authorize-features" && method === "POST") {
      return { operation: "authorizeFeatures", credential: consumer, run: body => this.session(body.features) };
    }
    if (rest === "rooms" && method === "GET") {
      return { operation: "rooms.list", credential: consumer,
        run: () => { this.feature("rooms"); return json({ rooms: this.options.rooms ?? [] }); } };
    }
    if (rest === "buildings" && method === "GET") {
      return { operation: "rooms.listBuildings", credential: consumer,
        run: () => { this.feature("rooms"); return json({ buildings: this.options.buildings ?? [] }); } };
    }
    if (rest === "freebusy" && method === "POST") return { operation: "freebusy.query", credential: consumer, run: body => this.freeBusy(body) };
    if (parts[3] === "consumers" && parts[4] === this.consumerId) {
      if (parts[5] === "stream" && method === "GET") {
        return { operation: "stream", credential: consumer, run: (_, request) => this.stream(request) };
      }
      if (parts[5] === "ack" && method === "POST") return { operation: "ack", credential: consumer, run: body => this.ack(body) };
      if (parts[5] === "reset" && method === "POST") {
        return { operation: "reset", credential: consumer, run: () => {
          if (this.expired) [this.expired, this.checkpoint] = [false, this.sequence];
          return new Response(null, { status: 204 });
        } };
      }
    }
    if (parts[3] === "calendars" && parts[5] === "events") {
      const calendar = parts[4]!;
      if (calendar !== "primary" && calendar !== this.calendarId) return fail("NOT_FOUND");
      const id = parts[6];
      if (id === undefined && method === "GET") {
        return url.searchParams.has("rsvp")
          ? { operation: "events.listInvitations", credential: consumer, run: () => this.invitations(url.searchParams) }
          : { operation: "events.list", credential: consumer, run: () => this.list(url.searchParams) };
      }
      if (id === undefined && method === "POST") {
        return { operation: "events.create", credential: consumer, run: (body, request) => this.create(body, request) };
      }
      if (id !== undefined && parts.length === 8 && parts[7] === "instances" && method === "GET") {
        return { operation: "events.listInstances", credential: consumer, run: () => this.instances(id, url.searchParams) };
      }
      if (id !== undefined && parts.length === 7 && method === "GET") {
        return { operation: "events.get", credential: consumer,
          run: () => json(this.events.get(id) ?? fail("NOT_FOUND")) };
      }
      if (id !== undefined && parts.length === 7 && method === "PATCH") {
        return { operation: "events.update", credential: consumer, run: (body, request) => this.manage(id, body, request, true) };
      }
      if (id !== undefined && parts[7] === "cancel" && method === "POST") {
        return { operation: "events.cancel", credential: consumer, run: (body, request) => this.manage(id, body, request, false) };
      }
      if (id !== undefined && parts[7] === "rsvp" && method === "PUT") {
        if (calendar !== this.calendarId) return fail("NOT_FOUND");
        return { operation: "events.rsvp", credential: consumer, run: (body, request) => this.rsvp(id, body, request) };
      }
    }
    return fail("NOT_FOUND");
  }

  private status() {
    return { connectionId: this.connectionId, status: "active", watchedCalendars: [this.calendarId], lastSyncAt: null,
      lastWebhookAt: null, watchExpiresAt: null, onboarding: { stage: "ready" },
      capabilities: ["events.read", "events.rsvp", "events.create", "events.update", "events.cancel",
        ...[...this.features].map(feature => `${feature}.read`)] };
  }

  private session(value: unknown) {
    const requested = Array.isArray(value) ? value as CalendarFeature[] : fail("INVALID_ARGUMENT");
    const granted = this.options.consentGrants ?? requested;
    for (const feature of requested) if (granted.includes(feature)) this.features.add(feature);
    const sessionId = randomUUID();
    const credential = token();
    this.sessions.set(sessionId, { credential, features: requested });
    return json({ sessionId, sessionCredential: credential, authorizationUrl: consentUrl,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(), requestedFeatures: requested }, 201);
  }

  private feature(feature: CalendarFeature) {
    if (!this.features.has(feature)) fail("INSUFFICIENT_SCOPE", { missingScopes: [scopes[feature]] });
  }

  private freeBusy(body: Record<string, unknown>) {
    this.feature("freebusy");
    const timeMin = dateTime(body.timeMin);
    const timeMax = dateTime(body.timeMax);
    const { calendars } = body;
    if (timeMax <= timeMin || !Array.isArray(calendars) || !calendars.length || calendars.length > 50) fail("INVALID_ARGUMENT");
    const query = { timeMin, timeMax, calendars: calendars as string[] };
    return json({ timeMin, timeMax, calendars: this.options.freeBusy?.(query) ??
      Object.fromEntries(query.calendars.map(id => [id, { busy: [] }])) });
  }

  private stream(request: Request) {
    if (this.expired) fail("CURSOR_EXPIRED");
    if (this.reader) fail("READER_BUSY", { retryAfter: 1 });
    let reader: Reader;
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        reader = { controller, sent: 0 };
        this.reader = reader;
        controller.enqueue(this.frame("ready", {}));
        this.pump();
      },
      cancel: () => { if (this.reader === reader) this.reader = undefined; },
    });
    request.signal.addEventListener("abort", () => {
      if (this.reader !== reader) return;
      this.reader = undefined;
      try { reader.controller.close(); } catch { /* The client already cancelled the stream. */ }
    }, { once: true });
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream", "X-Request-Id": randomUUID() } });
  }

  private ack(body: Record<string, unknown>) {
    if (this.expired) fail("CURSOR_EXPIRED");
    const notice = this.notices.find(item => item.cursor === body.cursor) ?? fail("INVALID_ARGUMENT");
    const seq = Number(notice.cursor.split(".")[0]);
    for (const item of this.notices) {
      const position = Number(item.cursor.split(".")[0]);
      if (position > this.checkpoint && position <= seq) this.acknowledged.push(item.notificationId);
    }
    this.checkpoint = Math.max(this.checkpoint, seq);
    return new Response(null, { status: 204 });
  }

  private page<T>(items: T[], params: URLSearchParams, cursorOf: (item: T, index: number) => string, after: (item: T, cursor: string, index: number) => boolean) {
    const limit = Number(params.get("limit") ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail("INVALID_ARGUMENT");
    const cursor = params.get("pageCursor");
    const remaining = cursor === null ? items : items.filter((item, index) => after(item, cursor, index));
    const events = remaining.slice(0, limit);
    const last = events.at(-1);
    return json({ events, ...(remaining.length > limit && last !== undefined
      ? { nextPageCursor: cursorOf(last, items.indexOf(last)) } : {}) });
  }

  private invitations(params: URLSearchParams) {
    if (params.get("rsvp") !== "needsAction") fail("INVALID_ARGUMENT");
    const pending = [...this.events.values()].filter(event => event.status !== "cancelled" &&
      event.myResponse === "needsAction" && event.organizer?.self !== true)
      .sort((a, b) => a.ref.eventId < b.ref.eventId ? -1 : 1).map(snapshot);
    return this.page(pending, params, event => event.ref.eventId, (event, cursor) => event.ref.eventId > cursor);
  }

  private list(params: URLSearchParams) {
    const timeMin = Date.parse(dateTime(params.get("timeMin")));
    const timeMax = Date.parse(dateTime(params.get("timeMax")));
    if (timeMax <= timeMin) fail("INVALID_ARGUMENT");
    const words = params.get("q")?.toLowerCase();
    // A list expands recurring series, so a series itself never appears; its instances do.
    const matching = [...this.events.values()].filter(event => event.status !== "cancelled" && !event.recurrence &&
      timeOf(event.end) > timeMin && timeOf(event.start) < timeMax &&
      (!words || [event.title, event.description, event.location].some(field => field?.toLowerCase().includes(words))))
      .sort((a, b) => timeOf(a.start) - timeOf(b.start));
    return this.page(matching, params, (_, index) => String(index), (_, cursor, index) => index > Number(cursor));
  }

  /** Instances stored with `recurringEventId` set to the series, including cancelled ones, sorted by start. */
  private instances(id: string, params: URLSearchParams) {
    const series = this.events.get(id);
    if (!series || series.status === "cancelled") fail("NOT_FOUND");
    if (!series!.recurrence?.length) fail("INVALID_ARGUMENT");
    const bound = (name: string) => params.has(name) ? Date.parse(dateTime(params.get(name))) : undefined;
    const timeMin = bound("timeMin");
    const timeMax = bound("timeMax");
    if (timeMin !== undefined && timeMax !== undefined && timeMax <= timeMin) fail("INVALID_ARGUMENT");
    const startOf = (event: EventDetails) => timeOf(event.start ?? event.originalStartTime);
    const matching = [...this.events.values()].filter(event => event.recurringEventId === id &&
      (timeMin === undefined || timeOf(event.end ?? event.originalStartTime) > timeMin) &&
      (timeMax === undefined || startOf(event) < timeMax))
      .sort((a, b) => startOf(a) - startOf(b));
    return this.page(matching, params, (_, index) => String(index), (_, cursor, index) => index > Number(cursor));
  }

  private echo(type: CalendarType, event: EventDetails, changedFields: string[]) {
    if (this.options.echoWrites === false) return;
    this.notify({ type, event, changedFields, origin: "this_consumer" });
  }

  private nextVersion() {
    return `"fake-${++this.created}"`;
  }

  private create(body: Record<string, unknown>, request: Request) {
    const key = request.headers.get("idempotency-key");
    if (!key || !/^[A-Za-z0-9_-]{1,128}$/.test(key)) fail("INVALID_ARGUMENT");
    const fingerprint = JSON.stringify(body);
    const previous = this.creates.get(key!);
    if (previous) {
      if (previous.body !== fingerprint) fail("IDEMPOTENCY_CONFLICT");
      return json(snapshot(this.events.get(previous.eventId) ?? fail("NOT_FOUND")), 201);
    }
    const { title, showAs = "busy", notifyGuests, description, location, conference } = body;
    const guests = emails(body.guests);
    const rooms = emails(body.rooms);
    if (typeof title !== "string" || !title.trim() || (showAs !== "busy" && showAs !== "free") ||
        guests.some(room) || !rooms.every(room) || (guests.length && typeof notifyGuests !== "boolean") ||
        !optionalText(description) || !optionalText(location) || (conference !== undefined && conference !== "meet")) {
      fail("INVALID_ARGUMENT");
    }
    const start = dateTime(body.start);
    const end = dateTime(body.end);
    if (end <= start) fail("INVALID_ARGUMENT");
    const eventId = `fake${this.created + 1}`;
    const meet = `https://meet.example.invalid/${eventId}`;
    const event = this.putEvent({ ref: { eventId }, title: title as string,
      start: { dateTime: start }, end: { dateTime: end }, organizer: { email: this.calendarId, self: true },
      creator: { email: this.calendarId, self: true }, transparency: showAs === "free" ? "transparent" : "opaque",
      attendees: [...guests.map(email => ({ email, responseStatus: "needsAction" as const })),
        ...rooms.map(email => ({ email, responseStatus: "needsAction" as const, resource: true as const }))],
      ...(description ? { description: description as string } : {}), ...(location ? { location: location as string } : {}),
      ...(conference ? { hangoutLink: meet, conference: { name: "Google Meet", entryPoints: [{ type: "video", uri: meet }] } } : {}) });
    this.creates.set(key!, { body: fingerprint, eventId: event.ref.eventId });
    this.echo("event.created", event, ["status", "title", "start", "end"]);
    return json(snapshot(event), 201);
  }

  private writable(id: string, request: Request) {
    const event = this.events.get(id);
    if (!event || event.status === "cancelled") return fail("NOT_FOUND");
    const version = request.headers.get("if-match");
    return { event, version };
  }

  private manage(id: string, body: Record<string, unknown>, request: Request, update: boolean) {
    const { event, version } = this.writable(id, request);
    if (!version) fail("INVALID_ARGUMENT");
    if (event.organizer?.self !== true) fail("FORBIDDEN");
    if (version !== event.version) fail("VERSION_CONFLICT");
    const isGuest = (attendee: Attendee) => !attendee.resource && !(attendee.self && attendee.organizer);
    const before = event.attendees ?? [];
    const add = emails(body.addGuests);
    const remove = new Set(emails(body.removeGuests).map(email => email.toLowerCase()));
    if ([...add, ...remove].some(room) || add.some(email => remove.has(email.toLowerCase()) ||
        email.toLowerCase() === this.calendarId.toLowerCase())) fail("INVALID_ARGUMENT");
    const kept = before.filter(attendee => !(isGuest(attendee) && remove.has(attendee.email.toLowerCase())));
    const after: Attendee[] = [...kept, ...add.filter(email => !kept.some(attendee => attendee.email.toLowerCase() === email.toLowerCase()))
      .map(email => ({ email, responseStatus: "needsAction" as const }))];
    if (body.notifyGuests !== undefined && typeof body.notifyGuests !== "boolean") fail("INVALID_ARGUMENT");
    if ([before, after].some(list => list.some(isGuest)) && body.notifyGuests === undefined) fail("INVALID_ARGUMENT");
    if (!update) {
      const removed = { ...event, status: "cancelled" as const };
      this.events.set(id, removed);
      this.echo("event.cancelled", { ref: event.ref, status: "cancelled" }, ["status"]);
      return json({ ref: event.ref, status: "cancelled" });
    }
    const fields = ["title", "start", "end", "description", "location", "addGuests", "removeGuests"];
    if (!fields.some(field => body[field] !== undefined) || !optionalText(body.description) || !optionalText(body.location)) {
      fail("INVALID_ARGUMENT");
    }
    const changed: EventDetails = { ...event, version: this.nextVersion(), attendees: after,
      attendeeCount: after.filter(attendee => !attendee.resource).length };
    const changedFields: string[] = [];
    for (const field of ["description", "location"] as const) {
      const value = body[field] as string | undefined;
      if (value === undefined) continue;
      if (value) changed[field] = value;
      else delete changed[field];
      // The description is not a tracked field, so changing only the description sends no notification.
      if (field === "location" && value !== (event.location ?? "")) changedFields.push(field);
    }
    if (body.title !== undefined) {
      if (typeof body.title !== "string" || !body.title.trim()) fail("INVALID_ARGUMENT");
      changed.title = body.title as string;
      changedFields.push("title");
    }
    if (body.start !== undefined || body.end !== undefined) {
      const start = dateTime(body.start);
      const end = dateTime(body.end);
      if (end <= start) fail("INVALID_ARGUMENT");
      changed.start = { dateTime: start };
      changed.end = { dateTime: end };
      changedFields.push("start", "end");
    }
    this.events.set(id, changed);
    if (changedFields.length) this.echo("event.updated", changed, changedFields);
    return json(snapshot(changed));
  }

  private answer(event: EventDetails, status: "accepted" | "tentative" | "declined", comment?: string): EventDetails {
    return { ...event, version: this.nextVersion(), myResponse: status,
      attendees: (event.attendees ?? []).map(attendee => attendee.self
        ? { ...attendee, responseStatus: status, ...(comment === undefined ? {} : { comment }) } : attendee) };
  }

  private rsvp(id: string, body: Record<string, unknown>, request: Request) {
    const { event, version } = this.writable(id, request);
    const { status, comment } = body;
    if ((status !== "accepted" && status !== "tentative" && status !== "declined") || !optionalText(comment)) {
      return fail("INVALID_ARGUMENT");
    }
    if (event.organizer?.self === true || event.myResponse === undefined) fail("FORBIDDEN");
    if (version && version !== event.version) fail("VERSION_CONFLICT");
    const changed = this.answer(event, status, comment as string | undefined);
    this.events.set(id, changed);
    if (event.recurrence?.length) {
      // Answering a series answers its live instances. The service reports each instance's change from its next sync,
      // and those revisions are not the series revision the write returned, so their origin is "other".
      for (const instance of [...this.events.values()]) {
        if (instance.recurringEventId !== id || instance.status === "cancelled" || instance.myResponse === undefined) continue;
        const answered = this.answer(instance, status, comment as string | undefined);
        this.events.set(instance.ref.eventId, answered);
        if (instance.myResponse !== status && this.options.echoWrites !== false) {
          this.notify({ type: "event.rsvp_changed", event: answered, changedFields: ["myResponse"], origin: "other" });
        }
      }
      return json(snapshot(changed));
    }
    if (event.myResponse !== status) this.echo("event.rsvp_changed", changed, ["myResponse"]);
    return json(snapshot(changed));
  }
}
