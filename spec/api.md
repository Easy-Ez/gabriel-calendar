# SDK and HTTP API

One deployment serves one Google project and watches the primary calendar of each connected Google account. On OAuth consent, a **connection** binds the verified Google subject to its owned primary calendar. A **consumer** has an independent delivery checkpoint and scoped bearer credential. A connection can also read its Google Workspace room directory and query free/busy times when the account granted those permissions.

## HTTP endpoints

Use HTTPS and `Authorization: Bearer <credential>` on SDK routes. The team token can start an authorization session. The session credential from that response is required to read the session and redeem it once after consent. The consumer credential authorizes delivery, reads and supported writes on its linked primary calendar, and can add another consumer to the same connection. The `X-Request-Id` header accompanies every response, and responses use `Cache-Control: no-store`.

| Method and path | Authorization | Success |
| --- | --- | --- |
| `GET /healthz` | Public | `200` with `{ "status": "ok", "version": "0.7.0", "commit": "<sha>" }` when the migrated database is reachable. `version` is the release version in `sdks/node/package.json` when the service was built. `commit` is the 40-character Git commit it was built from, suffixed `-dirty` if tracked files had uncommitted changes, and is absent for a build outside Git |
| `POST /v1/connect-sessions` | Team enrollment token | `201` with `sessionId`, `sessionCredential`, `authorizationUrl` and `expiresAt`. Send `{"features":[]}` for base consent, or select `freebusy` and/or `rooms`. The response echoes explicit selections in `requestedFeatures`. An omitted selection keeps the legacy request for both features. |
| `POST /v1/connections/{connectionId}/authorize-features` | Bound consumer grant | `201` with the same session fields, including `requestedFeatures`. Supply at least one optional feature. The Google account and primary calendar must match the current connection. Poll the session as usual. |
| `GET /v1/connect-sessions/{sessionId}` | Matching session credential | `200` with `status` of `pending`, `connected` or `failed`, and `oauth` progress. A connected session includes `connectionId` |
| `POST /v1/connect-sessions/{sessionId}/consumer` | Matching session credential | `201` with `connectionId`, `consumerId` and `credential`. Empty request body. Only one redemption per completed pairing session. Feature upgrades use the existing consumer. |
| `POST /v1/connections/{connectionId}/consumers` | Bound consumer grant | `201` with `connectionId`, a new `consumerId` and its `credential`. Empty request body. Pairs another consumer with an active connection without a browser consent, for a second process that needs its own reader. |
| `GET /v1/google/oauth/callback` | One-time OAuth state and PKCE | `200` browser confirmation after linking. An expired or consumed state is rejected |
| `POST /v1/google/webhook` | Google channel headers | `204` for well-formed notifications, including duplicates and unmatched channels |
| `GET /v1/connections/{connectionId}` | Bound consumer grant | `200` with `connectionId`, `status`, `watchedCalendars`, `lastSyncAt`, `lastWebhookAt`, `watchExpiresAt`, `capabilities` and `onboarding` |
| `GET /v1/connections/{connectionId}/consumers/{consumerId}/stream` | Matching consumer grant | `200 text/event-stream`. The stream starts with `ready` and delivers ordered `notification` events |
| `GET /v1/connections/{connectionId}/consumers/{consumerId}/notifications?wait=25` | Matching consumer grant | Legacy HTTP long poll. `200` with `{ "notifications": [] }` or up to 25 ordered notifications. `wait` accepts 0–25 seconds and defaults to 0 |
| `POST /v1/connections/{connectionId}/consumers/{consumerId}/ack` | Matching consumer grant | `204` after advancing the contiguous processed prefix. The JSON body contains the last processed `cursor` |
| `POST /v1/connections/{connectionId}/consumers/{consumerId}/reset` | Matching consumer grant | `204`. Empty request body. After `CURSOR_EXPIRED`, moves the consumer's checkpoint to the newest notification. A consumer inside the retention window keeps its checkpoint |
| `GET /v1/connections/{connectionId}/calendars/{calendarId}/events?timeMin=…&timeMax=…` | Bound consumer grant | `200` with the full `events` Google reports in the range and optional `nextPageCursor`. Accepts `primary` or the canonical calendar ID. Optional `q` searches the events. Use `pageCursor` and `limit` (1–100, default 50) to paginate |
| `GET /v1/connections/{connectionId}/calendars/{calendarId}/events?rsvp=needsAction` | Bound consumer grant | `200` with pending invitation snapshots and optional `nextPageCursor`. Accepts `primary` or the canonical calendar ID. Use `pageCursor` and `limit` (1–100, default 50) to paginate |
| `POST /v1/connections/{connectionId}/calendars/{calendarId}/events` | Bound consumer grant | `201` with the Google-confirmed event. Accepts `primary` or the canonical ID of the connected primary calendar |
| `GET /v1/connections/{connectionId}/calendars/{calendarId}/events/{eventId}` | Bound consumer grant | `200` with the full event Google currently reports, including its current `version`, and `recurrence` for a recurring series. Accepts `primary` or the canonical ID of the connected primary calendar |
| `GET /v1/connections/{connectionId}/calendars/{calendarId}/events/{seriesId}/instances` | Bound consumer grant | `200` with the series' full instances, including cancelled ones, sorted by start, and optional `nextPageCursor`. Accepts `primary` or the canonical calendar ID. Optional `timeMin` and `timeMax`. Use `pageCursor` and `limit` (1–100, default 50) to paginate |
| `PATCH /v1/connections/{connectionId}/calendars/{calendarId}/events/{eventId}` | Bound consumer grant | `200` with the updated Google event snapshot and its new version |
| `POST /v1/connections/{connectionId}/calendars/{calendarId}/events/{eventId}/cancel` | Bound consumer grant | `200` with the event reference and `status: "cancelled"` after Google confirms deletion |
| `PUT /v1/connections/{connectionId}/calendars/{calendarId}/events/{eventId}/rsvp` | Bound consumer grant | `200` with Google's confirmed event snapshot. The event can be a recurring series, which answers the whole series. The JSON body contains `status`, one of `accepted`, `tentative` or `declined`, and optionally `comment`, a note to the organizer of up to 1,024 characters. Send the canonical calendar ID and optionally pass the event's `version` as `If-Match` |
| `GET /v1/connections/{connectionId}/rooms` | Bound consumer grant | `200` with `rooms`, the complete room directory of the account's Google Workspace organization |
| `GET /v1/connections/{connectionId}/buildings` | Bound consumer grant | `200` with `buildings` from the same directory |
| `POST /v1/connections/{connectionId}/freebusy` | Bound consumer grant | `200` with the busy periods of the requested calendars. The JSON body contains `timeMin`, `timeMax` and `calendars` |

