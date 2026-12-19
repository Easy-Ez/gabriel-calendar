# Gabriel Calendar SDK for Node.js

An ESM client for the Gabriel Calendar service. It connects a Google Calendar account, streams changes to the linked primary calendar over SSE, and supports pending invitations, RSVP, and single-event writes.

## Quick start

Use Node.js 22 or later. Ask the operator for the HTTPS base URL and the team enrollment token. If the app is External / Testing, your account must be on the Google OAuth test-user list. Supply the URL as `GABRIEL_BASE_URL` and inject `GABRIEL_ENROLLMENT_TOKEN` from your application's secret store.

```bash
npm install gabriel-calendar
```

Save this as `listen.mjs` and run `node listen.mjs`. On the first run, choose your approved Google account in the browser and allow access. On systems without a supported default browser launcher, pass an `openBrowser` callback to `connect()`.

```js
import { CalendarClient } from "gabriel-calendar";

const client = await CalendarClient.connect({
  baseUrl: process.env.GABRIEL_BASE_URL,
  token: process.env.GABRIEL_ENROLLMENT_TOKEN,
});

client.on("invitation.received", (notice) => {
  console.log(notice.type);
});

await client.start();
try {
  console.log("Listening for new invitations. Press Ctrl+C to stop.");
  await new Promise((resolve) => process.once("SIGINT", resolve));
} finally {
  await client.stop();
}
```

The first sync establishes the baseline. New invitations arrive over SSE. Use `client.events.listInvitations()` to query existing pending invitations after the initial sync. If the server returns `SYNC_PENDING`, retry after that sync completes.

## Resume a connection

Pass a `saveGrant` callback to `connect()` to store the returned `{ connectionId, consumerId, credential }` in your application's secret store. In later runs, load the same grant and use the constructor in place of `connect()`.

```js
import { CalendarClient } from "gabriel-calendar";

const client = new CalendarClient({
  baseUrl: process.env.GABRIEL_BASE_URL,
  connectionId: process.env.GABRIEL_CONNECTION_ID,
  consumerId: process.env.GABRIEL_CONSUMER_ID,
  getCredential: () => process.env.GABRIEL_CONSUMER_CREDENTIAL,
});
```

Register handlers and call `start()` as above. The SDK acknowledges notifications after the registered handlers succeed. Use `notificationId` to make handler side effects idempotent across restarts.

## Optional permissions

`connect()` requests the base calendar permissions. Pass `features: ["freebusy", "rooms"]` to request either or both optional features. To ask for a feature later, call `await client.authorizeFeatures(["rooms"])` on the active client. It opens Google consent and returns the available features. Check that the returned list contains the feature before calling its API. `await client.getFeatures()` reads the same information without opening the browser.

SDK v0.5 needs a service with migration 014 for new authorizations. Saved consumer grants can still be used across the upgrade.

## Client API

| What you want to do | Method |
| --- | --- |
| Authorize a Google account | `await CalendarClient.connect({ baseUrl, token, features, saveGrant })` |
| Check available optional features | `await client.getFeatures()` |
| Add permissions to an active connection | `await client.authorizeFeatures(["rooms"])` |
| Attach to a saved consumer | `new CalendarClient({ baseUrl, connectionId, consumerId, getCredential })` |
| Pair another consumer for a second process, without consent | `await client.addConsumer()` returns a grant to save |
| Register a handler | `client.on(type, handler)` returns an unsubscribe function |
| Start and stop SSE | `await client.start()` and `await client.stop()` |
| List pending invitations | `await client.events.listInvitations({ calendarId, pageCursor, limit })` |
| List events in a time range | `await client.events.list({ timeMin, timeMax, q, pageCursor, limit })` |
| Read an event with its guests, description and links | `await client.events.get(ref)` |
| List the instances of a recurring series, including cancelled ones | `await client.events.listInstances(seriesRef, { timeMin, timeMax, pageCursor, limit })` |
| Reply to an invitation or a whole recurring series, optionally with a note | `await client.events.rsvp(ref, status, { ifMatch, comment })` |
| Create an event with a description, location or Google Meet | `await client.events.create("primary", { title, start, end, description, location, conference: "meet" }, { idempotencyKey, notifyGuests })` |
| Update, invite or remove guests, or cancel | `await client.events.update(ref, { title, start, end, description, location, addGuests, removeGuests }, { ifMatch, notifyGuests })` or `await client.events.cancel(ref, { ifMatch, notifyGuests })` |
| Decide whether to retry a failed call | `isRetryable(error)` |
| List rooms and buildings | `await client.rooms.list()` and `await client.rooms.listBuildings()` |
| Query free/busy | `await client.freebusy.query({ timeMin, timeMax, calendars })` |

Register handlers for `invitation.received`, `event.created`, `event.updated`, `event.cancelled`, or `event.rsvp_changed`. RSVP accepts `accepted`, `tentative`, or `declined`. Use the `ref` and current `version` from the event snapshot when updating or cancelling. Guest replies and room booking responses change the version without a notification: after `VERSION_CONFLICT`, read the latest version with `events.get(ref)`.

