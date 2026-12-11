from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Literal
from urllib.parse import urlsplit

Rsvp = Literal["accepted", "tentative", "declined"]
RSVP_STATUSES = ("accepted", "tentative", "declined")
CALENDAR_TYPES = (
    "invitation.received", "event.created", "event.updated", "event.cancelled", "event.rsvp_changed",
)
UUID = re.compile(r"[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}")
CREDENTIAL = re.compile(r"[A-Za-z0-9_-]{43}")
CALENDAR_ID = re.compile(r"(?!\.{1,2}$)[A-Za-z0-9_@.+#-]{1,512}")
EVENT_ID = re.compile(r"[A-Za-z0-9_-]{1,1024}")
VERSION = re.compile(r'"[\x21\x23-\x7e]{1,256}"')
SCOPE = re.compile(r"https://www\.googleapis\.com/auth/[a-z.]{1,128}")
_CURSOR = re.compile(r"[1-9]\d{0,18}\.[A-Za-z0-9_-]{43}", re.ASCII)
_DATE = re.compile(r"\d{4}-\d{2}-\d{2}", re.ASCII)
_DATE_TIME = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})", re.ASCII)
_RESPONSES = ("needsAction", *RSVP_STATUSES)
_FIELDS = {
    "status": "status", "title": "title", "start": "start", "end": "end",
    "location": "location", "myResponse": "my_response", "recurringEventId": "recurring_event_id",
    "originalStartTime": "original_start_time",
}


class CalendarError(Exception):
    """``missing_scopes`` lists the Google OAuth scopes to reauthorize with after ``INSUFFICIENT_SCOPE``."""

    def __init__(
        self, code: str, status: int | None = None, request_id: str | None = None,
        retry_after: int | None = None, missing_scopes: tuple[str, ...] | None = None,
    ) -> None:
        super().__init__(code)
        self.code = code
        self.status = status
        self.request_id = request_id
        self.retry_after = retry_after
        self.missing_scopes = missing_scopes


_RETRYABLE = frozenset({
    "NETWORK_ERROR", "NETWORK_TIMEOUT", "PROVIDER_UNAVAILABLE", "INTERNAL", "RATE_LIMITED", "SYNC_PENDING",
    "CONNECTION_BUSY",
})


def is_retryable(error: BaseException) -> bool:
    """Whether the same call can succeed later.

    Wait ``retry_after`` seconds when it is set, otherwise back off exponentially. Repeated writes stay safe: a create
    with the same idempotency key, an update or cancellation with the same ``if_match``. ``OUTCOME_UNKNOWN`` is not
    retryable as is: repeat a create with the same key, and read the event before other writes.
    """
    return isinstance(error, CalendarError) and error.code in _RETRYABLE


@dataclass(frozen=True)
class EventRef:
    calendar_id: str
    event_id: str


@dataclass(frozen=True)
class EventTime:
    date: str | None = None
    date_time: str | None = None
    time_zone: str | None = None


@dataclass(frozen=True)
class Person:
    """``is_self`` marks the linked account."""

    email: str | None = None
    display_name: str | None = None
    is_self: bool = False


@dataclass(frozen=True)
class CalendarEvent:
    """``attendee_count`` counts the guests Google lists on the copy, excluding rooms and other resources."""

    ref: EventRef
    status: str
    version: str | None = None
    title: str | None = None
    start: EventTime | None = None
    end: EventTime | None = None
    location: str | None = None
    my_response: str | None = None
    recurring_event_id: str | None = None
    original_start_time: EventTime | None = None
    organizer: Person | None = None
    attendee_count: int | None = None


@dataclass(frozen=True)
class Attendee:
    email: str
    response_status: str
    display_name: str | None = None
    optional: bool = False
    is_self: bool = False
    resource: bool = False
    organizer: bool = False
    comment: str | None = None
    """The note the attendee sent with the response."""


@dataclass(frozen=True)
class ConferenceEntryPoint:
    type: str
    uri: str
    label: str | None = None


@dataclass(frozen=True)
class Conference:
    entry_points: tuple[ConferenceEntryPoint, ...] = ()
    name: str | None = None


@dataclass(frozen=True)
class Attachment:
    file_url: str
    title: str | None = None
    mime_type: str | None = None


