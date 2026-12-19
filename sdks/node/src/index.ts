import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
  CalendarError, calendarPattern, credentialPattern, decodeBuilding, decodeEvent, decodeEventDetails, decodeFreeBusy,
  decodeNotification,
  decodeRoom, eventPattern, matches, object, requireValid, scopePattern, uuid, validatedUrl, validateManagement, validateRsvp,
} from "./wire.js";
import type {
  Building, CalendarEvent, CalendarNotification, CalendarType, EventDetails, EventRef, FreeBusyQuery, FreeBusyResult,
  Notification, ProviderGap, Room, Rsvp,
} from "./wire.js";

export { CalendarError, decodeNotification, isRetryable } from "./wire.js";
export type {
  Attachment, Attendee, Building, BusyPeriod, CalendarBusy, CalendarEvent, CalendarNotification, ConferenceEntryPoint,
  EventDetails, EventRef, EventTime, FreeBusyError, FreeBusyQuery, FreeBusyResult, Notification, Person, ProviderGap,
  ResponseStatus, Room, Rsvp,
} from "./wire.js";

type Credential = () => string | Promise<string>;
type Fetch = typeof globalThis.fetch;
export interface ClientOptions {
  baseUrl: string;
  connectionId: string;
  consumerId: string;
  getCredential: Credential;
  /** Replaces the global `fetch`, for example with `FakeCalendarService.fetch` in tests. */
  fetch?: Fetch;
}
export interface Grant { connectionId: string; consumerId: string; credential: string }
export type CalendarFeature = "freebusy" | "rooms";
export interface ConsentOptions {
  openBrowser?: (url: string) => void | Promise<void>;
  signal?: AbortSignal;
}
export interface ConnectOptions extends ConsentOptions {
  baseUrl: string;
  token: string;
  fetch?: Fetch;
  features?: readonly CalendarFeature[];
  saveGrant?: (grant: Grant) => void | Promise<void>;
}
export interface InvitationQuery { calendarId?: string; pageCursor?: string; limit?: number }
export interface InvitationPage { events: CalendarEvent[]; nextPageCursor?: string }
export interface EventQuery {
  calendarId?: string;
  /** RFC 3339 date-times with an explicit offset. Events that overlap the range are returned. */
  timeMin: string;
  timeMax: string;
  /** Google's free-text search over the event's fields. */
  q?: string;
  pageCursor?: string;
  limit?: number;
}
export interface EventPage { events: EventDetails[]; nextPageCursor?: string }
export interface InstanceQuery {
  /** Optional RFC 3339 date-times with an explicit offset. Instances that overlap the range are returned. */
  timeMin?: string;
  timeMax?: string;
  pageCursor?: string;
  limit?: number;
}
export interface CreateEventInput {
  title: string; start: string; end: string; showAs?: "busy" | "free"; guests?: string[];
  /** Room resource emails from `rooms.list()`, added as resource attendees. */
  rooms?: string[];
  description?: string;
  location?: string;
  /** Adds a Google Meet conference. Read the event afterwards for `hangoutLink` and `conference`. */
  conference?: "meet";
}
export interface CreateEventOptions { idempotencyKey: string; notifyGuests?: boolean }
export interface UpdateEventPatch {
  title?: string; start?: string; end?: string;
  /** An empty string clears the field. */
  description?: string;
  location?: string;
  /** Guest emails to invite or remove. Changing guests requires `notifyGuests`. Rooms are not guests. */
  addGuests?: string[];
  removeGuests?: string[];
}
export interface RsvpOptions { ifMatch?: string; comment?: string }
export interface ManageEventOptions { ifMatch: string; notifyGuests?: boolean }
type CalendarEvents = { [Type in CalendarType]: CalendarNotification<Type> } & {
  "connection.ready": { type: "connection.ready" };
  "connection.reconnecting": { type: "connection.reconnecting"; attempt: number; delayMs: number; code: string };
  "connection.gap": ProviderGap | { type: "connection.gap"; reason: "cursor_expired"; error: CalendarError };
  "auth.required": { type: "auth.required"; error: CalendarError };
  "connection.error": { type: "connection.error"; error: CalendarError };
};
type Handler<T> = (event: T) => void | Promise<void>;
type AnyEvent = CalendarEvents[keyof CalendarEvents];

