from __future__ import annotations

import asyncio
import json
import secrets as random_source
import threading
import unittest
from collections import deque
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from gabriel_calendar import (
    CalendarClient, CalendarError, EventRef, Grant, Notification, Person, decode_notification, is_retryable,
)
from gabriel_calendar.testing import FakeCalendarService, FakeError

FIXTURE = json.loads((Path(__file__).resolve().parents[3] / "spec/fixtures/mvp.json").read_text())


@contextmanager
def harness(test, steps):
    credentials = {kind: random_source.token_urlsafe(32) for kind in ("enrollment", "session", "grant")}
    remaining = deque(steps)
    failures = []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_):
            pass

        def run_step(self):
            try:
                step = remaining.popleft()
                test.assertEqual(self.path, step["path"])
                test.assertEqual(self.command, step["method"])
                expected = credentials[step.get("auth", "grant")]
                test.assertTrue(self.headers.get("Authorization") == "Bearer " + expected)
                test.assertEqual(self.headers.get("If-Match"), step.get("ifMatch"))
                test.assertEqual(self.headers.get("Idempotency-Key"), step.get("idempotencyKey"))
                length = int(self.headers.get("Content-Length", 0))
                body = json.loads(self.rfile.read(length)) if length else None
                test.assertEqual(body, step.get("body"))
                if step["status"] == 0:
                    self.close_connection = True
                    return
                if "stream" in step:
                    test.assertEqual(self.headers.get("Accept"), "text/event-stream")
                    def frame(kind, payload):
                        return f"event: {kind}\r\ndata: {json.dumps(payload)}\r\n\r\n".encode()
                    data = b": synthetic heartbeat\r\n\r\n" + frame("ready", {})
                    data += b"".join(frame("notification", FIXTURE["notifications"][key]) for key in step["stream"])
                    if "streamError" in step:
                        data += frame("error", step["streamError"])
                    self.send_response(step["status"])
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.end_headers()
                    try:
                        for offset in range(0, len(data), 53):
                            chunk = data[offset:offset + 53]
                            self.wfile.write(f"{len(chunk):x}\r\n".encode() + chunk + b"\r\n")
                        self.wfile.write(b"0\r\n\r\n")
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                    self.close_connection = True
                    return
                payload = step.get("payload")
                if step.get("issueSession"):
                    payload = {**payload, "sessionCredential": credentials["session"]}
                if step.get("grant"):
                    payload = {**payload, "credential": credentials["grant"]}
                data = json.dumps(payload).encode() if payload is not None else b""
                self.send_response(step["status"])
                self.send_header("X-Request-Id", FIXTURE["requestId"])
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Content-Type", "application/json")
                if step.get("retryAfter"):
                    self.send_header("Retry-After", str(step["retryAfter"]))
                self.end_headers()
                self.wfile.write(data)
            except Exception as error:
                failures.append(error)
                self.close_connection = True

        do_GET = do_POST = do_PUT = do_PATCH = run_step

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.02), daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", credentials["enrollment"], credentials["grant"]
    finally:
        server.shutdown()
        thread.join()
        server.server_close()
        if failures:
            raise failures[0]
        test.assertFalse(remaining)