@dataclass(frozen=True)
class EventDetails(CalendarEvent):
    """The full event Google reports when it is read. Cancelled events carry only the snapshot fields.

    ``attendees_omitted`` means Google left out other guests. ``event_type`` is Google's type, such as
    ``default``, ``focusTime``, ``outOfOffice`` or ``workingLocation``. ``recurrence`` holds Google's RRULE, EXRULE,
    RDATE and EXDATE lines, unchanged, when a recurring series is read by its own ID; it is empty for instances and
    single events, and notifications never carry it.
    """

    creator: Person | None = None
    attendees: tuple[Attendee, ...] = ()
    attendees_omitted: bool = False
    description: str | None = None
    html_link: str | None = None
    hangout_link: str | None = None
    conference: Conference | None = None
    attachments: tuple[Attachment, ...] = ()
    event_type: str | None = None
    transparency: str | None = None
    recurrence: tuple[str, ...] = ()


@dataclass(frozen=True)
class Notification:
    schema_version: int
    notification_id: str
    cursor: str
    connection_id: str
    type: str
    observed_at: str
    changed_fields: tuple[str, ...]
    ref: EventRef | None = None
    event: CalendarEvent | None = None
    reason: str | None = None
    origin: str | None = None


@dataclass(frozen=True)
class Room:
    email: str
    name: str
    building_id: str | None = None
    floor_name: str | None = None
    capacity: int | None = None
    resource_type: str | None = None
    category: str | None = None
    features: tuple[str, ...] = ()


@dataclass(frozen=True)
class Building:
    id: str
    name: str
    floor_names: tuple[str, ...] = ()


@dataclass(frozen=True)
class BusyPeriod:
    start: str
    end: str


@dataclass(frozen=True)
class FreeBusyError:
    domain: str
    reason: str


@dataclass(frozen=True)
class CalendarBusy:
    busy: tuple[BusyPeriod, ...]
    errors: tuple[FreeBusyError, ...] = ()


@dataclass(frozen=True)
class FreeBusyResult:
    time_min: str
    time_max: str
    calendars: dict[str, CalendarBusy]


def require(condition: object, code: str = "INVALID_RESPONSE") -> None:
    if not condition:
        raise CalendarError(code)


def object_value(value: Any) -> dict[str, Any]:
    require(isinstance(value, dict))
    return value


def matches(value: object, pattern: re.Pattern[str]) -> bool:
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _valid_date_time(value: str) -> bool:
    if not matches(value, _DATE_TIME):
        return False
    try:
        offset = value[-6:]
        if not value.endswith("Z") and (int(offset[1:3]) > 23 or int(offset[4:6]) > 59):
            return False
        datetime.fromisoformat(value)
        return True
    except ValueError:
        return False


def _decode_time(value: Any) -> EventTime:
    item = object_value(value)
    time_zone = item.get("timeZone")
    require("timeZone" not in item or isinstance(time_zone, str) and 1 <= len(time_zone) <= 128)
    if matches(item.get("date"), _DATE) and "dateTime" not in item:
        try:
            date.fromisoformat(item["date"])
        except ValueError:
            raise CalendarError("INVALID_RESPONSE") from None
        return EventTime(date=item["date"], time_zone=time_zone)
    require("date" not in item and _valid_date_time(item.get("dateTime")))
    return EventTime(date_time=item["dateTime"], time_zone=time_zone)


def _decode_ref(value: Any) -> EventRef:
    item = object_value(value)
    require(matches(item.get("calendarId"), CALENDAR_ID) and matches(item.get("eventId"), EVENT_ID))
    return EventRef(item["calendarId"], item["eventId"])


def _flag(item: dict[str, Any], field: str) -> bool:
    require(field not in item or item[field] is True)
    return field in item


def _decode_person(value: Any) -> Person:
    item = object_value(value)
    require("email" not in item or _text(item["email"], 512))
    return Person(item.get("email"), _optional_text(item, "displayName"), _flag(item, "self"))