async function authorization(getCredential: Credential) {
  let credential: string;
  try {
    credential = await getCredential();
  } catch {
    throw new CalendarError("AUTH_REQUIRED");
  }
  requireValid(matches(credential, credentialPattern), "AUTH_REQUIRED");
  return "Bearer " + credential;
}

function responseError(payload: unknown, status: number, id: unknown, retry: unknown) {
  const error = (payload as { error?: { code?: unknown; missingScopes?: unknown } } | null)?.error;
  const code = matches(error?.code, /^[A-Z_]{1,64}$/) ? error.code : "HTTP_ERROR";
  const seconds = typeof retry === "number" && Number.isInteger(retry) && retry > 0
    ? Math.min(3600, retry) : undefined;
  const scopes = error?.missingScopes;
  const missingScopes = Array.isArray(scopes) && scopes.length >= 1 && scopes.length <= 10 &&
    scopes.every(scope => matches(scope, scopePattern)) ? scopes as string[] : undefined;
  return new CalendarError(code, status, matches(id, uuid) ? id : undefined, seconds, missingScopes);
}

async function checkedResponse(response: Response) {
  if (response.ok) return response;
  const payload: unknown = await response.json().catch(() => undefined);
  const retry = response.headers.get("retry-after");
  throw responseError(payload, response.status, response.headers.get("x-request-id"),
    matches(retry, /^\d{1,4}$/) ? Number(retry) : undefined);
}

async function request(base: string, path: string, getCredential: Credential, options: {
  method?: string; body?: object; signal?: AbortSignal; ifMatch?: string; idempotencyKey?: string; fetch?: Fetch;
} = {}) {
  const headers: Record<string, string> = { Authorization: await authorization(getCredential) };
  const timeout = AbortSignal.timeout(35_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  if (options.body) headers["Content-Type"] = "application/json";
  if (options.ifMatch) headers["If-Match"] = options.ifMatch;
  if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(base + path, {
      method: options.method, headers, body: options.body && JSON.stringify(options.body), signal, redirect: "manual",
    });
  } catch {
    throw new CalendarError("NETWORK_ERROR");
  }
  await checkedResponse(response);
  if (response.status === 204) return undefined;
  return object(await response.json().catch(() => undefined));
}