class Conformance(unittest.IsolatedAsyncioTestCase):
    async def test_feature_authorization(self):
        with harness(self, FIXTURE["featureAuthorizationSteps"]) as (base, _, grant):
            client = CalendarClient(base_url=base, connection_id=FIXTURE["connectionId"],
                                    consumer_id=FIXTURE["consumerId"], get_credential=lambda: grant)
            with self.assertRaisesRegex(CalendarError, "INVALID_ARGUMENT"):
                await client.authorize_features(["rooms", "rooms"])
            self.assertEqual(await client.authorize_features(
                ["rooms", "freebusy"],
                open_browser=lambda url: self.assertEqual(url, "https://consent.example.invalid/authorize"),
            ), ["freebusy"])
            self.assertEqual(client.consumer_id, FIXTURE["consumerId"])

    async def test_add_consumer(self):
        with harness(self, FIXTURE["addConsumerSteps"]) as (base, _, grant):
            client = CalendarClient(base_url=base, connection_id=FIXTURE["connectionId"],
                                    consumer_id=FIXTURE["consumerId"], get_credential=lambda: grant)
            self.assertEqual(await client.add_consumer(),
                             Grant(FIXTURE["connectionId"], FIXTURE["addedConsumerId"], grant))
            with self.assertRaisesRegex(CalendarError, "INVALID_RESPONSE"):
                await client.add_consumer()

    async def test_old_server_cannot_silently_request_extra_scopes(self):
        step = FIXTURE["steps"][0]
        payload = {key: value for key, value in step["payload"].items() if key != "requestedFeatures"}
        with harness(self, [{**step, "payload": payload}]) as (base, token, _):
            with self.assertRaisesRegex(CalendarError, "SELECTIVE_OAUTH_UNSUPPORTED"):
                await CalendarClient.connect(base_url=base, token=token,
                                             open_browser=lambda _: self.fail("OAuth was opened"))

    def test_decode(self):
        for raw in FIXTURE["notifications"].values():
            event = decode_notification(raw, FIXTURE["connectionId"])
            self.assertEqual(event.notification_id, raw["notificationId"])
            self.assertEqual(event.type, raw["type"])
        invitation = decode_notification(FIXTURE["notifications"]["invitation"])
        self.assertEqual(invitation.event.start.date_time, "2030-01-01T12:00:00+08:00")
        self.assertEqual(invitation.event.original_start_time.date, "2030-01-01")
        self.assertEqual(invitation.changed_fields, ("status", "my_response"))
        self.assertEqual((invitation.origin, invitation.event.attendee_count, invitation.event.organizer.email),
                         ("other", 3, "organizer@example.invalid"))
        for raw in FIXTURE["invalidNotifications"]:
            with self.assertRaisesRegex(CalendarError, "INVALID_RESPONSE"):
                decode_notification(raw)

    async def test_lifecycle(self):
        with harness(self, FIXTURE["steps"]) as (base, token, grant):
            client = await CalendarClient.connect(
                base_url=base, token=token,
                open_browser=lambda url: self.assertEqual(url, "https://consent.example.invalid/authorize"),
                save_grant=lambda saved: self.assertTrue(saved.credential == grant),
            )
            self.assertEqual(client.consumer_id, FIXTURE["consumerId"])
            raw = FIXTURE["createInput"]
            options = dict(start=raw["start"], end=raw["end"], show_as=raw["showAs"], idempotency_key=FIXTURE["createKey"])
            with self.assertRaisesRegex(CalendarError, "INVALID_ARGUMENT"):
                await client.events.create("primary", title=raw["title"], guests=raw["guests"], **options)
            options.update(guests=raw["guests"], notify_guests=raw["notifyGuests"])
            created = await client.events.create("primary", title=raw["title"], **options)
            self.assertEqual(created.title, raw["title"])
            self.assertEqual(created.ref.event_id, "syntheticcreated")
            with self.assertRaisesRegex(CalendarError, "IDEMPOTENCY_CONFLICT"):
                await client.events.create("primary", title="Changed appointment", **options)
            patch = FIXTURE["updateInput"]
            with self.assertRaisesRegex(CalendarError, "INVALID_ARGUMENT"):
                await client.events.update(created.ref, start=patch["start"], if_match=created.version)
            updated = await client.events.update(created.ref, **patch, if_match=created.version, notify_guests=False)
            self.assertEqual(updated.start.date_time, patch["start"])
            with self.assertRaisesRegex(CalendarError, "VERSION_CONFLICT"):
                await client.events.cancel(created.ref, if_match=created.version, notify_guests=True)
            self.assertEqual((await client.events.cancel(updated.ref, if_match=updated.version, notify_guests=True)).status, "cancelled")
            [event] = (await client.events.list_invitations()).events
            self.assertEqual(event.my_response, "needsAction")
            reply = await client.events.rsvp(event.ref, "tentative", if_match=event.version)
            self.assertEqual(reply.my_response, "tentative")
            with self.assertRaisesRegex(CalendarError, "VERSION_CONFLICT") as failure:
                await client.events.rsvp(event.ref, "tentative", if_match='"stale"')
            self.assertEqual(failure.exception.request_id, FIXTURE["requestId"])
            retries = []
            processed = []
            gaps = []
            terminal = asyncio.Event()
            first = True

            @client.on("connection.reconnecting")
            def retry(event):
                retries.append((event.code, event.delay_ms))

            @client.on("invitation.received")
            async def invite(event):
                nonlocal first
                if first:
                    first = False
                    raise RuntimeError("Synthetic handler failure")
                processed.append(event.notification_id)

            client.on("event.rsvp_changed", lambda event: processed.append(event.notification_id))

            @client.on("connection.gap")
            def gap(event):
                if isinstance(event, Notification):
                    processed.append(event.notification_id)
                else:
                    gaps.append(event.error.code)

            # After the expired cursor's gap, the listener resets the cursor and resumes until the auth failure.
            client.on("auth.required", lambda _: terminal.set())
            async with asyncio.timeout(8), client:
                await terminal.wait()
            self.assertEqual(gaps, ["CURSOR_EXPIRED"])
            self.assertEqual(retries, [tuple(pair) for pair in FIXTURE["expectedRetries"]])
            self.assertEqual(processed, [
                event["notificationId"] for event in FIXTURE["notifications"].values() if event["type"] != "event.cancelled"
            ])

    async def test_initial_auth_error(self):
        connection, consumer = FIXTURE["connectionId"], FIXTURE["consumerId"]
        path = f"/v1/connections/{connection}/consumers/{consumer}/stream"
        steps = [{"method": "GET", "path": path, "status": 401, "payload": FIXTURE["authError"]}]
        with harness(self, steps) as (base, _, grant):
            client = CalendarClient(base_url=base, connection_id=connection, consumer_id=consumer, get_credential=lambda: grant)
            auth = []
            client.on("auth.required", lambda event: auth.append(event.error.code))
            with self.assertRaisesRegex(CalendarError, "AUTH_REQUIRED"):
                await client.start()
            self.assertEqual(auth, ["AUTH_REQUIRED"])

    async def test_stop_drains_current_handler(self):
        with harness(self, FIXTURE["drainSteps"]) as (base, _, grant):
            client = CalendarClient(base_url=base, connection_id=FIXTURE["connectionId"],
                                    consumer_id=FIXTURE["consumerId"], get_credential=lambda: grant)
            entered = asyncio.Event()
            blocked = asyncio.Event()
            processed = []

            @client.on("invitation.received")
            async def first(event):
                entered.set()
                await blocked.wait()
                processed.append(event.type)

            client.on("event.rsvp_changed", lambda event: processed.append(event.type))
            async with asyncio.timeout(3):
                await client.start()
                await entered.wait()
                drained = asyncio.create_task(client.stop())
                await asyncio.sleep(0)
                blocked.set()
                await drained
            self.assertEqual(processed, ["invitation.received"])

    async def test_rooms_and_free_busy(self):
        with harness(self, FIXTURE["featureSteps"]) as (base, _, grant):
            client = CalendarClient(base_url=base, connection_id=FIXTURE["connectionId"],
                                    consumer_id=FIXTURE["consumerId"], get_credential=lambda: grant)
            rooms = await client.rooms.list()
            self.assertEqual([room.email for room in rooms], [room["email"] for room in FIXTURE["rooms"]])
            self.assertEqual((rooms[0].floor_name, rooms[0].capacity, rooms[0].category, rooms[0].features),
                             ("7", 8, "CONFERENCE_ROOM", ("Display",)))
            self.assertEqual(rooms[1].building_id, None)
            [building] = await client.rooms.list_buildings()
            self.assertEqual((building.id, building.floor_names), ("synthetic-building", ("6", "7")))
            query = FIXTURE["freeBusyQuery"]
            options = dict(time_min=query["timeMin"], time_max=query["timeMax"])
            with self.assertRaisesRegex(CalendarError, "INVALID_ARGUMENT"):
                await client.freebusy.query(**options, calendars=[])
            result = await client.freebusy.query(**options, calendars=query["calendars"])
            self.assertEqual(result.time_min, FIXTURE["freeBusy"]["timeMin"])
            self.assertEqual(list(result.calendars), query["calendars"])
            self.assertEqual(result.calendars["primary"].busy[0].end, "2030-01-03T03:00:00Z")
            self.assertEqual(result.calendars["colleague@example.invalid"].errors[0].reason, "notFound")
            with self.assertRaisesRegex(CalendarError, "INSUFFICIENT_SCOPE") as failure:
                await client.freebusy.query(**options, calendars=query["calendars"])
            self.assertEqual(failure.exception.status, 403)
            self.assertEqual(failure.exception.missing_scopes, ("https://www.googleapis.com/auth/calendar.freebusy",))
            raw = FIXTURE["roomCreateInput"]
            booked = await client.events.create("primary", title=raw["title"], start=raw["start"], end=raw["end"],
                                                rooms=raw["rooms"], idempotency_key=FIXTURE["roomCreateKey"])
            self.assertEqual(booked.ref.event_id, "syntheticroom")
            latest = await client.events.get(booked.ref)
            self.assertEqual(latest.version, '"replied"')