def _snapshot_fields(item: dict[str, Any]) -> dict[str, Any]:
    ref = _decode_ref(item.get("ref"))
    require(item.get("status") in ("confirmed", "tentative", "cancelled"))
    require("version" not in item or matches(item["version"], VERSION))
    for field in ("title", "location"):
        require(field not in item or isinstance(item[field], str) and len(item[field]) <= 8192)
    require("myResponse" not in item or item["myResponse"] in _RESPONSES)
    require("recurringEventId" not in item or matches(item["recurringEventId"], EVENT_ID))
    count = item.get("attendeeCount")
    require(count is None or type(count) is int and count >= 0)
    return {
        "ref": ref, "status": item["status"], "version": item.get("version"), "title": item.get("title"),
        "start": _decode_time(item["start"]) if "start" in item else None,
        "end": _decode_time(item["end"]) if "end" in item else None,
        "location": item.get("location"), "my_response": item.get("myResponse"),
        "recurring_event_id": item.get("recurringEventId"),
        "original_start_time": _decode_time(item["originalStartTime"]) if "originalStartTime" in item else None,
        "organizer": _decode_person(item["organizer"]) if "organizer" in item else None, "attendee_count": count,
    }


def decode_event(value: Any) -> CalendarEvent:
    return CalendarEvent(**_snapshot_fields(object_value(value)))


def _decode_attendee(value: Any) -> Attendee:
    item = object_value(value)
    require(_text(item.get("email"), 512) and item.get("responseStatus") in _RESPONSES)
    return Attendee(item["email"], item["responseStatus"], _optional_text(item, "displayName"),
                    _flag(item, "optional"), _flag(item, "self"), _flag(item, "resource"), _flag(item, "organizer"),
                    _optional_text(item, "comment"))


def _decode_conference(value: Any) -> Conference:
    item = object_value(value)
    points = item.get("entryPoints")
    require(isinstance(points, list))
    entries = []
    for point in map(object_value, points):
        require(_text(point.get("type"), 64) and _text(point.get("uri"), 4096))
        entries.append(ConferenceEntryPoint(point["type"], point["uri"], _optional_text(point, "label")))
    return Conference(tuple(entries), _optional_text(item, "name"))


def _decode_attachment(value: Any) -> Attachment:
    item = object_value(value)
    require(_text(item.get("fileUrl"), 4096) and ("mimeType" not in item or _text(item["mimeType"], 255)))
    return Attachment(item["fileUrl"], _optional_text(item, "title"), item.get("mimeType"))


def decode_event_details(value: Any) -> EventDetails:
    item = object_value(value)
    attendees = item.get("attendees", [])
    attachments = item.get("attachments", [])
    require(isinstance(attendees, list) and isinstance(attachments, list)
            and ("description" not in item or isinstance(item["description"], str))
            and all(field not in item or _text(item[field], 4096) for field in ("htmlLink", "hangoutLink"))
            and ("eventType" not in item or _text(item["eventType"], 64))
            and item.get("transparency", "opaque") in ("opaque", "transparent"))
    recurrence = item.get("recurrence", [])
    require(isinstance(recurrence, list) and len(recurrence) <= 1000 and all(_text(line, 8192) for line in recurrence)
            and ("recurrence" not in item or recurrence and "recurringEventId" not in item))
    return EventDetails(
        **_snapshot_fields(item),
        creator=_decode_person(item["creator"]) if "creator" in item else None,
        attendees=tuple(map(_decode_attendee, attendees)), attendees_omitted=_flag(item, "attendeesOmitted"),
        description=item.get("description"), html_link=item.get("htmlLink"), hangout_link=item.get("hangoutLink"),
        conference=_decode_conference(item["conference"]) if "conference" in item else None,
        attachments=tuple(map(_decode_attachment, attachments)), event_type=item.get("eventType"),
        transparency=item.get("transparency"), recurrence=tuple(recurrence),
    )


def _text(value: Any, maximum: int) -> bool:
    return isinstance(value, str) and 1 <= len(value) <= maximum


def _optional_text(item: dict[str, Any], field: str) -> str | None:
    require(field not in item or _text(item[field], 8192))
    return item.get(field)


