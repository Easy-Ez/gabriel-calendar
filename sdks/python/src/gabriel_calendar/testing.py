"""An in-memory Gabriel Calendar service for tests.

Pass ``FakeCalendarService.transport`` to the client, then script notifications, acknowledgements, events and errors.
Events and notifications use the service's JSON wire format, the same shape as ``spec/fixtures``.
"""

from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import json
import secrets
import uuid
from collections.abc import AsyncIterator, Callable, Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Literal, NoReturn
from urllib.parse import parse_qs, unquote, urlsplit

import httpx

from . import Grant

__all__ = ["FakeCalendarService", "FakeError", "FakeOperation"]

FakeOperation = Literal[
    "connect", "status", "authorizeFeatures", "addConsumer", "events.list", "events.listInstances", "events.get", "events.listInvitations", "events.create",
    "events.update", "events.cancel", "events.rsvp", "rooms.list", "rooms.listBuildings", "freebusy.query", "stream", "ack",
    "reset",
]
_STATUSES = {
    "INVALID_ARGUMENT": 400, "AUTH_REQUIRED": 401, "FORBIDDEN": 403, "INSUFFICIENT_SCOPE": 403, "NOT_FOUND": 404,
    "VERSION_CONFLICT": 409, "IDEMPOTENCY_CONFLICT": 409, "SYNC_PENDING": 409, "READER_BUSY": 409, "CONNECTION_BUSY": 409,
    "CURSOR_EXPIRED": 410, "RATE_LIMITED": 429, "INTERNAL": 500, "OUTCOME_UNKNOWN": 502, "PROVIDER_UNAVAILABLE": 503,
}
_SCOPES = {
    "freebusy": "https://www.googleapis.com/auth/calendar.freebusy",
    "rooms": "https://www.googleapis.com/auth/admin.directory.resource.calendar.readonly",
}
_SNAPSHOT = ("ref", "status", "version", "title", "start", "end", "location", "myResponse", "recurringEventId",
             "originalStartTime", "organizer", "attendeeCount")
_CONSENT_URL = "https://consent.example.invalid/authorize"


@dataclass(frozen=True)
class FakeError:
    """An error the fake returns in the service's error envelope. The HTTP status defaults to the code's status."""

    code: str
    status: int | None = None
    retry_after: int | None = None
    missing_scopes: tuple[str, ...] | None = None

    @property
    def http_status(self) -> int:
        return self.status or _STATUSES.get(self.code, 500)


class _Failure(Exception):
    def __init__(self, error: FakeError) -> None:
        super().__init__(error.code)
        self.error = error


def _fail(code: str, **extra: Any) -> NoReturn:
    raise _Failure(FakeError(code, **extra))


def _optional_str(value: Any) -> bool:
    return value is None or isinstance(value, str)


def _room(email: str) -> bool:
    return email.lower().endswith("@resource.calendar.google.com")


def _emails(value: Any) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(email, str) and "@" in email for email in value):
        _fail("INVALID_ARGUMENT")
    return value


def _token() -> str:
    return secrets.token_urlsafe(32)


def _date_time(value: Any) -> datetime:
    if not isinstance(value, str) or not (value.endswith("Z") or value[-6:-5] in "+-" and value[-3:-2] == ":"):
        _fail("INVALID_ARGUMENT")
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)
    except ValueError:
        _fail("INVALID_ARGUMENT")


def _iso(value: datetime) -> str:
    return value.strftime("%Y-%m-%dT%H:%M:%S.") + f"{value.microsecond // 1000:03d}Z"


def _time_of(value: dict[str, Any] | None) -> datetime:
    if not value:
        return datetime.max.replace(tzinfo=timezone.utc)
    if "dateTime" in value:
        return datetime.fromisoformat(value["dateTime"].replace("Z", "+00:00"))
    return datetime.fromisoformat(value["date"]).replace(tzinfo=timezone.utc)


def _snapshot(event: dict[str, Any]) -> dict[str, Any]:
    return {field: copy.deepcopy(event[field]) for field in _SNAPSHOT if field in event}