def _client(base, grant):
    return CalendarClient(base_url=base, connection_id=FIXTURE["connectionId"], consumer_id=FIXTURE["consumerId"],
                          get_credential=lambda: grant)


async def _until(predicate):
    async with asyncio.timeout(2):
        while not predicate():
            await asyncio.sleep(0.005)


class EventQueries(unittest.IsolatedAsyncioTestCase):
    async def test_list_pages_and_details(self):
        query = FIXTURE["eventQuery"]
        options = dict(time_min=query["timeMin"], time_max=query["timeMax"], q=query["q"], limit=query["limit"])
        detailed, declined = FIXTURE["eventDetails"]
        with harness(self, FIXTURE["eventSteps"]) as (base, _, grant):
            client = _client(base, grant)
            with self.assertRaisesRegex(CalendarError, "INVALID_ARGUMENT"):
                await client.events.list(time_min=query["timeMin"], time_max=query["timeMax"], limit=0)
            first = await client.events.list(**options)
            self.assertEqual(first.next_page_cursor, "synthetic-page-2")
            [event] = first.events
            self.assertEqual((event.ref.event_id, event.my_response, event.attendee_count, event.event_type),
                             ("syntheticdetailed", "accepted", 2, "default"))
            self.assertEqual(event.organizer, Person("organizer@example.invalid", "Synthetic Organizer"))
            self.assertEqual([(item.email, item.is_self, item.resource, item.organizer) for item in event.attendees], [
                ("organizer@example.invalid", False, False, True), (detailed["ref"]["calendarId"], True, False, False),
                ("c_synthetic01@resource.calendar.google.com", False, True, False)])
            self.assertEqual((event.description, event.html_link, event.hangout_link),
                             (detailed["description"], detailed["htmlLink"], detailed["hangoutLink"]))
            self.assertEqual([(point.type, point.uri) for point in event.conference.entry_points],
                             [("video", "https://meet.example.invalid/synthetic"), ("phone", "tel:+1-555-0100")])
            self.assertEqual(event.attachments[0].mime_type, "application/pdf")
            second = await client.events.list(**options, page_cursor=first.next_page_cursor)
            self.assertEqual(second.next_page_cursor, None)
            self.assertEqual((second.events[0].my_response, second.events[0].attendees_omitted),
                             (declined["myResponse"], True))
            with self.assertRaisesRegex(CalendarError, "INVALID_ARGUMENT"):
                await client.events.list(**options, page_cursor=first.next_page_cursor)
            self.assertEqual(await client.events.get(event.ref), event)


