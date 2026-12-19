import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { CalendarClient, CalendarError, decodeNotification, isRetryable } from "gabriel-calendar";

const fixture = JSON.parse(await readFile(new URL("../../../spec/fixtures/mvp.json", import.meta.url), "utf8"));
const credential = () => randomBytes(32).toString("base64url");
const isError = code => error => error instanceof CalendarError && error.code === code;

test("shared wire fixture decodes and rejects invalid envelopes", () => {
  for (const notice of Object.values(fixture.notifications)) {
    assert.deepEqual(decodeNotification(notice, fixture.connectionId), notice);
  }
  for (const notice of fixture.invalidNotifications) assert.throws(() => decodeNotification(notice), isError("INVALID_RESPONSE"));
});

async function harness(t, steps) {
  const credentials = { enrollment: credential(), session: credential(), grant: credential() };
  const remaining = [...steps];
  let failure;
  const server = createServer((req, res) => {
    void (async () => {
      const step = remaining.shift();
      assert(step, "unexpected HTTP request");
      assert.equal(req.url, step.path);
      assert.equal(req.method, step.method);
      assert(req.headers.authorization === "Bearer " + credentials[step.auth ?? "grant"]);
      assert.equal(req.headers["if-match"], step.ifMatch);
      assert.equal(req.headers["idempotency-key"], step.idempotencyKey);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.deepEqual(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined, step.body);
      if (step.status === 0) return req.socket.destroy();
      if (step.retryAfter) res.setHeader("Retry-After", step.retryAfter);
      res.setHeader("X-Request-Id", fixture.requestId);
      if (step.stream) {
        assert.equal(req.headers.accept, "text/event-stream");
        res.setHeader("Content-Type", "text/event-stream");
        const frame = (kind, payload) => `event: ${kind}\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`;
        const content = ": synthetic heartbeat\r\n\r\n" + frame("ready", {}) +
          step.stream.map(key => frame("notification", fixture.notifications[key])).join("") +
          (step.streamError ? frame("error", step.streamError) : "");
        res.writeHead(step.status);
        for (let offset = 0; offset < content.length; offset += 53) res.write(content.slice(offset, offset + 53));
        return res.end();
      }
      res.setHeader("Content-Type", "application/json");
      const payload = step.issueSession ? { ...step.payload, sessionCredential: credentials.session } :
        step.grant ? { ...step.payload, credential: credentials.grant } : step.payload;
      res.writeHead(step.status).end(JSON.stringify(payload));
    })().catch(error => {
      failure = error;
      res.writeHead(500).end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
    assert.ifError(failure);
    assert.equal(remaining.length, 0);
  });
  return { baseUrl: "http://127.0.0.1:" + server.address().port, token: credentials.enrollment, grant: credentials.grant };
}

test("shared SSE lifecycle, failed handler, lost ack, reconnect, gaps and writes", { timeout: 8000 }, async t => {
  const { baseUrl, token, grant } = await harness(t, fixture.steps);
  const client = await CalendarClient.connect({
    baseUrl, token,
    openBrowser: url => assert.equal(url, "https://consent.example.invalid/authorize"),
    saveGrant: saved => assert(saved.credential === grant),
  });
  assert.equal(client.consumerId, fixture.consumerId);
  const { notifyGuests, ...createInput } = fixture.createInput;
  const createOptions = { idempotencyKey: fixture.createKey, notifyGuests };
  await assert.rejects(client.events.create("primary", createInput, { idempotencyKey: fixture.createKey }),
    isError("INVALID_ARGUMENT"));
  const created = await client.events.create("primary", createInput, createOptions);
  assert.equal(created.title, fixture.createInput.title);
  assert.equal(created.ref.eventId, "syntheticcreated");
  await assert.rejects(client.events.create("primary", { ...createInput, title: "Changed appointment" }, createOptions),
    isError("IDEMPOTENCY_CONFLICT"));
  await assert.rejects(client.events.update(created.ref, { start: fixture.updateInput.start }, { ifMatch: created.version }),
    isError("INVALID_ARGUMENT"));
  const updated = await client.events.update(created.ref, fixture.updateInput, { ifMatch: created.version, notifyGuests: false });
  assert.equal(updated.start.dateTime, fixture.updateInput.start);
  await assert.rejects(client.events.cancel(created.ref, { ifMatch: created.version, notifyGuests: true }), isError("VERSION_CONFLICT"));
  assert.equal((await client.events.cancel(updated.ref, { ifMatch: updated.version, notifyGuests: true })).status, "cancelled");
  const { events: [event] } = await client.events.listInvitations();
  assert.equal(event.myResponse, "needsAction");
  const reply = await client.events.rsvp(event.ref, "tentative", { ifMatch: event.version });
  assert.equal(reply.myResponse, "tentative");
  await assert.rejects(client.events.rsvp(event.ref, "tentative", { ifMatch: '"stale"' }), error => {
    assert(isError("VERSION_CONFLICT")(error));
    assert.equal(error.requestId, fixture.requestId);
    return true;
  });
  const retries = [];
  const processed = [];
  let first = true;
  client.on("connection.reconnecting", event => { retries.push([event.code, event.delayMs]); });
  client.on("invitation.received", event => {
    if (first) { first = false; throw new Error("Synthetic handler failure"); }
    processed.push(event.notificationId);
  });
  client.on("event.rsvp_changed", event => { processed.push(event.notificationId); });
  const gaps = [];
  client.on("connection.gap", event => {
    if (event.reason === "provider_cursor_expired") processed.push(event.notificationId);
    else gaps.push(event.error.code);
  });
  // After the expired cursor's gap, the listener resets the cursor and resumes until the auth failure.
  const auth = new Promise(resolve => client.on("auth.required", resolve));
  await client.start();
  assert.equal((await auth).error.code, "AUTH_REQUIRED");
  await client.stop();
  assert.deepEqual(gaps, ["CURSOR_EXPIRED"]);
  assert.deepEqual(retries, fixture.expectedRetries);
  assert.deepEqual(processed, Object.values(fixture.notifications).filter(event => event.type !== "event.cancelled")
    .map(event => event.notificationId));
});

test("feature consent keeps the existing consumer and reports partial consent", { timeout: 3000 }, async t => {
  const { baseUrl, grant } = await harness(t, fixture.featureAuthorizationSteps);
  const { connectionId, consumerId } = fixture;
  const client = new CalendarClient({ baseUrl, connectionId, consumerId, getCredential: () => grant });
  await assert.rejects(client.authorizeFeatures(["rooms", "rooms"]), isError("INVALID_ARGUMENT"));
  assert.deepEqual(await client.authorizeFeatures(["rooms", "freebusy"], {
    openBrowser: url => assert.equal(url, "https://consent.example.invalid/authorize"),
  }), ["freebusy"]);
  assert.equal(client.consumerId, consumerId);
});

test("adding a consumer returns a new grant on the same connection", { timeout: 3000 }, async t => {
  const { baseUrl, grant } = await harness(t, fixture.addConsumerSteps);
  const { connectionId, consumerId } = fixture;
  const client = new CalendarClient({ baseUrl, connectionId, consumerId, getCredential: () => grant });
  const added = await client.addConsumer();
  assert.deepEqual({ ...added }, { connectionId, consumerId: fixture.addedConsumerId, credential: grant });
  await assert.rejects(client.addConsumer(), isError("INVALID_RESPONSE"), "the server must not return this consumer");
});

test("an older server cannot silently request all scopes", { timeout: 3000 }, async t => {
  const [step] = fixture.steps;
  const { requestedFeatures, ...payload } = step.payload;
  const { baseUrl, token } = await harness(t, [{ ...step, payload }]);
  await assert.rejects(CalendarClient.connect({ baseUrl, token, openBrowser: () => assert.fail("OAuth was opened") }),
    isError("SELECTIVE_OAUTH_UNSUPPORTED"));
});

test("initial auth failure surfaces a typed error", { timeout: 3000 }, async t => {
  const { connectionId, consumerId } = fixture;
  const path = `/v1/connections/${connectionId}/consumers/${consumerId}/stream`;
  const { baseUrl, grant } = await harness(t, [{ method: "GET", path, status: 401, payload: fixture.authError }]);
  const client = new CalendarClient({ baseUrl, connectionId, consumerId, getCredential: () => grant });
  let auth;
  client.on("auth.required", ({ error }) => { auth = error.code; });
  await assert.rejects(client.start(), isError("AUTH_REQUIRED"));
  assert.equal(auth, "AUTH_REQUIRED");
});

test("stop drains the current handler and leaves the remaining frames unacknowledged", { timeout: 3000 }, async t => {
  const { connectionId, consumerId } = fixture;
  const { baseUrl, grant } = await harness(t, fixture.drainSteps);
  const client = new CalendarClient({ baseUrl, connectionId, consumerId, getCredential: () => grant });
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  let signalEntered;
  const entered = new Promise(resolve => { signalEntered = resolve; });
  client.on("invitation.received", async () => { signalEntered(); await blocked; });
  let second = false;
  client.on("event.rsvp_changed", () => { second = true; });
  await client.start();
  await entered;
  const drained = client.stop();
  release();
  await drained;
  assert.equal(second, false);
});

test("rooms, free/busy, missing scopes and room bookings", { timeout: 3000 }, async t => {
  const { connectionId, consumerId } = fixture;
  const { baseUrl, grant } = await harness(t, fixture.featureSteps);
  const client = new CalendarClient({ baseUrl, connectionId, consumerId, getCredential: () => grant });
  assert.deepEqual(await client.rooms.list(), fixture.rooms);
  assert.deepEqual(await client.rooms.listBuildings(), fixture.buildings);
  await assert.rejects(client.freebusy.query({ ...fixture.freeBusyQuery, calendars: [] }), isError("INVALID_ARGUMENT"));
  assert.deepEqual(await client.freebusy.query(fixture.freeBusyQuery), fixture.freeBusy);
  await assert.rejects(client.freebusy.query(fixture.freeBusyQuery), error => {
    assert(isError("INSUFFICIENT_SCOPE")(error));
    assert.equal(error.status, 403);
    assert.deepEqual(error.missingScopes, ["https://www.googleapis.com/auth/calendar.freebusy"]);
    return true;
  });
  const booked = await client.events.create("primary", fixture.roomCreateInput, { idempotencyKey: fixture.roomCreateKey });
  assert.equal(booked.ref.eventId, "syntheticroom");
  await assert.rejects(client.events.get({ calendarId: booked.ref.calendarId }), isError("INVALID_ARGUMENT"));
  const latest = await client.events.get(booked.ref);
  assert.equal(latest.version, '"replied"');
});

test("event list pages and full event details", { timeout: 3000 }, async t => {
  const { connectionId, consumerId } = fixture;
  const { baseUrl, grant } = await harness(t, fixture.eventSteps);
  const client = new CalendarClient({ baseUrl, connectionId, consumerId, getCredential: () => grant });
  await assert.rejects(client.events.list({ timeMin: fixture.eventQuery.timeMin }), isError("INVALID_ARGUMENT"));
  const first = await client.events.list(fixture.eventQuery);
  assert.deepEqual(first, { events: [fixture.eventDetails[0]], nextPageCursor: "synthetic-page-2" });
  const second = await client.events.list({ ...fixture.eventQuery, pageCursor: first.nextPageCursor });
  assert.deepEqual(second, { events: [fixture.eventDetails[1]] });
  await assert.rejects(client.events.list({ ...fixture.eventQuery, pageCursor: first.nextPageCursor }),
    isError("INVALID_ARGUMENT"));
  assert.deepEqual(await client.events.get(fixture.eventDetails[0].ref), fixture.eventDetails[0]);
});

test("recurring series rule, instances and one answer for the whole series", { timeout: 3000 }, async t => {
  const { connectionId, consumerId } = fixture;
  const { baseUrl, grant } = await harness(t, fixture.seriesSteps);
  const client = new CalendarClient({ baseUrl, connectionId, consumerId, getCredential: () => grant });
  const series = fixture.seriesDetails;
  const read = await client.events.get(series.ref);
  assert.deepEqual(read, series);
  assert.deepEqual(read.recurrence, ["RRULE:FREQ=MONTHLY;BYMONTHDAY=3;COUNT=6", "EXDATE:20300503T020000Z"]);
  for (const query of [{ limit: 0 }, { limit: 101 }, { timeMin: 7 }, { pageCursor: "a b" }]) {
    await assert.rejects(client.events.listInstances(series.ref, query), isError("INVALID_ARGUMENT"), JSON.stringify(query));
  }
  await assert.rejects(client.events.listInstances({ calendarId: series.ref.calendarId, eventId: "a/b" }),
    isError("INVALID_ARGUMENT"));
  const first = await client.events.listInstances(series.ref, fixture.instanceQuery);
  assert.deepEqual(first, { events: fixture.seriesInstances.slice(0, 2), nextPageCursor: "synthetic-instances-2" });
  assert(first.events.every(event => event.recurrence === undefined && event.recurringEventId === series.ref.eventId));
  const second = await client.events.listInstances(series.ref, { ...fixture.instanceQuery, pageCursor: first.nextPageCursor });
  assert.deepEqual(second, { events: [fixture.seriesInstances[2]] });
  assert.equal(second.events[0].status, "cancelled");
  await assert.rejects(client.events.listInstances(fixture.eventDetails[0].ref), isError("INVALID_ARGUMENT"));
  await assert.rejects(client.events.listInstances(series.ref), isError("INVALID_RESPONSE"), "an instance of another series");
  await assert.rejects(client.events.get(series.ref), isError("INVALID_RESPONSE"), "a malformed rule");
  const answered = await client.events.rsvp(series.ref, "accepted", { ifMatch: series.version });
  assert.deepEqual([answered.ref, answered.myResponse, answered.recurrence], [series.ref, "accepted", undefined]);
});

test("meeting details, guest changes, RSVP comments and the retry contract", { timeout: 3000 }, async t => {
  const { connectionId, consumerId } = fixture;
  const { baseUrl, grant } = await harness(t, fixture.writeSteps);
  const client = new CalendarClient({ baseUrl, connectionId, consumerId, getCredential: () => grant });
  const options = { idempotencyKey: fixture.meetingKey };
  await assert.rejects(client.events.create("primary", { ...fixture.meetingInput, conference: "zoom" }, options),
    isError("INVALID_ARGUMENT"));
  const pending = await client.events.create("primary", fixture.meetingInput, options).catch(error => error);
  assert(isRetryable(pending) && pending.code === "SYNC_PENDING" && pending.retryAfter === 2);
  const meeting = await client.events.create("primary", fixture.meetingInput, options);
  assert.equal(meeting.location, fixture.meetingInput.location);
  await assert.rejects(client.events.update(meeting.ref, fixture.guestUpdate, { ifMatch: meeting.version }),
    isError("INVALID_ARGUMENT"));
  const unknown = await client.events.update(meeting.ref, fixture.guestUpdate, { ifMatch: meeting.version, notifyGuests: true })
    .catch(error => error);
  assert(unknown.code === "OUTCOME_UNKNOWN" && !isRetryable(unknown));
  const updated = await client.events.update(meeting.ref, fixture.guestUpdate, { ifMatch: meeting.version, notifyGuests: true });
  assert.equal(updated.attendeeCount, 1);
  const invite = { calendarId: "guest@example.invalid", eventId: "sampleinvite" };
  const reply = await client.events.rsvp(invite, "accepted", { ifMatch: '"v2"', comment: fixture.rsvpComment });
  assert.equal(reply.myResponse, "accepted");
  for (const code of ["NETWORK_ERROR", "PROVIDER_UNAVAILABLE", "INTERNAL", "RATE_LIMITED", "SYNC_PENDING", "CONNECTION_BUSY"]) {
    assert(isRetryable(new CalendarError(code)), code);
  }
  for (const code of ["OUTCOME_UNKNOWN", "VERSION_CONFLICT", "CURSOR_EXPIRED", "AUTH_REQUIRED", "INVALID_ARGUMENT"]) {
    assert(!isRetryable(new CalendarError(code)), code);
  }
  assert(!isRetryable(new Error("NETWORK_ERROR")));
});

const { FakeCalendarService } = await import("gabriel-calendar/testing");

function until(predicate) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > 2000) return reject(new Error("Timed out"));
      setTimeout(check, 5);
    };
    check();
  });
}