async function* stream(base: string, path: string, getCredential: Credential, signal: AbortSignal, send: Fetch = fetch) {
  const headers = { Authorization: await authorization(getCredential), Accept: "text/event-stream" };
  const connection = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => { timer = setTimeout(() => connection.abort(), 35_000); };
  try {
    arm();
    const response = await checkedResponse(await send(base + path, {
      headers, signal: AbortSignal.any([signal, connection.signal]), redirect: "manual",
    }));
    clearTimeout(timer);
    requireValid(response.status === 200 &&
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "text/event-stream" &&
      response.body);
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    let event = "";
    let data = "";
    let size = 0;
    let comment = false;
    try {
      while (!signal.aborted) {
        arm();
        const { done, value } = await reader.read();
        clearTimeout(timer);
        if (done) throw new CalendarError("NETWORK_ERROR");
        try { buffer += decoder.decode(value, { stream: true }); } catch { throw new CalendarError("INVALID_RESPONSE"); }
        for (;;) {
          const newline = /\r\n|[\r\n]/.exec(buffer);
          if (!newline || (newline[0] === "\r" && newline.index === buffer.length - 1)) break;
          const line = buffer.slice(0, newline.index);
          buffer = buffer.slice(newline.index + newline[0].length);
          size += line.length + 1;
          requireValid(size <= 256 * 1024);
          if (!line) {
            const frame = data ? { type: event || "message", data: data.slice(0, -1) } :
              comment ? { type: "heartbeat", data: "" } : undefined;
            event = data = "";
            size = 0;
            comment = false;
            if (frame) yield frame;
          } else if (line.startsWith(":")) {
            comment = true;
          } else {
            const split = line.indexOf(":");
            const field = split < 0 ? line : line.slice(0, split);
            const raw = split < 0 ? "" : line.slice(split + 1).replace(/^ /, "");
            if (field === "event") event = raw;
            if (field === "data") data += raw + "\n";
          }
        }
        requireValid(buffer.length + size <= 256 * 1024);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } catch (error) {
    if (error instanceof CalendarError) throw error;
    throw new CalendarError("NETWORK_ERROR");
  } finally {
    clearTimeout(timer);
    connection.abort();
  }
}

function frameData(value: string): unknown {
  try { return JSON.parse(value); } catch { throw new CalendarError("INVALID_RESPONSE"); }
}

function openDefault(url: string) {
  const platform = process.platform;
  const command = platform === "darwin" ? "open" : platform === "linux" ? "xdg-open" : undefined;
  if (!command) throw new CalendarError("BROWSER_UNAVAILABLE");
  return new Promise<void>((resolve, reject) => {
    execFile(command, [url], { timeout: 10_000 }, error =>
      error ? reject(new CalendarError("BROWSER_UNAVAILABLE")) : resolve());
  });
}

const optionalText = (value: unknown) => value === undefined || typeof value === "string";

function retryable(error: CalendarError) {
  return error.code === "NETWORK_ERROR" || error.code === "HANDLER_FAILED" || error.code === "READER_BUSY" ||
    error.code === "RATE_LIMITED" || (error.status !== undefined && error.status >= 500);
}

function terminal(error: CalendarError): AnyEvent {
  if (error.code === "AUTH_REQUIRED") return { type: "auth.required", error };
  return { type: "connection.error", error };
}

interface Run {
  intake: AbortController;
  ack: AbortController;
  abandoned: boolean;
  accept: () => void;
  reject: (error: CalendarError) => void;
  done?: Promise<void>;
}

const calendarFeatures = ["freebusy", "rooms"] as const;

function validateFeatures(features: readonly CalendarFeature[]) {
  requireValid(Array.isArray(features) && features.length <= calendarFeatures.length &&
    new Set(features).size === features.length && [...features].every(feature => calendarFeatures.includes(feature)),
    "INVALID_ARGUMENT");
  return [...features];
}

function consentSignal(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15 * 60_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function awaitConsent(base: string, endpoint: string, getCredential: Credential, features: CalendarFeature[],
  openBrowser: ConsentOptions["openBrowser"], signal: AbortSignal, send?: Fetch) {
  const session = object(await request(base, endpoint, getCredential, { method: "POST", body: { features }, signal, fetch: send }));
  if (!Array.isArray(session.requestedFeatures)) throw new CalendarError("SELECTIVE_OAUTH_UNSUPPORTED");
  const accepted = session.requestedFeatures;
  requireValid(accepted.length === features.length && features.every((feature, index) => accepted[index] === feature) &&
    matches(session.sessionId, uuid) && matches(session.sessionCredential, credentialPattern) &&
    typeof session.authorizationUrl === "string");
  const credential = session.sessionCredential;
  const path = `/v1/connect-sessions/${session.sessionId}`;
  await (openBrowser ?? openDefault)(validatedUrl(session.authorizationUrl).href);
  while (!signal.aborted) {
    const result = object(await request(base, path, () => credential, { signal, fetch: send }));
    if (result.status === "failed") throw new CalendarError("CONSENT_FAILED");
    if (result.status === "connected") {
      requireValid(matches(result.connectionId, uuid));
      return { connectionId: result.connectionId, path, credential };
    }
    requireValid(result.status === "pending");
    await delay(1000, undefined, { signal }).catch(() => {});
  }
  throw new CalendarError("CONSENT_EXPIRED");
}

export class CalendarClient {
  readonly connectionId: string;
  readonly consumerId: string;
  private readonly base: string;
  private readonly credential: Credential;
  private readonly send?: Fetch;
  private readonly path: string;
  private readonly reader: string;
  private readonly handlers = new Map<keyof CalendarEvents, Set<Handler<AnyEvent>>>();
  private readonly processed = new Set<string>();
  private readonly handlerScope = new AsyncLocalStorage<Run>();
  private run?: Run;

  readonly events = {
    create: (calendarId: string, input: CreateEventInput, options: CreateEventOptions) =>
      this.createEvent(calendarId, input, options),
    update: (ref: EventRef, patch: UpdateEventPatch, options: ManageEventOptions) => this.updateEvent(ref, patch, options),
    cancel: (ref: EventRef, options: ManageEventOptions) => this.manageEvent(ref, options),
    get: (ref: EventRef) => this.getEvent(ref),
    list: (query: EventQuery) => this.listEvents(query),
    /** The instances of a recurring series, including cancelled ones, sorted by start. Pass the series' own reference. */
    listInstances: (ref: EventRef, query?: InstanceQuery) => this.listInstances(ref, query),
    listInvitations: (query?: InvitationQuery) => this.listInvitations(query),
    /** Answers one event, or every instance at once when `ref` is a recurring series itself. */
    rsvp: (ref: EventRef, status: Rsvp, options?: RsvpOptions) => this.rsvp(ref, status, options?.ifMatch, options?.comment),
  };

  /** The Google Workspace room directory. Requires the `rooms.read` capability. */
  readonly rooms = {
    list: async (): Promise<Room[]> => {
      const result = object(await this.call(`${this.path}/rooms`));
      requireValid(Array.isArray(result.rooms));
      return result.rooms.map(decodeRoom);
    },
    listBuildings: async (): Promise<Building[]> => {
      const result = object(await this.call(`${this.path}/buildings`));
      requireValid(Array.isArray(result.buildings));
      return result.buildings.map(decodeBuilding);
    },
  };

  /** Busy periods of your own, coworker and room calendars. Requires the `freebusy.read` capability. */
  readonly freebusy = {
    query: async (query: FreeBusyQuery): Promise<FreeBusyResult> => {
      requireValid(query && typeof query.timeMin === "string" && typeof query.timeMax === "string" &&
        Array.isArray(query.calendars) && query.calendars.length >= 1 && query.calendars.length <= 50 &&
        query.calendars.every(id => matches(id, calendarPattern)), "INVALID_ARGUMENT");
      const { timeMin, timeMax, calendars } = query;
      return decodeFreeBusy(await this.call(`${this.path}/freebusy`, {
        method: "POST", body: { timeMin, timeMax, calendars },
      }));
    },
  };

  constructor(options: ClientOptions) {
    this.base = validatedUrl(options.baseUrl, true).origin;
    requireValid(matches(options.connectionId, uuid) && matches(options.consumerId, uuid) &&
      typeof options.getCredential === "function", "INVALID_ARGUMENT");
    this.connectionId = options.connectionId;
    this.consumerId = options.consumerId;
    this.credential = options.getCredential;
    requireValid(options.fetch === undefined || typeof options.fetch === "function", "INVALID_ARGUMENT");
    this.send = options.fetch;
    this.path = `/v1/connections/${this.connectionId}`;
    this.reader = `${this.path}/consumers/${this.consumerId}`;
  }

  private call(path: string, options: Parameters<typeof request>[3] = {}) {
    return request(this.base, path, this.credential, { ...options, fetch: this.send });
  }

  static async connect(options: ConnectOptions): Promise<CalendarClient> {
    const base = validatedUrl(options.baseUrl, true).origin;
    requireValid(matches(options.token, credentialPattern), "INVALID_ARGUMENT");
    const signal = consentSignal(options.signal);
    const { connectionId, path, credential } = await awaitConsent(base, "/v1/connect-sessions", () => options.token,
      validateFeatures(options.features === undefined ? [] : options.features), options.openBrowser, signal, options.fetch);
    const grant = object(await request(base, `${path}/consumer`, () => credential,
      { method: "POST", signal, fetch: options.fetch }));
    requireValid(grant.connectionId === connectionId && matches(grant.consumerId, uuid) && matches(grant.credential, credentialPattern));
    const consumerCredential = grant.credential;
    await options.saveGrant?.({ connectionId, consumerId: grant.consumerId, credential: consumerCredential });
    return new CalendarClient({ baseUrl: base, connectionId, consumerId: grant.consumerId,
      getCredential: () => consumerCredential, fetch: options.fetch });
  }

  async getFeatures(): Promise<CalendarFeature[]> {
    const status = object(await this.call(this.path));
    const capabilities = status.capabilities;
    requireValid(status.connectionId === this.connectionId && Array.isArray(capabilities) &&
      capabilities.every(value => typeof value === "string"));
    return calendarFeatures.filter(feature => capabilities.includes(`${feature}.read`));
  }

  async authorizeFeatures(features: readonly CalendarFeature[], options: ConsentOptions = {}): Promise<CalendarFeature[]> {
    const requested = validateFeatures(features);
    requireValid(requested.length > 0, "INVALID_ARGUMENT");
    const { connectionId } = await awaitConsent(this.base, `${this.path}/authorize-features`, this.credential,
      requested, options.openBrowser, consentSignal(options.signal), this.send);
    requireValid(connectionId === this.connectionId);
    return this.getFeatures();
  }

  /**
   * Pairs another consumer with this connection without a browser consent, for a second process that needs its own
   * notification reader. The new grant reaches what this one does; save it like the grant from `connect()`.
   */
  async addConsumer(): Promise<Grant> {
    const grant = object(await this.call(`${this.path}/consumers`, { method: "POST" }));
    requireValid(grant.connectionId === this.connectionId && matches(grant.consumerId, uuid) &&
      grant.consumerId !== this.consumerId && matches(grant.credential, credentialPattern));
    return { connectionId: this.connectionId, consumerId: grant.consumerId, credential: grant.credential };
  }

  on<T extends keyof CalendarEvents>(type: T, handler: Handler<CalendarEvents[T]>): () => void {
    let handlers = this.handlers.get(type);
    if (!handlers) this.handlers.set(type, handlers = new Set());
    const entry = handler as Handler<AnyEvent>;
    handlers.add(entry);
    return () => { handlers.delete(entry); };
  }

  async listInvitations({ calendarId = "primary", pageCursor, limit }: InvitationQuery = {}): Promise<InvitationPage> {
    requireValid(matches(calendarId, calendarPattern) && (pageCursor === undefined || matches(pageCursor, eventPattern)) &&
      (limit === undefined || (Number.isInteger(limit) && limit >= 1 && limit <= 100)), "INVALID_ARGUMENT");
    const query = new URLSearchParams({ rsvp: "needsAction" });
    if (pageCursor !== undefined) query.set("pageCursor", pageCursor);
    if (limit !== undefined) query.set("limit", String(limit));
    const result = object(await this.call(`${this.path}/calendars/${encodeURIComponent(calendarId)}/events?${query}`));
    requireValid(Array.isArray(result.events) && result.events.length <= 100 &&
      (result.nextPageCursor === undefined || matches(result.nextPageCursor, eventPattern)));
    return { events: result.events.map(decodeEvent), nextPageCursor: result.nextPageCursor };
  }

  private async listEvents(query: EventQuery): Promise<EventPage> {
    const { calendarId = "primary", timeMin, timeMax, q, pageCursor, limit } = query ?? {};
    requireValid(matches(calendarId, calendarPattern) && typeof timeMin === "string" && typeof timeMax === "string" &&
      (q === undefined || typeof q === "string") &&
      (pageCursor === undefined || (matches(pageCursor, /^[\x21-\x7e]{1,4096}$/))) &&
      (limit === undefined || (Number.isInteger(limit) && limit >= 1 && limit <= 100)), "INVALID_ARGUMENT");
    const params = new URLSearchParams({ timeMin, timeMax });
    if (q !== undefined) params.set("q", q);
    if (pageCursor !== undefined) params.set("pageCursor", pageCursor);
    if (limit !== undefined) params.set("limit", String(limit));
    const result = object(await this.call(`${this.path}/calendars/${encodeURIComponent(calendarId)}/events?${params}`));
    requireValid(Array.isArray(result.events) && result.events.length <= 100 &&
      (result.nextPageCursor === undefined || matches(result.nextPageCursor, /^[\x21-\x7e]{1,4096}$/)));
    const events = result.events.map(decodeEventDetails);
    requireValid(events.every(event => calendarId === "primary" || event.ref.calendarId === calendarId));
    return { events, ...(result.nextPageCursor === undefined ? {} : { nextPageCursor: result.nextPageCursor as string }) };
  }

  private async listInstances(ref: EventRef, query: InstanceQuery = {}): Promise<EventPage> {
    const { timeMin, timeMax, pageCursor, limit } = query ?? {};
    requireValid(ref && matches(ref.calendarId, calendarPattern) && matches(ref.eventId, eventPattern) &&
      optionalText(timeMin) && optionalText(timeMax) &&
      (pageCursor === undefined || matches(pageCursor, /^[\x21-\x7e]{1,4096}$/)) &&
      (limit === undefined || (Number.isInteger(limit) && limit >= 1 && limit <= 100)), "INVALID_ARGUMENT");
    const params = new URLSearchParams();
    if (timeMin !== undefined) params.set("timeMin", timeMin);
    if (timeMax !== undefined) params.set("timeMax", timeMax);
    if (pageCursor !== undefined) params.set("pageCursor", pageCursor);
    if (limit !== undefined) params.set("limit", String(limit));
    const search = params.size ? `?${params}` : "";
    const path = `${this.path}/calendars/${encodeURIComponent(ref.calendarId)}/events/${encodeURIComponent(ref.eventId)}`;
    const result = object(await this.call(`${path}/instances${search}`));
    requireValid(Array.isArray(result.events) && result.events.length <= 100 &&
      (result.nextPageCursor === undefined || matches(result.nextPageCursor, /^[\x21-\x7e]{1,4096}$/)));
    const events = result.events.map(decodeEventDetails);
    requireValid(events.every(event => (ref.calendarId === "primary" || event.ref.calendarId === ref.calendarId) &&
      event.recurringEventId === ref.eventId));
    return { events, ...(result.nextPageCursor === undefined ? {} : { nextPageCursor: result.nextPageCursor as string }) };
  }

  private async getEvent(ref: EventRef): Promise<EventDetails> {
    requireValid(ref && matches(ref.calendarId, calendarPattern) && matches(ref.eventId, eventPattern), "INVALID_ARGUMENT");
    const path = `${this.path}/calendars/${encodeURIComponent(ref.calendarId)}/events/${encodeURIComponent(ref.eventId)}`;
    const event = decodeEventDetails(await this.call(path));
    requireValid((ref.calendarId === "primary" || event.ref.calendarId === ref.calendarId) && event.ref.eventId === ref.eventId);
    return event;
  }

  private async rsvp(ref: EventRef, status: Rsvp, ifMatch?: string, comment?: string) {
    validateRsvp(ref, status, ifMatch, comment);
    const path = `${this.path}/calendars/${encodeURIComponent(ref.calendarId)}/events/${encodeURIComponent(ref.eventId)}/rsvp`;
    const event = decodeEvent(await this.call(path, { method: "PUT", body: { status, comment }, ifMatch }));
    requireValid(event.ref.calendarId === ref.calendarId && event.ref.eventId === ref.eventId);
    return event;
  }

  private async createEvent(calendarId: string, input: CreateEventInput, options: CreateEventOptions) {
    requireValid(matches(calendarId, calendarPattern) && matches(options?.idempotencyKey, /^[A-Za-z0-9_-]{1,128}$/) &&
      input && typeof input.title === "string" && typeof input.start === "string" && typeof input.end === "string" &&
      (input.showAs === undefined || input.showAs === "busy" || input.showAs === "free") &&
      (input.guests === undefined || (Array.isArray(input.guests) && input.guests.length <= 12 &&
        input.guests.every(email => typeof email === "string"))) &&
      (input.rooms === undefined || (Array.isArray(input.rooms) && input.rooms.length <= 4 &&
        input.rooms.every(email => typeof email === "string"))) &&
      optionalText(input.description) && optionalText(input.location) &&
      (input.conference === undefined || input.conference === "meet") &&
      (options.notifyGuests === undefined || typeof options.notifyGuests === "boolean") &&
      (!input.guests?.length || options.notifyGuests !== undefined), "INVALID_ARGUMENT");
    const path = `${this.path}/calendars/${encodeURIComponent(calendarId)}/events`;
    const event = decodeEvent(await this.call(path, {
      method: "POST", body: { ...input, notifyGuests: options.notifyGuests }, idempotencyKey: options.idempotencyKey,
    }));
    requireValid(calendarId === "primary" || event.ref.calendarId === calendarId);
    return event;
  }

  private async updateEvent(ref: EventRef, patch: UpdateEventPatch, options: ManageEventOptions) {
    const guestList = (value: unknown) => value === undefined ||
      (Array.isArray(value) && value.length <= 12 && value.every(email => typeof email === "string"));
    requireValid(patch && Object.values(patch).some(value => value !== undefined) &&
      (patch.title === undefined || typeof patch.title === "string") &&
      ((patch.start === undefined && patch.end === undefined) ||
        (typeof patch.start === "string" && typeof patch.end === "string")) &&
      optionalText(patch.description) && optionalText(patch.location) &&
      guestList(patch.addGuests) && guestList(patch.removeGuests) &&
      (!(patch.addGuests?.length || patch.removeGuests?.length) || options?.notifyGuests !== undefined), "INVALID_ARGUMENT");
    const { title, start, end, description, location, addGuests, removeGuests } = patch;
    return this.manageEvent(ref, options, { title, start, end, description, location, addGuests, removeGuests });
  }

  private async manageEvent(ref: EventRef, options: ManageEventOptions, patch?: UpdateEventPatch) {
    const ifMatch = options?.ifMatch;
    validateManagement(ref, ifMatch);
    const notifyGuests = options?.notifyGuests;
    requireValid(notifyGuests === undefined || typeof notifyGuests === "boolean", "INVALID_ARGUMENT");
    const path = `${this.path}/calendars/${encodeURIComponent(ref.calendarId)}/events/${encodeURIComponent(ref.eventId)}`;
    const event = decodeEvent(await this.call(patch ? path : path + "/cancel", {
      method: patch ? "PATCH" : "POST", body: { ...patch, notifyGuests }, ifMatch,
    }));
    requireValid(event.ref.calendarId === ref.calendarId && event.ref.eventId === ref.eventId &&
      (patch ? event.status !== "cancelled" && event.version !== undefined : event.status === "cancelled"));
    return event;
  }

  async start() {
    if (this.run) throw new CalendarError("INVALID_STATE");
    let accept!: () => void;
    let reject!: (error: CalendarError) => void;
    const ready = new Promise<void>((resolve, fail) => { accept = resolve; reject = fail; });
    const run: Run = { intake: new AbortController(), ack: new AbortController(), abandoned: false, accept, reject };
    this.run = run;
    run.done = this.listen(run).finally(() => { this.run = undefined; });
    const timer = new AbortController();
    try {
      await Promise.race([ready, delay(35_000, undefined, { signal: timer.signal }).then(() => {
        throw new CalendarError("NETWORK_TIMEOUT");
      })]);
    } catch (error) {
      await this.stop({ drainMs: 0 });
      throw error;
    } finally {
      timer.abort();
    }
  }

  async stop({ drainMs = 10_000 }: { drainMs?: number } = {}) {
    requireValid(Number.isInteger(drainMs) && drainMs >= 0 && drainMs <= 60_000, "INVALID_ARGUMENT");
    const run = this.run;
    if (!run) return;
    run.intake.abort();
    if (this.handlerScope.getStore() === run) return;
    const timer = new AbortController();
    try {
      await Promise.race([run.done, delay(drainMs, undefined, { signal: timer.signal }).then(() => {
        run.abandoned = true;
        run.ack.abort();
      })]);
    } finally {
      timer.abort();
    }
  }

  private async emit(event: AnyEvent, run: Run, strict: boolean) {
    for (const handler of [...(this.handlers.get(event.type) ?? [])]) {
      if (run.abandoned || (!strict && run.intake.signal.aborted)) return;
      try {
        await this.handlerScope.run(run, () => handler(event));
      } catch {
        if (strict) throw new CalendarError("HANDLER_FAILED");
      }
    }
  }

  private async process(notification: Notification, run: Run) {
    if (!this.processed.has(notification.notificationId)) {
      await this.emit(notification, run, true);
      if (run.abandoned) return;
      this.processed.add(notification.notificationId);
      if (this.processed.size > 1024) this.processed.delete(this.processed.values().next().value!);
    }
    if (run.abandoned) return;
    const result = await this.call(this.reader + "/ack", {
      method: "POST", body: { cursor: notification.cursor }, signal: run.ack.signal,
    });
    requireValid(result === undefined);
  }

  private async listen(run: Run) {
    const signal = run.intake.signal;
    let ready = false;
    let attempt = 0;
    try {
      while (!signal.aborted) {
        try {
          let opened = false;
          for await (const frame of stream(this.base, this.reader + "/stream", this.credential, signal, this.send)) {
            if (signal.aborted) break;
            if (frame.type === "heartbeat") {
              if (opened) attempt = 0;
              continue;
            }
            if (frame.type === "ready") {
              requireValid(!opened);
              object(frameData(frame.data));
              opened = ready = true;
              run.accept();
              await this.emit({ type: "connection.ready" }, run, false);
              continue;
            }
            if (frame.type === "error") {
              const data = object(frameData(frame.data));
              requireValid(typeof data.status === "number" && Number.isInteger(data.status) && data.status >= 400 && data.status <= 599);
              throw responseError(data, data.status, data.requestId, data.retryAfter);
            }
            requireValid(opened && frame.type === "notification");
            await this.process(decodeNotification(frameData(frame.data), this.connectionId), run);
            attempt = 0;
          }
        } catch (cause) {
          if (signal.aborted) break;
          let error = cause instanceof CalendarError ? cause : new CalendarError("INVALID_RESPONSE");
          if (error.code === "CURSOR_EXPIRED") {
            // Reset only after the gap handlers succeed, so a crash in between reports the gap again.
            try {
              await this.emit({ type: "connection.gap", reason: "cursor_expired", error }, run, true);
              if (run.abandoned || signal.aborted) break;
              requireValid(await this.call(this.reader + "/reset", { method: "POST", signal: run.ack.signal }) === undefined);
              attempt = 0;
              continue;
            } catch (failure) {
              if (signal.aborted) break;
              error = failure instanceof CalendarError ? failure : new CalendarError("INVALID_RESPONSE");
            }
          }
          if (!retryable(error)) {
            if (!ready) run.reject(error);
            await this.emit(terminal(error), run, false);
            return;
          }
          attempt++;
          const wait = error.retryAfter ? error.retryAfter * 1000 : Math.min(250 * 2 ** Math.min(attempt - 1, 7), 30_000);
          await this.emit({ type: "connection.reconnecting", attempt, delayMs: wait, code: error.code }, run, false);
          await delay(wait, undefined, { signal }).catch(() => {});
        }
      }
    } finally {
      if (!ready) run.reject(new CalendarError("INVALID_STATE"));
    }
  }
}