class Series(unittest.IsolatedAsyncioTestCase):
    async def test_rule_instances_and_series_rsvp(self):
        series, instances, query = FIXTURE["seriesDetails"], FIXTURE["seriesInstances"], FIXTURE["instanceQuery"]
        ref = EventRef(series["ref"]["calendarId"], series["ref"]["eventId"])
        bounds = dict(time_min=query["timeMin"], time_max=query["timeMax"], limit=query["limit"])
        with harness(self, FIXTURE["seriesSteps"]) as (base, _, grant):
            client = _client(base, grant)
            read = await client.events.get(ref)
            self.assertEqual(read.recurrence, tuple(series["recurrence"]))
            self.assertEqual((read.my_response, read.recurring_event_id), ("needsAction", None))
            for invalid in (dict(limit=0), dict(limit=101), dict(time_min=7), dict(page_cursor="a b")):
                with self.assertRaisesRegex(CalendarError, "INVALID_ARGUMENT"):
                    await client.events.list_instances(ref, **invalid)
            with self.assertRaisesRegex(CalendarError, "INVALID_ARGUMENT"):
                await client.events.list_instances(EventRef(ref.calendar_id, "a/b"))
            first = await client.events.list_instances(ref, **bounds)
            self.assertEqual(first.next_page_cursor, "synthetic-instances-2")
            self.assertEqual([(event.ref.event_id, event.my_response, event.recurring_event_id, event.recurrence)
                              for event in first.events],
                             [(item["ref"]["eventId"], item["myResponse"], ref.event_id, ()) for item in instances[:2]])
            self.assertEqual(first.events[1].original_start_time.date_time, instances[1]["originalStartTime"]["dateTime"])
            second = await client.events.list_instances(ref, **bounds, page_cursor=first.next_page_cursor)
            self.assertEqual(second.next_page_cursor, None)
            [cancelled] = second.events
            self.assertEqual((cancelled.ref.event_id, cancelled.status, cancelled.my_response),
                             (instances[2]["ref"]["eventId"], "cancelled", None))
            single = FIXTURE["eventDetails"][0]["ref"]
            with self.assertRaisesRegex(CalendarError, "INVALID_ARGUMENT"):
                await client.events.list_instances(EventRef(single["calendarId"], single["eventId"]))
            with self.assertRaisesRegex(CalendarError, "INVALID_RESPONSE"):
                await client.events.list_instances(ref)
            with self.assertRaisesRegex(CalendarError, "INVALID_RESPONSE"):
                await client.events.get(ref)
            answered = await client.events.rsvp(ref, "accepted", if_match=series["version"])
            self.assertEqual((answered.ref, answered.my_response), (ref, "accepted"))