test("the in-memory fake serves queries, scripted pushes, acknowledgements and errors", { timeout: 5000 }, async () => {
  const [detailed, declined] = fixture.eventDetails;
  const fake = new FakeCalendarService({ calendarId: detailed.ref.calendarId, features: ["rooms"], rooms: fixture.rooms,
    events: [detailed, declined, fixture.notifications.invitation.event] });
  const client = new CalendarClient(fake.clientOptions());
  const page = await client.events.list({ ...fixture.eventQuery, limit: 1 });
  assert.deepEqual(page.events, [detailed]);
  assert.deepEqual((await client.events.list({ ...fixture.eventQuery, pageCursor: page.nextPageCursor })).events, [declined]);
  assert.deepEqual(await client.events.get(detailed.ref), detailed);
  assert.deepEqual(await client.rooms.list(), fixture.rooms);
  await assert.rejects(client.freebusy.query(fixture.freeBusyQuery), error => {
    assert(isError("INSUFFICIENT_SCOPE")(error));
    assert.deepEqual(error.missingScopes, ["https://www.googleapis.com/auth/calendar.freebusy"]);
    return true;
  });
  fake.failNext("events.get", { code: "PROVIDER_UNAVAILABLE", retryAfter: 2 });
  await assert.rejects(client.events.get(detailed.ref), error => error.code === "PROVIDER_UNAVAILABLE" &&
    error.status === 503 && error.retryAfter === 2);

  const received = [];
  let fail = true;
  client.on("invitation.received", event => {
    if (fail) { fail = false; throw new Error("Synthetic handler failure"); }
    received.push(event);
  });
  client.on("event.rsvp_changed", event => { received.push(event); });
  await client.start();
  const { invitation } = fixture.notifications;
  const pushed = fake.notify({ type: "invitation.received", event: invitation.event, changedFields: invitation.changedFields });
  await until(() => fake.acknowledged.includes(pushed.notificationId));
  assert.deepEqual(received.map(event => [event.type, event.origin]), [["invitation.received", "other"]]);
  assert.deepEqual(received[0].event, invitation.event);

  fake.failNext("ack", { code: "PROVIDER_UNAVAILABLE" });
  const [{ events: [pending] }] = [await client.events.listInvitations()];
  const answered = await client.events.rsvp(pending.ref, "declined", { ifMatch: pending.version });
  assert.equal(answered.myResponse, "declined");
  await until(() => fake.pending().length === 0);
  assert.deepEqual(received.slice(1).map(event => [event.type, event.origin, event.event.version]),
    [["event.rsvp_changed", "this_consumer", answered.version]]);
  await assert.rejects(client.events.rsvp(pending.ref, "accepted", { ifMatch: pending.version }), isError("VERSION_CONFLICT"));
  await client.stop();

  const gaps = [];
  client.on("connection.gap", event => { gaps.push(event.reason); });
  await client.start();
  const skipped = fake.notify({ type: "event.updated", event: detailed, changedFields: ["title"] });
  fake.expireCursor();
  await until(() => fake.requests.some(request => request.operation === "reset") && fake.pending().length === 0);
  assert.deepEqual(gaps, ["cursor_expired"]);
  assert(!fake.acknowledged.includes(skipped.notificationId));
  const resumed = fake.notify({ type: "event.rsvp_changed", event: declined });
  await until(() => fake.acknowledged.includes(resumed.notificationId));
  await client.stop();
});

