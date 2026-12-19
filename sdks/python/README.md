# Gabriel Calendar SDK for Python

An async client for the Gabriel Calendar service. It connects a Google Calendar account, streams changes to the linked primary calendar over SSE, and supports pending invitations, RSVP, and single-event writes.

## Quick start

Use Python 3.11 or later. Ask the operator for the HTTPS base URL and the team enrollment token. If the app is External / Testing, your account must be on the Google OAuth test-user list. Supply the URL as `GABRIEL_BASE_URL` and inject `GABRIEL_ENROLLMENT_TOKEN` from your application's secret store.

```bash
python -m pip install gabriel-calendar
```

Save this as `listen.py` and run `python listen.py`. On the first run, choose your approved Google account in the browser and allow access. For a custom browser launcher, pass an `open_browser` callback to `connect()`.

```python
import asyncio
import os

from gabriel_calendar import CalendarClient


async def main():
    client = await CalendarClient.connect(
        base_url=os.environ["GABRIEL_BASE_URL"],
        token=os.environ["GABRIEL_ENROLLMENT_TOKEN"],
    )

    @client.on("invitation.received")
    def handle_invitation(notice):
        print(notice.type)

    async with client:
        print("Listening for new invitations. Press Ctrl+C to stop.")
        await asyncio.Event().wait()


try:
    asyncio.run(main())
except KeyboardInterrupt:
    pass
```

The first sync establishes the baseline. New invitations arrive over SSE. Use `await client.events.list_invitations()` to query existing pending invitations after the initial sync. If the server returns `SYNC_PENDING`, retry after that sync completes.

## Resume a connection

Pass a `save_grant` callback to `connect()` to store the returned grant's `connection_id`, `consumer_id` and `credential` in your application's secret store. In later runs, load the same grant and use the constructor in place of `connect()`.

```python
import os

from gabriel_calendar import CalendarClient

client = CalendarClient(
    base_url=os.environ["GABRIEL_BASE_URL"],
    connection_id=os.environ["GABRIEL_CONNECTION_ID"],
    consumer_id=os.environ["GABRIEL_CONSUMER_ID"],
    get_credential=lambda: os.environ["GABRIEL_CONSUMER_CREDENTIAL"],
)
```

Register handlers and enter `async with client` as above. The SDK acknowledges notifications after the registered handlers succeed. Use `notification_id` to make handler side effects idempotent across restarts.

## Optional permissions

`connect()` requests the base calendar permissions. Pass `features=["freebusy", "rooms"]` to request either or both optional features. To ask for a feature later, call `await client.authorize_features(["rooms"])` on the active client. It opens Google consent and returns the available features. Check that the returned list contains the feature before calling its API. `await client.get_features()` reads the same information without opening the browser.

SDK v0.5 needs a service with migration 014 for new authorizations. Saved consumer grants can still be used across the upgrade.

## Client API

| What you want to do | Method |
| --- | --- |
| Authorize a Google account | `await CalendarClient.connect(base_url=..., token=..., features=..., save_grant=...)` |
| Check available optional features | `await client.get_features()` |
| Add permissions to an active connection | `await client.authorize_features(["rooms"])` |
| Attach to a saved consumer | `CalendarClient(base_url=..., connection_id=..., consumer_id=..., get_credential=...)` |
| Pair another consumer for a second process, without consent | `await client.add_consumer()` returns a grant to save |
| Register a handler | `client.on(type, handler)` returns an unsubscribe function, or use `@client.on(type)` |
| Start and stop SSE | `async with client`, or `await client.start()` and `await client.stop()` |
| List pending invitations | `await client.events.list_invitations(calendar_id=..., page_cursor=..., limit=...)` |
| List events in a time range | `await client.events.list(time_min=..., time_max=..., q=..., page_cursor=..., limit=...)` |
| Read an event with its guests, description and links | `await client.events.get(ref)` |
| List the instances of a recurring series, including cancelled ones | `await client.events.list_instances(series_ref, time_min=..., time_max=..., page_cursor=..., limit=...)` |
| Reply to an invitation or a whole recurring series, optionally with a note | `await client.events.rsvp(ref, status, if_match=..., comment=...)` |
| Create an event with a description, location or Google Meet | `await client.events.create("primary", title=..., start=..., end=..., description=..., location=..., conference="meet", idempotency_key=..., notify_guests=...)` |
| Update, invite or remove guests, or cancel | `await client.events.update(ref, start=..., end=..., description=..., location=..., add_guests=[...], remove_guests=[...], if_match=..., notify_guests=...)` or `await client.events.cancel(ref, if_match=..., notify_guests=...)` |
| Decide whether to retry a failed call | `is_retryable(error)` |
| List rooms and buildings | `await client.rooms.list()` and `await client.rooms.list_buildings()` |
| Query free/busy | `await client.freebusy.query(time_min=..., time_max=..., calendars=[...])` |

Register handlers for `invitation.received`, `event.created`, `event.updated`, `event.cancelled`, or `event.rsvp_changed`. RSVP accepts `accepted`, `tentative`, or `declined`. Use the `ref` and current `version` from the event snapshot when updating or cancelling. Guest replies and room booking responses change the version without a notification: after `VERSION_CONFLICT`, read the latest version with `events.get(ref)`.