class Writes(unittest.IsolatedAsyncioTestCase):
    async def test_meeting_details_guest_changes_rsvp_comments_and_retries(self):
        raw, patch = FIXTURE["meetingInput"], FIXTURE["guestUpdate"]
        guests = dict(description=patch["description"], location=patch["location"],
                      add_guests=patch["addGuests"], remove_guests=patch["removeGuests"])
        with harness(self, FIXTURE["writeSteps"]) as (base, _, grant):
            client = _client(base, grant)
            options = dict(title=raw["title"], start=raw["start"], end=raw["end"], description=raw["description"],
                           location=raw["location"], idempotency_key=FIXTURE["meetingKey"])
            with self.assertRaisesRegex(CalendarError, "INVALID_ARGUMENT"):
                await client.events.create("primary", **options, conference="zoom")
            with self.assertRaises(CalendarError) as pending:
                await client.events.create("primary", **options, conference="meet")
            self.assertEqual((pending.exception.code, pending.exception.retry_after), ("SYNC_PENDING", 2))
            self.assertTrue(is_retryable(pending.exception))
            meeting = await client.events.create("primary", **options, conference="meet")
            self.assertEqual(meeting.location, raw["location"])
            with self.assertRaisesRegex(CalendarError, "INVALID_ARGUMENT"):
                await client.events.update(meeting.ref, **guests, if_match=meeting.version)
            with self.assertRaises(CalendarError) as unknown:
                await client.events.update(meeting.ref, **guests, if_match=meeting.version, notify_guests=True)
            self.assertFalse(is_retryable(unknown.exception))
            updated = await client.events.update(meeting.ref, **guests, if_match=meeting.version, notify_guests=True)
            self.assertEqual(updated.attendee_count, 1)
            invite = EventRef("guest@example.invalid", "sampleinvite")
            reply = await client.events.rsvp(invite, "accepted", if_match='"v2"', comment=FIXTURE["rsvpComment"])
            self.assertEqual(reply.my_response, "accepted")
        for code in ("NETWORK_ERROR", "PROVIDER_UNAVAILABLE", "INTERNAL", "RATE_LIMITED", "SYNC_PENDING", "CONNECTION_BUSY"):
            self.assertTrue(is_retryable(CalendarError(code)), code)
        for code in ("OUTCOME_UNKNOWN", "VERSION_CONFLICT", "CURSOR_EXPIRED", "AUTH_REQUIRED", "INVALID_ARGUMENT"):
            self.assertFalse(is_retryable(CalendarError(code)), code)
        self.assertFalse(is_retryable(RuntimeError("NETWORK_ERROR")))