test("the in-memory fake writes meeting details, guest changes and RSVP comments", { timeout: 3000 }, async () => {
  const invitation = { ...fixture.notifications.invitation.event,
    attendees: [{ email: "guest@example.invalid", responseStatus: "needsAction", self: true }] };
  const fake = new FakeCalendarService({ calendarId: "guest@example.invalid", events: [invitation], echoWrites: false });
  const client = new CalendarClient(fake.clientOptions());
  const meeting = await client.events.create("primary", fixture.meetingInput, { idempotencyKey: fixture.meetingKey });
  const details = await client.events.get(meeting.ref);
  assert.equal(details.description, fixture.meetingInput.description);
  assert.match(details.hangoutLink, /^https:\/\/meet\.example\.invalid\//);
  assert.equal(details.conference.entryPoints[0].uri, details.hangoutLink);
  await assert.rejects(client.events.update(meeting.ref, { addGuests: ["attendee@example.invalid"] },
    { ifMatch: meeting.version }), isError("INVALID_ARGUMENT"));
  const invited = await client.events.update(meeting.ref, { addGuests: ["attendee@example.invalid"], location: "" },
    { ifMatch: meeting.version, notifyGuests: false });
  assert.equal(invited.attendeeCount, 1);
  assert.equal(invited.location, undefined);
  const removed = await client.events.update(meeting.ref, { removeGuests: ["attendee@example.invalid"] },
    { ifMatch: invited.version, notifyGuests: true });
  assert.equal(removed.attendeeCount, 0);
  await client.events.rsvp(invitation.ref, "accepted", { comment: fixture.rsvpComment });
  const self = (await client.events.get(invitation.ref)).attendees.find(attendee => attendee.self);
  assert.deepEqual([self.responseStatus, self.comment], ["accepted", fixture.rsvpComment]);
});

test("the in-memory fake lists a series' instances and answers the whole series", { timeout: 3000 }, async () => {
  const series = fixture.seriesDetails;
  const fake = new FakeCalendarService({ calendarId: series.ref.calendarId,
    events: [series, ...fixture.seriesInstances, fixture.eventDetails[0]] });
  const client = new CalendarClient(fake.clientOptions());
  assert.deepEqual((await client.events.get(series.ref)).recurrence, series.recurrence);
  const listed = await client.events.list({ timeMin: "2030-01-01T00:00:00Z", timeMax: "2030-12-31T00:00:00Z" });
  assert(!listed.events.some(event => event.ref.eventId === series.ref.eventId), "a list returns instances, not the series");
  const all = await client.events.listInstances(series.ref);
  assert.deepEqual(all, { events: fixture.seriesInstances });
  const first = await client.events.listInstances(series.ref, { limit: 2 });
  assert.deepEqual(first.events, fixture.seriesInstances.slice(0, 2));
  assert.deepEqual((await client.events.listInstances(series.ref, { limit: 2, pageCursor: first.nextPageCursor })).events,
    [fixture.seriesInstances[2]]);
  assert.deepEqual((await client.events.listInstances(series.ref, { timeMin: "2030-02-01T00:00:00Z",
    timeMax: "2030-03-01T00:00:00Z" })).events, [fixture.seriesInstances[1]]);
  await assert.rejects(client.events.listInstances(series.ref, { timeMin: "2030-03-01T00:00:00Z",
    timeMax: "2030-02-01T00:00:00Z" }), isError("INVALID_ARGUMENT"));
  await assert.rejects(client.events.listInstances(fixture.eventDetails[0].ref), isError("INVALID_ARGUMENT"));
  await assert.rejects(client.events.listInstances(fixture.seriesInstances[0].ref), isError("INVALID_ARGUMENT"));
  await assert.rejects(client.events.listInstances({ ...series.ref, eventId: "absentseries" }), isError("NOT_FOUND"));
  fake.failNext("events.listInstances", { code: "PROVIDER_UNAVAILABLE", retryAfter: 1 });
  await assert.rejects(client.events.listInstances(series.ref), isError("PROVIDER_UNAVAILABLE"));

  await assert.rejects(client.events.rsvp(series.ref, "accepted", { ifMatch: '"stale"' }), isError("VERSION_CONFLICT"));
  const answered = await client.events.rsvp(series.ref, "accepted", { ifMatch: series.version });
  assert.equal(answered.myResponse, "accepted");
  assert.deepEqual((await client.events.listInstances(series.ref)).events.map(event => [event.status, event.myResponse]),
    [["confirmed", "accepted"], ["confirmed", "accepted"], ["cancelled", undefined]]);
  assert.deepEqual(fake.pending().map(notice => [notice.type, notice.ref.eventId, notice.origin]), [
    ["event.rsvp_changed", fixture.seriesInstances[0].ref.eventId, "other"],
    ["event.rsvp_changed", fixture.seriesInstances[1].ref.eventId, "other"],
  ]);
  fake.putEvent({ ...series, organizer: { email: series.ref.calendarId, self: true } });
  await assert.rejects(client.events.rsvp(series.ref, "declined"), isError("FORBIDDEN"));
});

test("the in-memory fake pairs a consumer and grants consented features", { timeout: 3000 }, async () => {
  const fake = new FakeCalendarService({ consentGrants: ["freebusy"] });
  const client = await CalendarClient.connect({ baseUrl: fake.baseUrl, token: fake.enrollmentToken, fetch: fake.fetch,
    openBrowser: url => assert.equal(url, "https://consent.example.invalid/authorize") });
  assert.equal(client.consumerId, fake.consumerId);
  assert.deepEqual(await client.getFeatures(), []);
  assert.deepEqual(await client.authorizeFeatures(["rooms", "freebusy"], { openBrowser: () => {} }), ["freebusy"]);
  const added = await client.addConsumer();
  assert.deepEqual(fake.addedConsumers, [added]);
  assert.equal(added.connectionId, fake.connectionId);
  assert.notEqual(added.consumerId, fake.consumerId);
  const created = await client.events.create("primary", fixture.roomCreateInput, { idempotencyKey: fixture.roomCreateKey });
  assert.deepEqual(await client.events.create("primary", fixture.roomCreateInput, { idempotencyKey: fixture.roomCreateKey }),
    created);
  const busy = await client.freebusy.query(fixture.freeBusyQuery);
  assert.deepEqual(Object.keys(busy.calendars), fixture.freeBusyQuery.calendars);
  assert.deepEqual(fake.pending().map(notice => [notice.type, notice.origin]), [["event.created", "this_consumer"]]);
});