Connection states are `active`, `auth_required` and `disconnected`. The timing fields are nullable RFC 3339 timestamps. For an active connection, `capabilities` reports `events.read`, `events.rsvp`, `events.create`, `events.update` and `events.cancel`, plus `freebusy.read` and `rooms.read` when the account granted the matching Google permission. When the initial baseline is pending, listing invitations, creating, updating and cancelling events return `SYNC_PENDING`. Reauthorization with the same Google subject and calendar preserves the connection ID and any unrevoked consumer. An active or authorization-required connection reserves its calendar to its linked subject. A new consumer starts at the beginning of the retained notification window.

### Administration

`GET /admin/login` shows the sign-in form. `POST /admin/login` accepts the form fields `username` (`admin`) and `password`, and on success sets a `__Host-` session cookie (`Secure`, `HttpOnly`, `SameSite=Strict`) that expires after 30 idle minutes or 12 hours. `POST /admin/logout` ends the session. Other admin routes require the session; an anonymous `GET` redirects to the sign-in form and any other anonymous request returns `401`. Admin POSTs require the service's own origin. Failed sign-ins lock the client address after 5 failures within 15 minutes, doubling up to 1 hour, and all sign-ins pause for up to 15 minutes after 50 failures in an hour; a locked request returns `429` with `Retry-After` without checking the password.

- `GET /admin` shows the stored team token and lists connections with masked calendar identifiers, status and last sync time.
- `POST /admin/password` accepts the form fields `current`, `next` and `confirm`. The new password takes effect immediately, replaces the previous credential, including the initial credential supplied at deployment, and ends every administrator session. An operator who has lost the password runs `node dist/service/src/main.js reset-admin-password` with the service's `DATABASE_URL` and enters a new one.
- `POST /admin/token/reveal` shows the current team token. `POST /admin/token/save` accepts a `token` form field to store an encrypted copy of a pre-upgrade token after verifying it against the existing digest. This preserves the token and its enrollment sessions.
- `POST /admin/token/rotate` generates, encrypts and shows a replacement team token. The previous token and any unredeemed sessions started with it stop working.
- `POST /admin/connections/{connectionId}/disconnect` disconnects the chosen calendar and revokes its consumer grants.
- `GET /admin/events` lists retained notifications, newest first, optionally filtered by `connection` and paged with `before` (a notice sequence number). Each row shows the stage timestamps: Google's last-modified time of the event copy, the webhook that triggered the sync (only when exactly one webhook maps to the sync), when the notice was queued, and when the first reader was sent and acknowledged it. Calendars are masked and event titles are not shown.