Recurring meetings arrive as instances: notifications, `list()` and `listInvitations()` give each instance its own `ref` and the series ID in `recurringEventId`. Group by that ID to treat a series as one item. `events.get(seriesRef)` returns the series with its `recurrence` lines, `events.listInstances(seriesRef)` lists every instance in start order with your `myResponse`, and `events.rsvp(seriesRef, status)` answers the whole series. Each instance whose response changed then arrives as `event.rsvp_changed` with `origin: "other"`. Google does not document how a series reply treats instances the organizer changed or you answered one by one, so list the instances to check.

```js
const seriesRef = { calendarId: instance.ref.calendarId, eventId: instance.recurringEventId };
const series = await client.events.get(seriesRef);
await client.events.rsvp(seriesRef, "accepted", { ifMatch: series.version });
const { events } = await client.events.listInstances(seriesRef, { timeMin: "2030-01-01T00:00:00Z" });
```

The consumer grant supports writing to the linked primary calendar. Set `notifyGuests` explicitly to `true` or `false` when creating, updating or cancelling an event with guests, and when adding or removing guests. Rooms are not guests.

For example, reschedule an event you organize and ask Google to notify the guests. Use `false` to skip the notification request.

```js
await client.events.update(
  event.ref,
  { start: "2030-01-03T15:00:00+08:00", end: "2030-01-03T15:30:00+08:00" },
  { ifMatch: event.version, notifyGuests: true },
);
```

A Google Meet link is created with the event; read it with `events.get(ref)`:

```js
const meeting = await client.events.create("primary", {
  title: "Design review", start: "2030-01-03T15:00:00+08:00", end: "2030-01-03T15:30:00+08:00",
  description: "Agenda:\n- open questions", conference: "meet",
}, { idempotencyKey: "design-review-2030-01-03" });
const { hangoutLink } = await client.events.get(meeting.ref);
```

`isRetryable(error)` is `true` for `NETWORK_ERROR`, `NETWORK_TIMEOUT`, `PROVIDER_UNAVAILABLE`, `INTERNAL`, `RATE_LIMITED`, `SYNC_PENDING` and `CONNECTION_BUSY`. Wait `error.retryAfter` seconds when it is set, otherwise back off. Repeat a create with the same `idempotencyKey`, and an update or cancel with the same `ifMatch`. After `OUTCOME_UNKNOWN`, read the event before repeating an update.

If the listener stays offline longer than the service keeps notifications (7 days by default), it emits `connection.gap` with reason `cursor_expired`, then moves past the missed notifications and keeps listening. Query the current state in that handler.

Rooms and free/busy need extra Google permissions that the user can decline on the consent screen. Without the permission the call throws `CalendarError` with code `INSUFFICIENT_SCOPE` and the scope to request in `missingScopes`; reconnect the same account to grant it.

```js
const rooms = (await client.rooms.list()).filter(room => room.floorName === "7" && (room.capacity ?? 0) >= 6);
const { calendars } = await client.freebusy.query({
  timeMin: "2030-01-03T14:00:00+08:00",
  timeMax: "2030-01-03T18:00:00+08:00",
  calendars: ["primary", "colleague@example.invalid", ...rooms.map(room => room.email)],
});
const free = rooms.find(room => calendars[room.email]?.busy.length === 0 && !calendars[room.email]?.errors);
if (free) {
  await client.events.create("primary", {
    title: "Planning", start: "2030-01-03T15:00:00+08:00", end: "2030-01-03T15:30:00+08:00", rooms: [free.email],
  }, { idempotencyKey: "planning-2030-01-03" });
}
```

## Tests without network access

`gabriel-calendar/testing` exports `FakeCalendarService`, an in-memory service that runs the SDK over the real wire protocol. Seed events, push notifications, script errors and check acknowledgements:

```js
import { CalendarClient } from "gabriel-calendar";
import { FakeCalendarService } from "gabriel-calendar/testing";

const fake = new FakeCalendarService({ features: ["freebusy"] });
fake.putEvent({ ref: { eventId: "standup" }, title: "Standup",
  start: { dateTime: "2030-01-03T09:00:00Z" }, end: { dateTime: "2030-01-03T09:15:00Z" } });
const client = new CalendarClient(fake.clientOptions());
client.on("invitation.received", handleInvitation);
await client.start();
const notice = fake.notify({ type: "invitation.received", event: fake.getEvent("standup") });
fake.failNext("ack", { code: "PROVIDER_UNAVAILABLE" });
// After the handler runs, fake.acknowledged includes notice.notificationId.
```

Writes through the client queue a notification with `origin: "this_consumer"`, as the service does after its next sync. Store a series with `recurrence` and its instances with `recurringEventId` to use `listInstances()`; a reply to the series answers its live instances and queues `event.rsvp_changed` with `origin: "other"` for each one that changed. `fake.expireCursor()` simulates a consumer that stayed offline past retention. Pass `fetch` in `ClientOptions` to use any other HTTP layer.

[SDK method reference](https://github.com/Easy-Ez/gabriel-calendar/blob/main/spec/api.md#sdk-surface) · [Client examples](https://github.com/Easy-Ez/gabriel-calendar/blob/main/spec/api.md#sdk-examples) · [Service operator setup](https://github.com/Easy-Ez/gabriel-calendar/blob/main/docs/zh-CN/testing.md)