Recurring meetings arrive as instances: notifications, `list()` and `list_invitations()` give each instance its own `ref` and the series ID in `recurring_event_id`. Group by that ID to treat a series as one item. `events.get(series_ref)` returns the series with its `recurrence` lines, `events.list_instances(series_ref)` lists every instance in start order with your `my_response`, and `events.rsvp(series_ref, status)` answers the whole series. Each instance whose response changed then arrives as `event.rsvp_changed` with `origin` `other`. Google does not document how a series reply treats instances the organizer changed or you answered one by one, so list the instances to check.

```python
from gabriel_calendar import EventRef

series_ref = EventRef(instance.ref.calendar_id, instance.recurring_event_id)
series = await client.events.get(series_ref)
await client.events.rsvp(series_ref, "accepted", if_match=series.version)
page = await client.events.list_instances(series_ref, time_min="2030-01-01T00:00:00Z")
```

The consumer grant supports writing to the linked primary calendar. Set `notify_guests` explicitly to `True` or `False` when creating, updating or cancelling an event with guests, and when adding or removing guests. Rooms are not guests.

For example, reschedule an event you organize and ask Google to notify the guests. Use `False` to skip the notification request.

```python
await client.events.update(
    event.ref,
    start="2030-01-03T15:00:00+08:00",
    end="2030-01-03T15:30:00+08:00",
    if_match=event.version,
    notify_guests=True,
)
```

A Google Meet link is created with the event; read it with `events.get(ref)`:

```python
meeting = await client.events.create(
    "primary", title="Design review", start="2030-01-03T15:00:00+08:00", end="2030-01-03T15:30:00+08:00",
    description="Agenda:\n- open questions", conference="meet", idempotency_key="design-review-2030-01-03",
)
link = (await client.events.get(meeting.ref)).hangout_link
```

`is_retryable(error)` is `True` for `NETWORK_ERROR`, `NETWORK_TIMEOUT`, `PROVIDER_UNAVAILABLE`, `INTERNAL`, `RATE_LIMITED`, `SYNC_PENDING` and `CONNECTION_BUSY`. Wait `error.retry_after` seconds when it is set, otherwise back off. Repeat a create with the same `idempotency_key`, and an update or cancel with the same `if_match`. After `OUTCOME_UNKNOWN`, read the event before repeating an update.

If the listener stays offline longer than the service keeps notifications (7 days by default), it emits `connection.gap` with reason `cursor_expired`, then moves past the missed notifications and keeps listening. Query the current state in that handler.

Rooms and free/busy need extra Google permissions that the user can decline on the consent screen. Without the permission the call raises `CalendarError` with code `INSUFFICIENT_SCOPE` and the scope to request in `missing_scopes`; reconnect the same account to grant it.

```python
rooms = [room for room in await client.rooms.list() if room.floor_name == "7" and (room.capacity or 0) >= 6]
result = await client.freebusy.query(
    time_min="2030-01-03T14:00:00+08:00",
    time_max="2030-01-03T18:00:00+08:00",
    calendars=["primary", "colleague@example.invalid", *(room.email for room in rooms)],
)
free = next((room for room in rooms if (busy := result.calendars.get(room.email))
             and not busy.busy and not busy.errors), None)
if free is not None:
    await client.events.create(
        "primary", title="Planning", start="2030-01-03T15:00:00+08:00", end="2030-01-03T15:30:00+08:00",
        rooms=[free.email], idempotency_key="planning-2030-01-03",
    )
```

## Tests without network access

`gabriel_calendar.testing` provides `FakeCalendarService`, an in-memory service that runs the SDK over the real wire protocol. Seed events and push notifications in the JSON wire format, script errors and check acknowledgements:

```python
from gabriel_calendar import CalendarClient
from gabriel_calendar.testing import FakeCalendarService, FakeError

fake = FakeCalendarService(features=["freebusy"])
fake.put_event({"ref": {"eventId": "standup"}, "title": "Standup",
                "start": {"dateTime": "2030-01-03T09:00:00Z"}, "end": {"dateTime": "2030-01-03T09:15:00Z"}})
client = CalendarClient(**fake.client_options())
client.on("invitation.received", handle_invitation)
async with client:
    notice = fake.notify("invitation.received", fake.get_event("standup"))
    fake.fail_next("ack", FakeError("PROVIDER_UNAVAILABLE"))
    # After the handler runs, fake.acknowledged includes notice["notificationId"].
```

Writes through the client queue a notification with `origin` `this_consumer`, as the service does after its next sync. Store a series with `recurrence` and its instances with `recurringEventId` to use `list_instances()`; a reply to the series answers its live instances and queues `event.rsvp_changed` with `origin` `other` for each one that changed. `fake.expire_cursor()` simulates a consumer that stayed offline past retention. Pass `transport` to `CalendarClient` to use any other HTTPX transport.

[SDK method reference](https://github.com/Easy-Ez/gabriel-calendar/blob/main/spec/api.md#sdk-surface) · [Client examples](https://github.com/Easy-Ez/gabriel-calendar/blob/main/spec/api.md#sdk-examples) · [Service operator setup](https://github.com/Easy-Ez/gabriel-calendar/blob/main/docs/zh-CN/testing.md)