### Connection progress and timings

The connect-session `oauth` object reports `phase` (`waiting_for_callback`, `processing`, `completed` or `failed`) and `durationMs`. The top-level status remains `pending` while the callback is processing.

The connection `onboarding.stage` reports `waiting_for_initial_sync`, `initial_sync`, `waiting_for_watch`, `watch_registration`, `waiting_for_webhook`, `ready` or `unavailable`. Use it together with the current connection status and watch expiry.

| Field | Time measured |
| --- | --- |
| `oauthCallbackMs` | Valid OAuth callback claimed to successful account binding recorded |
| `syncQueueMs` | Binding recorded to the start of the first full-sync attempt |
| `initialSyncMs` | First full-sync attempt started to the baseline recorded, including retry delays |
| `watchQueueMs` | Baseline recorded to the start of the first Watch attempt |
| `watchRegistrationMs` | First Watch attempt started to registration recorded, including retry delays |
| `firstWebhookMs` | First Watch attempt started to the first accepted Google webhook |
| `totalMs` | Callback claimed to both Watch registration and first webhook recorded |

Durations are nonnegative integer milliseconds or `null` when unavailable. In particular, previously established connections show their readiness without historical timings. Watch registration and first-webhook timings share a start and may overlap. [Google initial sync message](https://developers.google.com/workspace/calendar/api/guides/push#sync-message)

### Creating an event

Successful create, update and cancel responses can include `X-Gabriel-Google-Confirmed-At`, the service clock in Unix milliseconds when the direct Google write response was received and decoded. A create confirmed by retrieving an already-existing event has no timing header. The response body remains the event snapshot.

Send a nonblank `title` of up to 512 UTF-16 code units, `start` and `end` as RFC 3339 date-times with an explicit offset and up to millisecond precision, and optionally `showAs` (`busy` by default, or `free`). The end must be after the start. This operation creates a single timed event without reminders. It accepts an optional `guests` array of up to 12 distinct ASCII email addresses. A nonempty array requires a boolean `notifyGuests`. It also accepts an optional `rooms` array of up to 4 distinct room emails ending in `@resource.calendar.google.com`, such as those returned by the room directory. Rooms join the event as resource attendees and need no `notifyGuests`; a room email in `guests` returns `INVALID_ARGUMENT`. Google decides whether each room accepts the booking; query the room's free/busy beforehand and afterwards to confirm it.

The optional `description` holds up to 8,192 characters and may span lines. The optional `location` holds up to 1,024 characters on one line. Both are well-formed text without other control characters, and an empty value is the same as none. `conference: "meet"` asks Google to add a Google Meet conference. Google can finish creating it after the response; read the event for `hangoutLink` and `conference`. An account that cannot create Meet conferences gets `INVALID_ARGUMENT`.

Send an `Idempotency-Key` header with 1–128 ASCII letters, digits, underscores or hyphens. Use a fresh key for each intended event and reuse that key and input after a timeout or `OUTCOME_UNKNOWN`. The key is scoped to the connection across its consumers and calendar aliases. Changed input for a used key returns `IDEMPOTENCY_CONFLICT`. A successful retry returns the same Google event reference and its current snapshot. A previously confirmed event that Google reports as removed returns `NOT_FOUND`.

### Updating and cancelling events

Use the canonical reference and current `version` from a Google-confirmed snapshot, such as a create response or a notification. Send the version as `If-Match`. A stale version returns `VERSION_CONFLICT`; an event that Google reports as removed returns `NOT_FOUND`. Guest replies and room booking responses change the version without a notification, because they change no tracked field. After `VERSION_CONFLICT`, read the event with `events.get(ref)` and retry with its version if the change still applies. An uncertain provider write returns `OUTCOME_UNKNOWN`. Check the latest observed state before sending another write.

Update accepts any combination of a new `title`, a pair of `start` and `end`, `description`, `location`, `addGuests` and `removeGuests`. These fields follow the same validation as creation, and an empty `description` or `location` clears it. `addGuests` and `removeGuests` each take up to 12 guest emails: an added guest already on the event and a removed guest not on it are left as they are. Rooms are not guests and stay on the event; a room email, the linked account's own email in `addGuests`, or an email in both lists returns `INVALID_ARGUMENT`. Both operations require a primary-calendar timed single event organized by the linked account. When the event has guests before or after the change, both operations require a boolean `notifyGuests` in the body. For an event without guests, the cancel body can be empty JSON `{}`. Guests keep their replies when the guest list changes.

For operations involving guests, `notifyGuests: true` requests Google's `sendUpdates=all`, which also tells added and removed guests; `false` requests `sendUpdates=none`. The latter can affect propagation to guest calendars. Google controls email delivery and whether an invitation appears in a guest's calendar. [Google event insertion](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert) · [Guest calendar settings](https://developers.google.com/workspace/calendar/api/concepts/inviting-attendees-to-events)

### Reading events

Listing and reading events go to Google on each request and return the full event. Both need only the base connection permissions, because the linked user owns the primary calendar. A list sends `timeMin` and `timeMax` with the same date-time rules as event creation, where `timeMax` follows `timeMin`. It returns the event instances that overlap the range in start order, with recurring meetings expanded into instances. Declined events are included and carry `myResponse: "declined"`. The optional `q` is Google's free-text search, a nonblank string of up to 1,024 characters. `nextPageCursor` belongs to the query that returned it; with another query the service returns `INVALID_ARGUMENT`. A page can hold fewer than `limit` events even when more follow. [Google events.list](https://developers.google.com/workspace/calendar/api/v3/reference/events/list)

A full event contains the snapshot fields and these fields from Google's event resource. Text is passed through as Google reports it, and consumers render it as text.

| Field | Content |
| --- | --- |
| `creator` | `email`, `displayName` and `self: true` for the linked account, when Google reports them |
| `attendees` | Each guest, room or other resource Google lists: `email`, `responseStatus` (`needsAction`, `accepted`, `tentative` or `declined`), and when set `displayName`, `comment` (the note sent with the response), `optional`, `self`, `resource` and `organizer`. The flags appear only as `true` |
| `attendeesOmitted` | `true` when Google left out other guests, for example because the organizer hides the guest list |
| `description` | The description, up to 65,536 characters |
| `htmlLink`, `hangoutLink` | Google Calendar's HTTPS link to the event and the Google Meet link |
| `conference` | Google's conference data: `name` of the conference solution and `entryPoints`, each with `type` (such as `video`, `phone`, `sip` or `more`), `uri` and optional `label` |
| `attachments` | Each attached file's HTTPS `fileUrl`, with `title` and `mimeType` when set |
| `eventType` | Google's event type, such as `default`, `focusTime`, `outOfOffice`, `workingLocation`, `fromGmail` or `birthday` |
| `transparency` | `opaque` when the event blocks time, or `transparent` |
| `recurrence` | Only on a recurring series read by its own ID: Google's `RRULE`, `EXRULE`, `RDATE` and `EXDATE` lines, unchanged. Instances, single events, snapshots and notifications never have it |

A cancelled event read by ID carries only the snapshot fields. Invalid link, file and entry point values are left out.

### Recurring series

Each instance of a recurring meeting has its own event ID and carries `recurringEventId`, the ID of the series, and `originalStartTime`, its unmodified start. Notifications, lists and invitations always concern instances. To treat a series as one item, group by `recurringEventId` and pass `{ calendarId, eventId: recurringEventId }` as the series reference.

Reading the series returns its `recurrence` lines. Listing its instances uses the same validation, permissions and cursor rules as an event list, except that `timeMin` and `timeMax` are both optional; when both are given, `timeMax` follows `timeMin`. The list includes cancelled instances, which carry only the snapshot fields, and every live instance's `myResponse`. A reference that is not a series, including an instance, returns `INVALID_ARGUMENT`; a removed series returns `NOT_FOUND`. [Google events.instances](https://developers.google.com/workspace/calendar/api/v3/reference/events/instances)

RSVP on the series answers the whole series under the same rules as an instance: the organizer's own series and a room are rejected, a removed series returns `NOT_FOUND`, `If-Match` applies to the series' `version`, guests get no update emails, and an uncertain write returns `OUTCOME_UNKNOWN`. The response is the series snapshot. Each instance whose response changed then arrives as `event.rsvp_changed` with `origin: "other"`. Google does not document how this treats instances the organizer modified or instances already answered individually; list the instances to see each one's response. See [RSVP](behavior.md#rsvp).

### Rooms and free/busy

Both operations need a Google permission beyond the base connection. Select features when connecting or request them later on the active connection. The consent screen lets the user grant each permission separately, and the connection records what was granted. Without the permission, the operation returns `INSUFFICIENT_SCOPE` and lists the missing Google scope in `error.missingScopes`. The connection status reports the features available to all its consumers.

| Operation | Capability | Google OAuth scope |
| --- | --- | --- |
| Rooms and buildings | `rooms.read` | `https://www.googleapis.com/auth/admin.directory.resource.calendar.readonly` |
| Free/busy | `freebusy.read` | `https://www.googleapis.com/auth/calendar.freebusy` |

Each room contains `email` and `name`, `features` (feature names, possibly empty), and when the directory sets them `buildingId`, `floorName`, `capacity`, `resourceType` and `category` (for example `CONFERENCE_ROOM`). Each building contains `id`, `name` and `floorNames`. The directory belongs to the account's Google Workspace organization and is read only. Accounts outside a Workspace organization, or whose organization hides the directory, get `FORBIDDEN`.

A free/busy request sends `timeMin` and `timeMax` with the same date-time rules as event creation, where `timeMax` follows `timeMin`, and `calendars`, 1–50 distinct calendar IDs: `primary`, coworkers' email addresses or room emails. The response echoes `timeMin` and `timeMax` in UTC. Its `calendars` object maps each calendar ID Google reports to `busy`, a list of `{ start, end }` periods, and, when Google could not read that calendar, Google's `errors` list of `{ domain, reason }`, such as reason `notFound`. Google returns only busy periods, never event details. [Google freeBusy](https://developers.google.com/workspace/calendar/api/v3/reference/freebusy/query) · [Directory calendar resources](https://developers.google.com/workspace/admin/directory/reference/rest/v1/resources.calendars/list)

```json
{
  "error": {
    "code": "INSUFFICIENT_SCOPE",
    "message": "The connection was not granted a Google permission this operation needs",
    "missingScopes": ["https://www.googleapis.com/auth/calendar.freebusy"]
  },
  "requestId": "10000000-0000-4000-8000-000000000004"
}
```

### SSE delivery

Open the stream with `Accept: text/event-stream` and the bound bearer credential. Each `notification` event has one JSON envelope in its data. The server can send comment heartbeats during idle periods. The `ready` event has an empty JSON object as data.

An error before the stream opens uses the ordinary HTTP error response. An error after it opens is sent as an `error` event with the same JSON error envelope, numeric `status` and optional `retryAfter` in seconds. The server then closes the stream.

Only one reader can use a consumer at a time, including the legacy poll endpoint. A reader holds a 30-second lease that it renews while open; after a crash the consumer is free again once the lease lapses. Requests are rate limited per SDK credential and per client address, and each process serves a bounded number of streams; both return `429 RATE_LIMITED` with `Retry-After`. The server waits for the ACK through the current batch before sending the next batch. Reconnect with the same consumer and credential to resume from the durable ACK. The HTTP `Last-Event-ID` header does not advance the checkpoint.

## Events and errors

An `EventRef` contains the canonical `calendarId` and `eventId`. An event snapshot contains `ref` and `status`. It can also include `version` (opaque ETag), `title`, `start`, `end`, `location`, `myResponse`, `recurringEventId`, `originalStartTime`, `organizer` and `attendeeCount`. Timed events use RFC 3339 date-times. All-day events use dates with an exclusive end. `needsAction` is a readable response. `organizer` contains `email`, `displayName` and `self: true` for the linked account, when Google reports them. `attendeeCount` counts the guests Google lists on the linked calendar's copy, excluding rooms and other resources. A live snapshot always has it, and it is `0` for an event without guests. RSVP accepts an instance or the [series itself](#recurring-series). Reading or listing events returns the [full event](#reading-events).

The [notification schema](schema/notification.schema.json) defines the envelope. Calendar notifications have a reference, event snapshot and `origin`. A cancellation snapshot can be a tombstone. `origin` is `this_consumer` when Google reports exactly the revision that a confirmed write of the receiving consumer produced, and `other` for any other change, including the same consumer's write combined with a later change before the next sync. A provider synchronization gap has a reason and no event reference or origin. Use the stable `notificationId` to deduplicate side effects and the consumer-scoped `cursor` to acknowledge delivery.

Errors use `{ "error": { "code": "...", "message": "..." }, "requestId": "..." }`. `INSUFFICIENT_SCOPE` adds `error.missingScopes`. A retry hint is expressed as seconds in `Retry-After` when available.

| HTTP | Codes |
| --- | --- |
| 400 | `INVALID_ARGUMENT` |
| 401 | `AUTH_REQUIRED` |
| 403 | `FORBIDDEN`, `INSUFFICIENT_SCOPE`, `OAUTH_CONSENT_DENIED`, `OAUTH_SCOPE_MISSING`, `OAUTH_OFFLINE_GRANT_MISSING`, `OAUTH_PRIMARY_UNAVAILABLE`, `OAUTH_PRIMARY_MISMATCH`, `OAUTH_PRIMARY_IN_USE`, `OAUTH_GOOGLE_DENIED` |
| 404 | `NOT_FOUND` |
| 409 | `VERSION_CONFLICT`, `IDEMPOTENCY_CONFLICT`, `SYNC_PENDING`, `READER_BUSY`, `CONNECTION_BUSY` |
| 410 | `CURSOR_EXPIRED` |
| 429 | `RATE_LIMITED` |
| 500 | `INTERNAL` |
| 502 | `OUTCOME_UNKNOWN` |
| 503 | `PROVIDER_UNAVAILABLE` |

### Retrying

`isRetryable(error)` in Node.js and `is_retryable(error)` in Python report whether repeating the same call later can succeed. Wait `Retry-After` seconds when the error has one (`retryAfter` or `retry_after`), otherwise back off exponentially, for example from 250 ms doubling up to 30 seconds. Repeated writes are safe: repeat a create with the same `Idempotency-Key` and input, and an update or cancellation with the same `If-Match` version, which returns `VERSION_CONFLICT` or `NOT_FOUND` if the first attempt was applied.

| Code | Retryable | Handling |
| --- | --- | --- |
| `NETWORK_ERROR`, `NETWORK_TIMEOUT` | Yes | The SDK got no response. A write may have been applied; repeat it as above |
| `PROVIDER_UNAVAILABLE` | Yes | Google failed or timed out on a read, or before a write reached it |
| `INTERNAL` | Yes | The service failed |
| `RATE_LIMITED` | Yes | Wait at least `Retry-After` |
| `SYNC_PENDING` | Yes | The connection's first synchronization has not finished |
| `CONNECTION_BUSY` | Yes | Another write or synchronization holds the connection |
| `OUTCOME_UNKNOWN` | No | Google may have applied the write. Repeat a create with the same key; read the event before repeating another write |
| `CURSOR_EXPIRED` | No | The listener handles it: see [Delivery](behavior.md#delivery) |
| `AUTH_REQUIRED`, `INSUFFICIENT_SCOPE` | No | Reauthorize the connection or request the feature |
| Other codes | No | Correct the request, or read the event after `VERSION_CONFLICT` |

The listener retries its own stream and acknowledgement failures and reports them as `connection.reconnecting`.

## SDK surface

| Operation | Node.js | Python |
| --- | --- | --- |
| Connect and pair | `await CalendarClient.connect(options)` | `await CalendarClient.connect(...)` |
| Check available optional features | `await client.getFeatures()` | `await client.get_features()` |
| Add optional permissions | `await client.authorizeFeatures(["rooms"])` | `await client.authorize_features(["rooms"])` |
| Attach to a stored grant | `new CalendarClient(options)` | `CalendarClient(...)` |
| Pair another consumer without consent | `await client.addConsumer()` returns a `Grant` | `await client.add_consumer()` returns a `Grant` |
| Subscribe | `client.on(type, handler)` returns an unsubscribe function | Same or `@client.on(type)` |
| Run the listener | `await client.start()`, `await client.stop()` | Same or `async with client` |
| List pending invitations | `await client.events.listInvitations(query)` | `await client.events.list_invitations(...)` |
| Create an event | `await client.events.create("primary", { title, start, end, showAs, description, location, conference: "meet" }, { idempotencyKey })` | `await client.events.create("primary", title=title, start=start, end=end, show_as=show_as, description=..., location=..., conference="meet", idempotency_key=key)` |
| Update an event | `await client.events.update(ref, { start, end, description, location, addGuests, removeGuests }, { ifMatch, notifyGuests })` | `await client.events.update(ref, start=start, end=end, description=..., location=..., add_guests=[...], remove_guests=[...], if_match=version, notify_guests=...)` |
| Cancel an event | `await client.events.cancel(ref, { ifMatch })` | `await client.events.cancel(ref, if_match=version)` |
| Read an event | `await client.events.get(ref)` returns `EventDetails` | `await client.events.get(ref)` returns `EventDetails` |
| List events in a time range | `await client.events.list({ timeMin, timeMax, q, pageCursor, limit })` | `await client.events.list(time_min=..., time_max=..., q=..., page_cursor=..., limit=...)` |
| List a series' instances | `await client.events.listInstances(seriesRef, { timeMin, timeMax, pageCursor, limit })` returns `EventPage` | `await client.events.list_instances(series_ref, time_min=..., time_max=..., page_cursor=..., limit=...)` returns `EventPage` |
| Set RSVP for an event, an instance or a whole series | `await client.events.rsvp(ref, status, { ifMatch, comment })` | `await client.events.rsvp(ref, status, if_match=..., comment=...)` |
| List rooms | `await client.rooms.list()` returns `Room[]` | `await client.rooms.list()` returns `list[Room]` |
| List buildings | `await client.rooms.listBuildings()` returns `Building[]` | `await client.rooms.list_buildings()` returns `list[Building]` |
| Query free/busy | `await client.freebusy.query({ timeMin, timeMax, calendars })` | `await client.freebusy.query(time_min=..., time_max=..., calendars=[...])` |
| Decide whether to retry | `isRetryable(error)` | `is_retryable(error)` |

`connect()` takes an HTTPS origin and a shared enrollment `token`. An optional browser callback supports headless consent. The default uses the system browser on macOS and Linux in Node.js, and Python's `webbrowser` module in Python. The optional `saveGrant` or `save_grant` callback can save the returned grant to an approved secret store. Construct a client with that grant's connection ID, consumer ID and credential supplier to resume in a new process.

SDK v0.5 defaults `features` to an empty list. A new authorization requires a service with migration 014. The SDK raises `SELECTIVE_OAUTH_UNSUPPORTED` before opening the browser if an older service does not recognize the selection. The feature authorization methods return the features available after consent, which can be a subset of the requested features. They preserve the connection, consumer credentials and delivery checkpoints.

`start()` waits for the SSE `ready` frame. `stop()` closes the stream and drains the current item up to the configured deadline. Queries and writes remain callable with the listener stopped. Errors are typed `CalendarError` instances with `code`, optional HTTP status, request ID, retry hint and, for `INSUFFICIENT_SCOPE`, `missingScopes` in Node.js or `missing_scopes` in Python. Python exposes attributes and changed-field names in snake_case. Event types, response values and error codes are shared across languages.

For guest events, pass `guests` as part of the create input. Set `notifyGuests` in Node.js or `notify_guests` in Python to `true` or `false` for every create, update or cancel involving guests, including an update that adds or removes them. To book a room, pass its email in `rooms`.

Python returns frozen dataclasses with snake_case fields: `Room`, `Building`, and `FreeBusyResult` whose `calendars` maps each calendar ID to `CalendarBusy` with `busy` (`BusyPeriod` items) and `errors` (`FreeBusyError` items, empty when Google reports none). `EventDetails` extends `CalendarEvent` and holds `Person`, `Attendee`, `Conference` with `ConferenceEntryPoint` items, and `Attachment` values. The `self` flag is `is_self`, and the other attendee flags and `attendees_omitted` are `False` when Google does not set them. `recurrence` is a tuple of strings, empty for instances and single events.

### Test doubles

Both SDKs ship an in-memory fake service for tests that run without network access. It keeps one connection and consumer, serves every SDK operation from scripted events, rooms and free/busy results, and streams scripted notifications over the same SSE protocol. Each write queues a notification with origin `this_consumer`, as the service does after its next sync. An event list skips stored series. Listing a series' instances returns the stored events whose `recurringEventId` names it, including cancelled ones. RSVP on a series also answers each live instance and queues `event.rsvp_changed` with origin `other` for each instance whose response changed; the series itself gets no notification. Store a cancelled instance with only its snapshot fields, as Google reports it. A test can make the next request of an operation fail with any error code and retry hint, close the stream, expire the consumer's cursor so the client resets it past the pending notifications, inspect acknowledged notification IDs and pending notifications, and pair through `connect()` with simulated consent. It records consumers added with `addConsumer()` / `add_consumer()` and serves only its own. Events and notifications use the wire format of the [shared fixtures](fixtures/mvp.json).

| Operation | Node.js | Python |
| --- | --- | --- |
| Create the fake | `new FakeCalendarService({ calendarId, features, events, rooms, freeBusy })` from `gabriel-calendar/testing` | `FakeCalendarService(calendar_id=..., features=..., events=..., rooms=..., free_busy=...)` from `gabriel_calendar.testing` |
| Attach a client | `new CalendarClient(fake.clientOptions())` | `CalendarClient(**fake.client_options())` |
| Pair through consent | `CalendarClient.connect({ baseUrl: fake.baseUrl, token: fake.enrollmentToken, fetch: fake.fetch })` | `CalendarClient.connect(base_url=fake.base_url, token=fake.enrollment_token, transport=fake.transport)` |
| Add or replace an event | `fake.putEvent(event)` | `fake.put_event(event)` |
| Push a notification | `fake.notify({ type, event, changedFields, origin })` | `fake.notify(type, event, changed_fields=..., origin=...)` |
| Fail the next request | `fake.failNext("ack", { code, retryAfter })` | `fake.fail_next("ack", FakeError(code, retry_after=...))` |
| Expire the consumer's cursor | `fake.expireCursor()` | `fake.expire_cursor()` |
| Inspect delivery | `fake.acknowledged`, `fake.pending()`, `fake.requests` | `fake.acknowledged`, `fake.pending()`, `fake.requests` |

`ClientOptions.fetch` in Node.js and the `transport` argument in Python accept any replacement HTTP layer.

Calendar selection and calendar management remain in the later design scope.

[Behavior](behavior.md) · [Google Calendar scopes](https://developers.google.com/workspace/calendar/api/auth) · [Conditional updates](https://developers.google.com/workspace/calendar/api/guides/version-resources)

## SDK examples

See the [Node.js quickstart](../sdks/node/README.md) or [Python quickstart](../sdks/python/README.md) for installation. These examples read the team token and use application callbacks to store the consumer grant, handle notifications, and select an invitation the user wants to answer.

```ts
import { CalendarClient } from "gabriel-calendar";

const client = await CalendarClient.connect({
  baseUrl: "https://calendar.example.invalid",
  token: process.env.GABRIEL_ENROLLMENT_TOKEN!,
  saveGrant,
});

client.on("invitation.received", onInvitation);
await client.start();

try {
  const page = await client.events.listInvitations();
  const selected = await selectInvitation(page.events);
  if (selected) {
    await client.events.rsvp(selected.ref, "tentative", { ifMatch: selected.version });
  }
} finally {
  await client.stop();
}
```

```python
import os

from gabriel_calendar import CalendarClient

client = await CalendarClient.connect(
    base_url="https://calendar.example.invalid",
    token=os.environ["GABRIEL_ENROLLMENT_TOKEN"],
    save_grant=save_grant,
)
client.on("invitation.received", on_invitation)

async with client:
    page = await client.events.list_invitations()
    selected = await select_invitation(page.events)
    if selected is not None:
        await client.events.rsvp(selected.ref, "tentative", if_match=selected.version)
```

## Later API design

The following paths and SDK operations are reserved in the design for a later phase. All paths are relative to `/v1/connections/{connectionId}`.

| Proposed path | SDK operation |
| --- | --- |
| `PUT /watched-calendars` | `client.setWatchedCalendars(ids)` or `client.set_watched_calendars(ids)` |
| `GET /calendars` | `client.calendars.list()` |
| `POST /calendars` | `client.calendars.create(input)` |
| `GET /calendars/{calendarId}` | `client.calendars.get(id)` |
| `PATCH /calendars/{calendarId}` | `client.calendars.update(id, patch)` |

Calendar metadata includes title, description, time zone and access role. Event creation initially supports single events. RSVP can answer a whole series; other writes to an existing recurring event use a concrete instance. `primary` is accepted for list and create operations. Creates accept an `Idempotency-Key` scoped to project, connection and operation. A reused key with a changed body is a conflict. Version-sensitive writes support `If-Match`. Event writes affecting guests require a guest notification policy.