class Fake(unittest.IsolatedAsyncioTestCase):
    async def test_queries_pushes_acknowledgements_and_errors(self):
        detailed, declined = FIXTURE["eventDetails"]
        invitation = FIXTURE["notifications"]["invitation"]
        fake = FakeCalendarService(calendar_id=detailed["ref"]["calendarId"], features=["rooms"], rooms=FIXTURE["rooms"],
                                   events=[detailed, declined, invitation["event"]])
        client = CalendarClient(**fake.client_options())
        query = FIXTURE["eventQuery"]
        page = await client.events.list(time_min=query["timeMin"], time_max=query["timeMax"], q=query["q"], limit=1)
        self.assertEqual([event.ref.event_id for event in page.events], ["syntheticdetailed"])
        rest = await client.events.list(time_min=query["timeMin"], time_max=query["timeMax"], page_cursor=page.next_page_cursor)
        self.assertEqual([event.my_response for event in rest.events], ["declined"])
        self.assertEqual(await client.events.get(page.events[0].ref), page.events[0])
        self.assertEqual([room.email for room in await client.rooms.list()], [room["email"] for room in FIXTURE["rooms"]])
        free_busy = FIXTURE["freeBusyQuery"]
        with self.assertRaisesRegex(CalendarError, "INSUFFICIENT_SCOPE") as failure:
            await client.freebusy.query(time_min=free_busy["timeMin"], time_max=free_busy["timeMax"],
                                        calendars=free_busy["calendars"])
        self.assertEqual(failure.exception.missing_scopes, ("https://www.googleapis.com/auth/calendar.freebusy",))
        fake.fail_next("events.get", FakeError("PROVIDER_UNAVAILABLE", retry_after=2))
        with self.assertRaisesRegex(CalendarError, "PROVIDER_UNAVAILABLE") as failure:
            await client.events.get(page.events[0].ref)
        self.assertEqual((failure.exception.status, failure.exception.retry_after), (503, 2))

        received = []
        failed = []

        async def on_invitation(event):
            if not failed:
                failed.append(event)
                raise RuntimeError("Synthetic handler failure")
            received.append(event)

        client.on("invitation.received", on_invitation)
        client.on("event.rsvp_changed", received.append)
        async with client:
            pushed = fake.notify("invitation.received", invitation["event"], changed_fields=invitation["changedFields"])
            await _until(lambda: pushed["notificationId"] in fake.acknowledged)
            self.assertEqual([(event.type, event.origin) for event in received], [("invitation.received", "other")])
            self.assertEqual(received[0].event.organizer.display_name, "Synthetic Organizer")
            fake.fail_next("ack", FakeError("PROVIDER_UNAVAILABLE"))
            [pending] = (await client.events.list_invitations()).events
            answered = await client.events.rsvp(pending.ref, "declined", if_match=pending.version)
            await _until(lambda: not fake.pending())
            self.assertEqual([(event.type, event.origin, event.event.version) for event in received[1:]],
                             [("event.rsvp_changed", "this_consumer", answered.version)])
            with self.assertRaisesRegex(CalendarError, "VERSION_CONFLICT"):
                await client.events.rsvp(pending.ref, "accepted", if_match=pending.version)
        gaps = []
        client.on("connection.gap", lambda event: gaps.append(event.reason))
        async with client:
            skipped = fake.notify("event.updated", detailed, changed_fields=["title"])
            fake.expire_cursor()
            await _until(lambda: any(item[0] == "reset" for item in fake.requests) and not fake.pending())
            self.assertEqual(gaps, ["cursor_expired"])
            self.assertNotIn(skipped["notificationId"], fake.acknowledged)
            resumed = fake.notify("event.rsvp_changed", declined)
            await _until(lambda: resumed["notificationId"] in fake.acknowledged)

    async def test_meeting_details_guest_changes_and_rsvp_comments(self):
        invitation = {**FIXTURE["notifications"]["invitation"]["event"],
                      "attendees": [{"email": "guest@example.invalid", "responseStatus": "needsAction", "self": True}]}
        fake = FakeCalendarService(calendar_id="guest@example.invalid", events=[invitation], echo_writes=False)
        client = CalendarClient(**fake.client_options())
        raw = FIXTURE["meetingInput"]
        meeting = await client.events.create(
            "primary", title=raw["title"], start=raw["start"], end=raw["end"], description=raw["description"],
            location=raw["location"], conference="meet", idempotency_key=FIXTURE["meetingKey"])
        details = await client.events.get(meeting.ref)
        self.assertEqual(details.description, raw["description"])
        self.assertTrue(details.hangout_link.startswith("https://meet.example.invalid/"))
        self.assertEqual(details.conference.entry_points[0].uri, details.hangout_link)
        with self.assertRaisesRegex(CalendarError, "INVALID_ARGUMENT"):
            await client.events.update(meeting.ref, add_guests=["attendee@example.invalid"], if_match=meeting.version)
        invited = await client.events.update(meeting.ref, add_guests=["attendee@example.invalid"], location="",
                                             if_match=meeting.version, notify_guests=False)
        self.assertEqual((invited.attendee_count, invited.location), (1, None))
        removed = await client.events.update(meeting.ref, remove_guests=["attendee@example.invalid"],
                                             if_match=invited.version, notify_guests=True)
        self.assertEqual(removed.attendee_count, 0)
        ref = EventRef("guest@example.invalid", invitation["ref"]["eventId"])
        await client.events.rsvp(ref, "accepted", comment=FIXTURE["rsvpComment"])
        [own] = [attendee for attendee in (await client.events.get(ref)).attendees if attendee.is_self]
        self.assertEqual((own.response_status, own.comment), ("accepted", FIXTURE["rsvpComment"]))

    async def test_series_instances_and_series_rsvp(self):
        series, instances = FIXTURE["seriesDetails"], FIXTURE["seriesInstances"]
        single = FIXTURE["eventDetails"][0]
        fake = FakeCalendarService(calendar_id=series["ref"]["calendarId"], events=[series, *instances, single])
        client = CalendarClient(**fake.client_options())
        ref = EventRef(series["ref"]["calendarId"], series["ref"]["eventId"])
        ids = [item["ref"]["eventId"] for item in instances]
        self.assertEqual((await client.events.get(ref)).recurrence, tuple(series["recurrence"]))
        listed = await client.events.list(time_min="2030-01-01T00:00:00Z", time_max="2030-12-31T00:00:00Z")
        self.assertNotIn(ref.event_id, [event.ref.event_id for event in listed.events])
        everything = await client.events.list_instances(ref)
        self.assertEqual([event.ref.event_id for event in everything.events], ids)
        self.assertIsNone(everything.next_page_cursor)
        first = await client.events.list_instances(ref, limit=2)
        self.assertEqual([event.ref.event_id for event in first.events], ids[:2])
        rest = await client.events.list_instances(ref, limit=2, page_cursor=first.next_page_cursor)
        self.assertEqual([event.ref.event_id for event in rest.events], ids[2:])
        february = await client.events.list_instances(ref, time_min="2030-02-01T00:00:00Z", time_max="2030-03-01T00:00:00Z")
        self.assertEqual([event.ref.event_id for event in february.events], ids[1:2])
        with self.assertRaisesRegex(CalendarError, "INVALID_ARGUMENT"):
            await client.events.list_instances(ref, time_min="2030-03-01T00:00:00Z", time_max="2030-02-01T00:00:00Z")
        for other, code in ((single["ref"]["eventId"], "INVALID_ARGUMENT"), (ids[0], "INVALID_ARGUMENT"),
                            ("absentseries", "NOT_FOUND")):
            with self.assertRaisesRegex(CalendarError, code):
                await client.events.list_instances(EventRef(ref.calendar_id, other))
        fake.fail_next("events.listInstances", FakeError("PROVIDER_UNAVAILABLE", retry_after=1))
        with self.assertRaisesRegex(CalendarError, "PROVIDER_UNAVAILABLE"):
            await client.events.list_instances(ref)

        with self.assertRaisesRegex(CalendarError, "VERSION_CONFLICT"):
            await client.events.rsvp(ref, "accepted", if_match='"stale"')
        answered = await client.events.rsvp(ref, "accepted", if_match=series["version"])
        self.assertEqual(answered.my_response, "accepted")
        after = await client.events.list_instances(ref)
        self.assertEqual([(event.status, event.my_response) for event in after.events],
                         [("confirmed", "accepted"), ("confirmed", "accepted"), ("cancelled", None)])
        self.assertEqual([(notice["type"], notice["ref"]["eventId"], notice["origin"]) for notice in fake.pending()],
                         [("event.rsvp_changed", ids[0], "other"), ("event.rsvp_changed", ids[1], "other")])
        fake.put_event({**series, "organizer": {"email": ref.calendar_id, "self": True}})
        with self.assertRaisesRegex(CalendarError, "FORBIDDEN"):
            await client.events.rsvp(ref, "declined")

    async def test_pairing_and_feature_consent(self):
        fake = FakeCalendarService(consent_grants=["freebusy"])
        client = await CalendarClient.connect(
            base_url=fake.base_url, token=fake.enrollment_token, transport=fake.transport,
            open_browser=lambda url: self.assertEqual(url, "https://consent.example.invalid/authorize"))
        self.assertEqual(client.consumer_id, fake.consumer_id)
        self.assertEqual(await client.authorize_features(["rooms", "freebusy"], open_browser=lambda _: None), ["freebusy"])
        added = await client.add_consumer()
        self.assertEqual(fake.added_consumers, [added])
        self.assertEqual(added.connection_id, fake.connection_id)
        self.assertNotEqual(added.consumer_id, fake.consumer_id)
        raw = FIXTURE["roomCreateInput"]
        options = dict(title=raw["title"], start=raw["start"], end=raw["end"], rooms=raw["rooms"],
                       idempotency_key=FIXTURE["roomCreateKey"])
        created = await client.events.create("primary", **options)
        self.assertEqual(await client.events.create("primary", **options), created)
        self.assertEqual([(notice["type"], notice["origin"]) for notice in fake.pending()],
                         [("event.created", "this_consumer")])