def decode_room(value: Any) -> Room:
    item = object_value(value)
    capacity = item.get("capacity")
    features = item.get("features")
    require(matches(item.get("email"), CALENDAR_ID) and _text(item.get("name"), 8192)
            and (capacity is None or type(capacity) is int and capacity >= 0)
            and isinstance(features, list) and all(isinstance(feature, str) and len(feature) <= 8192 for feature in features))
    return Room(
        item["email"], item["name"], _optional_text(item, "buildingId"), _optional_text(item, "floorName"), capacity,
        _optional_text(item, "resourceType"), _optional_text(item, "category"), tuple(features),
    )


def decode_building(value: Any) -> Building:
    item = object_value(value)
    floors = item.get("floorNames")
    require(_text(item.get("id"), 1024) and _text(item.get("name"), 8192) and isinstance(floors, list)
            and all(isinstance(floor, str) and len(floor) <= 8192 for floor in floors))
    return Building(item["id"], item["name"], tuple(floors))


def _decode_busy(value: Any) -> CalendarBusy:
    item = object_value(value)
    busy = item.get("busy")
    errors = item.get("errors", [])
    require(isinstance(busy, list) and isinstance(errors, list))
    periods = []
    for period in map(object_value, busy):
        require(_valid_date_time(period.get("start")) and _valid_date_time(period.get("end")))
        periods.append(BusyPeriod(period["start"], period["end"]))
    failures = []
    for error in map(object_value, errors):
        require(_text(error.get("domain"), 128) and _text(error.get("reason"), 128))
        failures.append(FreeBusyError(error["domain"], error["reason"]))
    return CalendarBusy(tuple(periods), tuple(failures))


def decode_free_busy(value: Any) -> FreeBusyResult:
    item = object_value(value)
    require(_valid_date_time(item.get("timeMin")) and _valid_date_time(item.get("timeMax")))
    calendars = object_value(item.get("calendars"))
    require(all(_text(calendar, 1024) for calendar in calendars))
    return FreeBusyResult(item["timeMin"], item["timeMax"],
                          {calendar: _decode_busy(entry) for calendar, entry in calendars.items()})


def decode_notification(value: Any, connection_id: str | None = None) -> Notification:
    item = object_value(value)
    schema = item.get("schemaVersion")
    bound = item.get("connectionId")
    require(type(schema) is int and schema == 1 and matches(bound, UUID))
    require(connection_id is None or connection_id == bound)
    cursor = item.get("cursor")
    require(matches(cursor, _CURSOR) and item.get("notificationId") == bound + ":" + cursor.split(".")[0])
    require(_valid_date_time(item.get("observedAt")))
    fields = item.get("changedFields")
    require(isinstance(fields, list) and all(isinstance(field, str) and field in _FIELDS for field in fields)
            and len(set(fields)) == len(fields))
    kind = item.get("type")
    reason = item.get("reason")
    ref = event = None
    origin = item.get("origin")
    if kind == "connection.gap":
        require(reason == "provider_cursor_expired" and "ref" not in item and "event" not in item and not fields
                and "origin" not in item)
    else:
        require(kind in CALENDAR_TYPES and fields)
        ref = _decode_ref(item.get("ref"))
        event = decode_event(item.get("event"))
        require(event.ref == ref)
        if kind == "event.cancelled":
            require(reason == "provider_cancelled_or_removed" and event.status == "cancelled")
        else:
            require("reason" not in item and event.status != "cancelled")
        require(origin in ("this_consumer", "other"))
    return Notification(
        1, item["notificationId"], cursor, bound, kind, item["observedAt"],
        tuple(_FIELDS[field] for field in fields), ref, event, reason, origin,
    )


def validated_url(value: str, origin_only: bool = False) -> str:
    try:
        require(isinstance(value, str) and len(value) <= 8192 and not re.search(r"[\s\\\x00-\x1f\x7f]", value))
        result = urlsplit(value)
        require(result.hostname and result.username is None and result.password is None and "#" not in value)
        require(result.scheme == "https" or result.scheme == "http" and result.hostname in {"127.0.0.1", "localhost", "::1"})
        require(result.port is None or 1 <= result.port <= 65535)
        if origin_only:
            require(result.path in ("", "/") and "?" not in value)
            return result.scheme + "://" + result.netloc
        return result.geturl()
    except (ValueError, CalendarError):
        raise CalendarError("INVALID_ARGUMENT" if origin_only else "INVALID_RESPONSE") from None