def _json(body: Any, status: int = 200, headers: dict[str, str] | None = None) -> httpx.Response:
    return httpx.Response(status, json=body, headers={"X-Request-Id": str(uuid.uuid4()), **(headers or {})})


class _Reader(httpx.AsyncByteStream):
    def __init__(self, service: FakeCalendarService) -> None:
        self.service = service
        self.queue: asyncio.Queue[bytes | None] = asyncio.Queue()
        self.sent = 0

    async def __aiter__(self) -> AsyncIterator[bytes]:
        while (chunk := await self.queue.get()) is not None:
            yield chunk

    async def aclose(self) -> None:
        if self.service._reader is self:
            self.service._reader = None


class _Transport(httpx.AsyncBaseTransport):
    def __init__(self, service: FakeCalendarService) -> None:
        self._service = service

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        return await self._service._handle(request)


class FakeCalendarService:
    """One connection and consumer of a Gabriel Calendar service, held in memory, without network access.

    ``features`` are the optional features the connection was granted. ``consent_grants`` are the features the
    simulated user grants on a consent screen and default to every requested feature. With ``echo_writes``, each
    write queues a notification with origin ``this_consumer``, as the service does after its next sync. Consumers added
    with ``add_consumer()`` are recorded in ``added_consumers``; the fake serves only its own consumer.
    """

    base_url = "https://calendar.example.invalid"

    def __init__(
        self, *, calendar_id: str = "user@example.invalid", features: Sequence[str] = (),
        consent_grants: Sequence[str] | None = None, events: Sequence[dict[str, Any]] = (),
        rooms: Sequence[dict[str, Any]] = (), buildings: Sequence[dict[str, Any]] = (),
        free_busy: Callable[[dict[str, Any]], dict[str, Any]] | None = None, echo_writes: bool = True,
    ) -> None:
        self.calendar_id = calendar_id
        self.connection_id = str(uuid.uuid4())
        self.consumer_id = str(uuid.uuid4())
        self.credential = _token()
        self.enrollment_token = _token()
        self.features = set(features)
        self.acknowledged: list[str] = []
        self.requests: list[tuple[str, str, str]] = []
        self.added_consumers: list[Grant] = []
        self.transport: httpx.AsyncBaseTransport = _Transport(self)
        self._consent_grants = consent_grants
        self._rooms = list(rooms)
        self._buildings = list(buildings)
        self._free_busy = free_busy
        self._echo = echo_writes
        self._events: dict[str, dict[str, Any]] = {}
        self._notices: list[dict[str, Any]] = []
        self._failures: list[tuple[str, FakeError]] = []
        self._creates: dict[str, tuple[str, str]] = {}
        self._sessions: dict[str, str] = {}
        self._reader: _Reader | None = None
        self._expired = False
        self._checkpoint = 0
        self._sequence = 0
        self._created = 0
        for event in events:
            self.put_event(event)

    def client_options(self) -> dict[str, Any]:
        """Keyword arguments for ``CalendarClient``."""
        return {"base_url": self.base_url, "connection_id": self.connection_id, "consumer_id": self.consumer_id,
                "get_credential": lambda: self.credential, "transport": self.transport}

    def put_event(self, event: dict[str, Any]) -> dict[str, Any]:
        """Adds or replaces an event given in the wire format. Omitted detail fields take Google's defaults.

        A cancelled event keeps only the fields given.
        """
        if event.get("status") == "cancelled":
            stored = copy.deepcopy(event)
            stored["ref"] = {"calendarId": self.calendar_id, "eventId": event["ref"]["eventId"]}
            self._events[stored["ref"]["eventId"]] = stored
            return copy.deepcopy(stored)
        attendees = event.get("attendees", [])
        own = next((attendee for attendee in attendees if attendee.get("self")), None)
        self._created += 1
        stored = {
            "status": "confirmed", "version": f'"fake-{self._created}"', "attendees": [], "attachments": [],
            "eventType": "default", "transparency": "opaque",
            "attendeeCount": sum(1 for attendee in attendees if not attendee.get("resource")),
            **({"myResponse": own["responseStatus"]} if own else {}),
            **copy.deepcopy(event),
        }
        stored["ref"] = {"calendarId": self.calendar_id, "eventId": event["ref"]["eventId"]}
        self._events[stored["ref"]["eventId"]] = stored
        return copy.deepcopy(stored)

    def get_event(self, event_id: str) -> dict[str, Any] | None:
        event = self._events.get(event_id)
        return copy.deepcopy(event) if event else None

    def remove_event(self, event_id: str) -> None:
        self._events.pop(event_id, None)

    def notify(self, kind: str, event: dict[str, Any] | None = None, *, changed_fields: Sequence[str] | None = None,
               origin: str = "other") -> dict[str, Any]:
        """Queues a notification in the wire format and delivers it to an open stream."""
        self._sequence += 1
        seq = self._sequence
        digest = hashlib.sha256(f"{self.consumer_id}:{seq}".encode()).digest()
        notice: dict[str, Any] = {
            "schemaVersion": 1, "notificationId": f"{self.connection_id}:{seq}",
            "cursor": f"{seq}." + base64.urlsafe_b64encode(digest).decode().rstrip("="),
            "connectionId": self.connection_id, "observedAt": _iso(datetime.now(timezone.utc)), "type": kind,
        }
        if kind == "connection.gap":
            notice.update(reason="provider_cursor_expired", changedFields=[])
        else:
            if event is None:
                raise ValueError("A calendar notification needs an event")
            snapshot = _snapshot({"status": "cancelled" if kind == "event.cancelled" else "confirmed", **event})
            snapshot["ref"] = {"calendarId": self.calendar_id, "eventId": event["ref"]["eventId"]}
            default = {"event.rsvp_changed": ["myResponse"], "event.cancelled": ["status"]}.get(
                kind, ["title", "start", "end"])
            notice.update(changedFields=list(changed_fields or default), ref=snapshot["ref"], event=snapshot,
                          origin=origin)
            if kind == "event.cancelled":
                notice["reason"] = "provider_cancelled_or_removed"
        self._notices.append(notice)
        self._pump()
        return copy.deepcopy(notice)

    def pending(self) -> list[dict[str, Any]]:
        """Notifications the consumer has not acknowledged yet."""
        return [copy.deepcopy(notice) for notice in self._notices if self._seq(notice) > self._checkpoint]

    def fail_next(self, operation: FakeOperation, error: FakeError, times: int = 1) -> None:
        """Makes the next ``times`` requests of an operation fail. A failing ``stream`` fails before it opens."""
        self._failures.extend((operation, error) for _ in range(times))

    def expire_cursor(self) -> None:
        """Simulates retention overtaking the consumer.

        The stream and acknowledgements return ``CURSOR_EXPIRED`` until the client resets its cursor, which skips every
        pending notification.
        """
        self._expired = True
        self.close_stream(FakeError("CURSOR_EXPIRED"))

    def close_stream(self, error: FakeError | None = None) -> None:
        """Closes the open stream, optionally sending an error event first, as the service does before it disconnects."""
        reader = self._reader
        if reader is None:
            return
        self._reader = None
        if error is not None:
            reader.queue.put_nowait(self._frame("error", self._envelope(error, stream=True)))
        reader.queue.put_nowait(None)

    @staticmethod
    def _seq(notice: dict[str, Any]) -> int:
        return int(notice["cursor"].split(".")[0])

    @staticmethod
    def _frame(event: str, data: Any) -> bytes:
        return f"event: {event}\ndata: {json.dumps(data)}\n\n".encode()

    @staticmethod
    def _envelope(error: FakeError, stream: bool = False) -> dict[str, Any]:
        body: dict[str, Any] = {"error": {"code": error.code, "message": error.code}, "requestId": str(uuid.uuid4())}
        if error.missing_scopes:
            body["error"]["missingScopes"] = list(error.missing_scopes)
        if stream:
            body["status"] = error.http_status
            if error.retry_after:
                body["retryAfter"] = error.retry_after
        return body

    def _pump(self) -> None:
        reader = self._reader
        if reader is None:
            return
        for notice in self._notices:
            seq = self._seq(notice)
            if seq > max(reader.sent, self._checkpoint):
                reader.queue.put_nowait(self._frame("notification", notice))
                reader.sent = seq

    async def _handle(self, request: httpx.Request) -> httpx.Response:
        url = urlsplit(str(request.url))
        try:
            if f"{url.scheme}://{url.netloc}" != self.base_url:
                _fail("NOT_FOUND")
            operation, credential, run = self._route(request.method, url.path, parse_qs(url.query))
            self.requests.append((operation, request.method, url.path + (f"?{url.query}" if url.query else "")))
            if request.headers.get("authorization") != "Bearer " + credential:
                _fail("AUTH_REQUIRED")
            for index, (failing, error) in enumerate(self._failures):
                if failing == operation:
                    del self._failures[index]
                    raise _Failure(error)
            raw = await request.aread()
            response: httpx.Response = run(json.loads(raw) if raw else {}, request)
            return response
        except _Failure as failure:
            error = failure.error
            headers = {"Retry-After": str(error.retry_after)} if error.retry_after else None
            return _json(self._envelope(error), error.http_status, headers)

    def _add_consumer(self) -> httpx.Response:
        grant = Grant(self.connection_id, str(uuid.uuid4()), _token())
        self.added_consumers.append(grant)
        return _json({"connectionId": grant.connection_id, "consumerId": grant.consumer_id,
                      "credential": grant.credential}, 201)

    def _route(self, method: str, path: str, query: dict[str, list[str]]) -> tuple[str, str, Callable[..., Any]]:
        params = {key: values[0] for key, values in query.items()}
        parts = [unquote(part) for part in path.split("/")[1:]]
        consumer = self.credential
        if parts[:1] != ["v1"]:
            _fail("NOT_FOUND")
        if parts[1:2] == ["connect-sessions"]:
            if len(parts) == 2 and method == "POST":
                return "connect", self.enrollment_token, lambda body, _: self._session(body.get("features"))
            found = self._sessions.get(parts[2]) if len(parts) > 2 else None
            if found is None:
                _fail("NOT_FOUND")
            session: str = found
            if len(parts) == 3 and method == "GET":
                return "connect", session, lambda *_: _json({
                    "status": "connected", "connectionId": self.connection_id,
                    "oauth": {"phase": "completed", "durationMs": 0}})
            if len(parts) == 4 and parts[3] == "consumer" and method == "POST":
                return "connect", session, lambda *_: _json({
                    "connectionId": self.connection_id, "consumerId": self.consumer_id, "credential": self.credential}, 201)
            _fail("NOT_FOUND")
        if parts[1:3] != ["connections", self.connection_id]:
            _fail("NOT_FOUND")
        rest = "/".join(parts[3:])
        if not rest and method == "GET":
            return "status", consumer, lambda *_: _json(self._status())
        if rest == "consumers" and method == "POST":
            return "addConsumer", consumer, lambda *_: self._add_consumer()
        if rest == "authorize-features" and method == "POST":
            return "authorizeFeatures", consumer, lambda body, _: self._session(body.get("features"))
        if rest == "rooms" and method == "GET":
            return "rooms.list", consumer, lambda *_: self._directory("rooms", self._rooms)
        if rest == "buildings" and method == "GET":
            return "rooms.listBuildings", consumer, lambda *_: self._directory("buildings", self._buildings)
        if rest == "freebusy" and method == "POST":
            return "freebusy.query", consumer, lambda body, _: self._query_free_busy(body)
        if parts[3:5] == ["consumers", self.consumer_id] and len(parts) == 6:
            if parts[5] == "stream" and method == "GET":
                return "stream", consumer, lambda *_: self._stream()
            if parts[5] == "ack" and method == "POST":
                return "ack", consumer, lambda body, _: self._ack(body)
            if parts[5] == "reset" and method == "POST":
                return "reset", consumer, lambda *_: self._reset()
        if len(parts) >= 6 and parts[3] == "calendars" and parts[5] == "events":
            calendar = parts[4]
            if calendar not in ("primary", self.calendar_id):
                _fail("NOT_FOUND")
            if len(parts) == 6 and method == "GET":
                if "rsvp" in params:
                    return "events.listInvitations", consumer, lambda *_: self._invitations(params)
                return "events.list", consumer, lambda *_: self._list(params)
            if len(parts) == 6 and method == "POST":
                return "events.create", consumer, self._create
            event_id = parts[6]
            if len(parts) == 8 and parts[7] == "instances" and method == "GET":
                return "events.listInstances", consumer, lambda *_: self._instances(event_id, params)
            if len(parts) == 7 and method == "GET":
                return "events.get", consumer, lambda *_: _json(self._events.get(event_id) or _fail("NOT_FOUND"))
            if len(parts) == 7 and method == "PATCH":
                return "events.update", consumer, lambda body, request: self._manage(event_id, body, request, True)
            if len(parts) == 8 and parts[7] == "cancel" and method == "POST":
                return "events.cancel", consumer, lambda body, request: self._manage(event_id, body, request, False)
            if len(parts) == 8 and parts[7] == "rsvp" and method == "PUT":
                if calendar != self.calendar_id:
                    _fail("NOT_FOUND")
                return "events.rsvp", consumer, lambda body, request: self._rsvp(event_id, body, request)
        _fail("NOT_FOUND")

    def _status(self) -> dict[str, Any]:
        return {"connectionId": self.connection_id, "status": "active", "watchedCalendars": [self.calendar_id],
                "lastSyncAt": None, "lastWebhookAt": None, "watchExpiresAt": None, "onboarding": {"stage": "ready"},
                "capabilities": ["events.read", "events.rsvp", "events.create", "events.update", "events.cancel",
                                 *(f"{feature}.read" for feature in sorted(self.features))]}

    def _session(self, requested: Any) -> httpx.Response:
        if not isinstance(requested, list):
            _fail("INVALID_ARGUMENT")
        granted: Sequence[Any] = requested if self._consent_grants is None else self._consent_grants
        self.features.update(feature for feature in requested if feature in granted)
        session_id, credential = str(uuid.uuid4()), _token()
        self._sessions[session_id] = credential
        return _json({"sessionId": session_id, "sessionCredential": credential, "authorizationUrl": _CONSENT_URL,
                      "expiresAt": _iso(datetime.now(timezone.utc) + timedelta(minutes=15)),
                      "requestedFeatures": requested}, 201)

    def _directory(self, key: str, items: list[dict[str, Any]]) -> httpx.Response:
        self._feature("rooms")
        return _json({key: items})

    def _feature(self, feature: str) -> None:
        if feature not in self.features:
            _fail("INSUFFICIENT_SCOPE", missing_scopes=(_SCOPES[feature],))

    def _query_free_busy(self, body: dict[str, Any]) -> httpx.Response:
        self._feature("freebusy")
        time_min, time_max = _date_time(body.get("timeMin")), _date_time(body.get("timeMax"))
        calendars = body.get("calendars")
        if time_max <= time_min or not isinstance(calendars, list) or not 1 <= len(calendars) <= 50:
            _fail("INVALID_ARGUMENT")
        query = {"timeMin": _iso(time_min), "timeMax": _iso(time_max), "calendars": calendars}
        result = self._free_busy(query) if self._free_busy else {calendar: {"busy": []} for calendar in calendars}
        return _json({"timeMin": query["timeMin"], "timeMax": query["timeMax"], "calendars": result})

    def _reset(self) -> httpx.Response:
        if self._expired:
            self._expired, self._checkpoint = False, self._sequence
        return httpx.Response(204)

    def _stream(self) -> httpx.Response:
        if self._expired:
            _fail("CURSOR_EXPIRED")
        if self._reader is not None:
            _fail("READER_BUSY", retry_after=1)
        reader = _Reader(self)
        self._reader = reader
        reader.queue.put_nowait(self._frame("ready", {}))
        self._pump()
        return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, stream=reader)

    def _ack(self, body: dict[str, Any]) -> httpx.Response:
        if self._expired:
            _fail("CURSOR_EXPIRED")
        notice = next((item for item in self._notices if item["cursor"] == body.get("cursor")), None)
        if notice is None:
            _fail("INVALID_ARGUMENT")
        seq = self._seq(notice)
        self.acknowledged.extend(item["notificationId"] for item in self._notices
                                 if self._checkpoint < self._seq(item) <= seq)
        self._checkpoint = max(self._checkpoint, seq)
        return httpx.Response(204)

    @staticmethod
    def _limit(params: dict[str, str]) -> int:
        try:
            limit = int(params.get("limit", "50"))
        except ValueError:
            limit = 0
        return limit if 1 <= limit <= 100 else _fail("INVALID_ARGUMENT")

    def _invitations(self, params: dict[str, str]) -> httpx.Response:
        if params.get("rsvp") != "needsAction":
            _fail("INVALID_ARGUMENT")
        limit, cursor = self._limit(params), params.get("pageCursor", "")
        pending = sorted((event for event in self._events.values()
                          if event["status"] != "cancelled" and event.get("myResponse") == "needsAction"
                          and not event.get("organizer", {}).get("self") and event["ref"]["eventId"] > cursor),
                         key=lambda event: event["ref"]["eventId"])
        page = [_snapshot(event) for event in pending[:limit]]
        return _json({"events": page, **({"nextPageCursor": page[-1]["ref"]["eventId"]} if len(pending) > limit else {})})

    def _list(self, params: dict[str, str]) -> httpx.Response:
        time_min, time_max = _date_time(params.get("timeMin")), _date_time(params.get("timeMax"))
        if time_max <= time_min:
            _fail("INVALID_ARGUMENT")
        cursor = params.get("pageCursor", "0")
        limit, offset = self._limit(params), int(cursor) if cursor.isdigit() else _fail("INVALID_ARGUMENT")
        words = params.get("q", "").lower()
        matching = sorted((event for event in self._events.values()
                           # A list expands recurring series, so a series itself never appears; its instances do.
                           if event["status"] != "cancelled" and not event.get("recurrence")
                           and _time_of(event.get("end")) > time_min
                           and _time_of(event.get("start")) < time_max
                           and (not words or any(words in (event.get(field) or "").lower()
                                                 for field in ("title", "description", "location")))),
                          key=lambda event: _time_of(event.get("start")))
        page = copy.deepcopy(matching[offset:offset + limit])
        return _json({"events": page,
                      **({"nextPageCursor": str(offset + limit)} if len(matching) > offset + limit else {})})

    def _instances(self, series_id: str, params: dict[str, str]) -> httpx.Response:
        """Events stored with ``recurringEventId`` set to the series, including cancelled ones, sorted by start."""
        series = self._events.get(series_id)
        if series is None or series["status"] == "cancelled":
            _fail("NOT_FOUND")
        if not series.get("recurrence"):
            _fail("INVALID_ARGUMENT")
        time_min = _date_time(params["timeMin"]) if "timeMin" in params else None
        time_max = _date_time(params["timeMax"]) if "timeMax" in params else None
        if time_min is not None and time_max is not None and time_max <= time_min:
            _fail("INVALID_ARGUMENT")
        cursor = params.get("pageCursor", "0")
        limit, offset = self._limit(params), int(cursor) if cursor.isdigit() else _fail("INVALID_ARGUMENT")

        def start_of(event: dict[str, Any]) -> datetime:
            return _time_of(event.get("start") or event.get("originalStartTime"))

        matching = sorted((event for event in self._events.values()
                           if event.get("recurringEventId") == series_id
                           and (time_min is None or _time_of(event.get("end") or event.get("originalStartTime")) > time_min)
                           and (time_max is None or start_of(event) < time_max)), key=start_of)
        page = copy.deepcopy(matching[offset:offset + limit])
        return _json({"events": page,
                      **({"nextPageCursor": str(offset + limit)} if len(matching) > offset + limit else {})})

    def _write(self, kind: str, event: dict[str, Any], changed_fields: list[str]) -> None:
        if self._echo:
            self.notify(kind, event, changed_fields=changed_fields, origin="this_consumer")

    def _next_version(self) -> str:
        self._created += 1
        return f'"fake-{self._created}"'

    def _create(self, body: dict[str, Any], request: httpx.Request) -> httpx.Response:
        key = request.headers.get("idempotency-key")
        if not key:
            _fail("INVALID_ARGUMENT")
        fingerprint = json.dumps(body, sort_keys=True)
        if key in self._creates:
            previous, event_id = self._creates[key]
            if previous != fingerprint:
                _fail("IDEMPOTENCY_CONFLICT")
            return _json(_snapshot(self._events.get(event_id) or _fail("NOT_FOUND")), 201)
        title, show_as = body.get("title"), body.get("showAs", "busy")
        guests, rooms = _emails(body.get("guests")), _emails(body.get("rooms"))
        description, location, conference = body.get("description"), body.get("location"), body.get("conference")
        if (not isinstance(title, str) or not title.strip() or show_as not in ("busy", "free")
                or any(map(_room, guests)) or not all(map(_room, rooms))
                or (guests and type(body.get("notifyGuests")) is not bool)
                or not _optional_str(description) or not _optional_str(location) or conference not in (None, "meet")):
            _fail("INVALID_ARGUMENT")
        start, end = _date_time(body.get("start")), _date_time(body.get("end"))
        if end <= start:
            _fail("INVALID_ARGUMENT")
        own = {"email": self.calendar_id, "self": True}
        event_id = f"fake{self._created + 1}"
        meet = f"https://meet.example.invalid/{event_id}"
        event = self.put_event({
            "ref": {"eventId": event_id}, "title": title, "start": {"dateTime": _iso(start)},
            "end": {"dateTime": _iso(end)}, "organizer": own, "creator": own,
            "transparency": "transparent" if show_as == "free" else "opaque",
            "attendees": [{"email": email, "responseStatus": "needsAction"} for email in guests]
            + [{"email": email, "responseStatus": "needsAction", "resource": True} for email in rooms],
            **({"description": description} if description else {}), **({"location": location} if location else {}),
            **({"hangoutLink": meet, "conference": {"name": "Google Meet", "entryPoints": [{"type": "video", "uri": meet}]}}
               if conference else {}),
        })
        self._creates[key] = (fingerprint, event["ref"]["eventId"])
        self._write("event.created", event, ["status", "title", "start", "end"])
        return _json(_snapshot(event), 201)

    def _writable(self, event_id: str) -> dict[str, Any]:
        event = self._events.get(event_id)
        if event is None or event["status"] == "cancelled":
            _fail("NOT_FOUND")
        return event

    def _manage(self, event_id: str, body: dict[str, Any], request: httpx.Request, update: bool) -> httpx.Response:
        event = self._writable(event_id)
        version = request.headers.get("if-match")
        if not version:
            _fail("INVALID_ARGUMENT")
        if not event.get("organizer", {}).get("self"):
            _fail("FORBIDDEN")
        if version != event.get("version"):
            _fail("VERSION_CONFLICT")
        def is_guest(attendee: dict[str, Any]) -> bool:
            return not attendee.get("resource") and not (attendee.get("self") and attendee.get("organizer"))

        before: list[dict[str, Any]] = event.get("attendees", [])
        add = _emails(body.get("addGuests"))
        remove = {email.lower() for email in _emails(body.get("removeGuests"))}
        if (any(map(_room, [*add, *remove]))
                or any(email.lower() in remove or email.lower() == self.calendar_id.lower() for email in add)):
            _fail("INVALID_ARGUMENT")
        kept = [attendee for attendee in before if not (is_guest(attendee) and attendee["email"].lower() in remove)]
        listed = {attendee["email"].lower() for attendee in kept}
        after = kept + [{"email": email, "responseStatus": "needsAction"} for email in add if email.lower() not in listed]
        notify = body.get("notifyGuests")
        has_guests = any(is_guest(attendee) for attendee in [*before, *after])
        if (notify is not None and type(notify) is not bool) or (has_guests and notify is None):
            _fail("INVALID_ARGUMENT")
        if not update:
            event["status"] = "cancelled"
            self._write("event.cancelled", {"ref": event["ref"], "status": "cancelled"}, ["status"])
            return _json({"ref": event["ref"], "status": "cancelled"})
        names = ("title", "start", "end", "description", "location", "addGuests", "removeGuests")
        if not any(name in body for name in names) or not _optional_str(body.get("description")) \
                or not _optional_str(body.get("location")):
            _fail("INVALID_ARGUMENT")
        changed = {**copy.deepcopy(event), "version": self._next_version(), "attendees": after,
                   "attendeeCount": sum(1 for attendee in after if not attendee.get("resource"))}
        fields: list[str] = []
        for name in ("description", "location"):
            if name not in body:
                continue
            if body[name]:
                changed[name] = body[name]
            else:
                changed.pop(name, None)
            # The description is not a tracked field, so changing only the description sends no notification.
            if name == "location" and body[name] != event.get("location", ""):
                fields.append(name)
        if "title" in body:
            if not isinstance(body["title"], str) or not body["title"].strip():
                _fail("INVALID_ARGUMENT")
            changed["title"] = body["title"]
            fields.append("title")
        if "start" in body or "end" in body:
            start, end = _date_time(body.get("start")), _date_time(body.get("end"))
            if end <= start:
                _fail("INVALID_ARGUMENT")
            changed.update(start={"dateTime": _iso(start)}, end={"dateTime": _iso(end)})
            fields += ["start", "end"]
        self._events[event_id] = changed
        if fields:
            self._write("event.updated", changed, fields)
        return _json(_snapshot(changed))

    def _answer(self, event: dict[str, Any], status: str, comment: Any) -> dict[str, Any]:
        changed = {**copy.deepcopy(event), "version": self._next_version(), "myResponse": status}
        reply = {"responseStatus": status, **({"comment": comment} if comment is not None else {})}
        changed["attendees"] = [{**attendee, **reply} if attendee.get("self") else attendee
                                for attendee in changed.get("attendees", [])]
        return changed

    def _rsvp(self, event_id: str, body: dict[str, Any], request: httpx.Request) -> httpx.Response:
        event = self._writable(event_id)
        status, comment = body.get("status"), body.get("comment")
        if status not in ("accepted", "tentative", "declined") or not _optional_str(comment):
            _fail("INVALID_ARGUMENT")
        if event.get("organizer", {}).get("self") or "myResponse" not in event:
            _fail("FORBIDDEN")
        version = request.headers.get("if-match")
        if version and version != event.get("version"):
            _fail("VERSION_CONFLICT")
        changed = self._answer(event, status, comment)
        self._events[event_id] = changed
        if event.get("recurrence"):
            # Answering a series answers its live instances. The service reports each instance's change from its next
            # sync, and those revisions are not the series revision the write returned, so their origin is "other".
            for instance in list(self._events.values()):
                if (instance.get("recurringEventId") != event_id or instance["status"] == "cancelled"
                        or "myResponse" not in instance):
                    continue
                answered = self._answer(instance, status, comment)
                self._events[instance["ref"]["eventId"]] = answered
                if instance["myResponse"] != status and self._echo:
                    self.notify("event.rsvp_changed", answered, changed_fields=["myResponse"], origin="other")
            return _json(_snapshot(changed))
        if event["myResponse"] != status:
            self._write("event.rsvp_changed", changed, ["myResponse"])
        return _json(_snapshot(changed))
