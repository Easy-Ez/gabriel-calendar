# Gabriel Calendar

**Real-time Google Calendar SDKs for Node.js and Python.**

Listen for meeting invitations, reschedules, cancellations, and RSVP changes on a user's primary calendar. Query pending invitations, reply to them, and create, update, or cancel single events. The Gabriel Calendar service handles Google OAuth and calendar sync. The SDK delivers changes to your app over SSE.

[简体中文](README.zh-CN.md) · [Quick start](#quick-start) · [Client API](#client-api) · [Architecture](#architecture)

## SDKs

| Language | Package | Status |
| --- | --- | --- |
| TypeScript / Node.js | [`gabriel-calendar` on npm](https://www.npmjs.com/package/gabriel-calendar) | Preview |
| Python | [`gabriel-calendar` on PyPI](https://pypi.org/project/gabriel-calendar/), import `gabriel_calendar` | Preview |

## Quick start

Version 0.2 replaces per-user project credentials with a shared enrollment token. Use the 0.2 SDK with a service that supports shared enrollment.

Ask your operator for the HTTPS base URL and the team's shared enrollment token. Set `GABRIEL_BASE_URL` to the service origin, such as `https://calendar.example.invalid`, and inject `GABRIEL_ENROLLMENT_TOKEN` from your secret store. `connect()` opens Google consent and obtains a separate credential for your account. In Google Testing mode, choose an account on the test-user list.

### Node.js (22+)

```bash
npm install gabriel-calendar
```

Save as `listen.mjs` and run `node listen.mjs`.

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

### Python (3.11+)

```bash
python -m pip install gabriel-calendar
```

Save as `listen.py` and run `python listen.py`.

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

After the first sync completes, send a new test invitation to the connected account. The listener prints `invitation.received`. To resume after a restart, save the consumer grant with `saveGrant` or `save_grant` and reuse it with the client constructor.

## Client API

- [Node.js SDK guide](sdks/node/README.md#client-api) and [Python SDK guide](sdks/python/README.md#client-api) cover client options, listening, invitation queries, RSVP, and event writes.
- [Shared SDK contract and examples](spec/api.md#sdk-surface) show both languages side by side. See also the [notification schema](spec/schema/notification.schema.json) and [error reference](spec/api.md#events-and-errors).

## Architecture

### First connection

The operator creates one shared enrollment token at `/admin`. The service issues a short-lived credential for each authorization session and identifies the account through Google. [Administration and onboarding](docs/zh-CN/testing.md#接入码与连接管理)

```mermaid
sequenceDiagram
    actor U as User
    participant S as SDK
    participant G as Gabriel service
    participant C as Google

    U->>S: Run connect()
    S->>G: Start enrollment with the team token
    G-->>S: Google consent URL and private session credential
    S-->>U: Open the browser
    U->>C: Choose an account and allow Calendar access
    C-->>U: Redirect to the Gabriel callback
    U->>G: Browser delivers the authorization code
    G->>C: Exchange the code, verify identity and find the primary calendar
    C-->>G: Google account ID, offline access and primary calendar
    S->>G: Check and redeem the session with its private credential
    G-->>S: Connection ID, consumer ID, and consumer credential
    Note over G,C: Background sync builds the baseline, then registers events.watch
```

### From a calendar change to your app

```mermaid
sequenceDiagram
    participant C as Google Calendar
    participant G as Gabriel service
    participant D as PostgreSQL
    participant S as SDK

    S->>G: Open SSE with the consumer credential
    G-->>S: ready
    C->>G: Webhook signals a calendar change
    G->>C: Request changes with the saved sync token
    C-->>G: Changed events and new sync token
    G->>D: Commit the snapshot, sync token, and pending notifications
    G-->>S: Deliver notification over SSE
    S->>G: ACK after the handler succeeds
    G->>D: Save the consumer's delivery checkpoint
```

Periodic sync covers missed Google callbacks. On reconnect, the same consumer resumes from its saved checkpoint. For a write, the service validates the consumer grant and limits the operation to the linked primary calendar before calling Google.

## Highlights

- **Invitation workflows.** Listen for new invitations, list invitations that need a reply, and set your own RSVP to accepted, tentative, or declined, optionally with a note to the organizer.
- **Meeting details.** List the meetings in a time range, including declined ones, and read a meeting's organizer, guests and their replies, description, Meet link and attachments. Notifications tell whether your own consumer's write caused the change.
- **Durable delivery.** The SDK reconnects and resumes from the last acknowledged notification. It acknowledges a notification after its handlers succeed. After an outage longer than the retention period it reports the gap and continues with the same grant. `isRetryable` tells which errors to retry.
- **Event writes.** Once connected, create single timed events with a description, location and Google Meet link using an idempotency key, or update, invite and remove guests, and cancel events you organize using their current version. Pass `notifyGuests` or `notify_guests` explicitly when guests are involved.
- **Rooms and availability.** List your Google Workspace organization's meeting rooms, check when you, coworkers and rooms are busy, and book a room by adding it to an event you create.

## Service and development

One deployment serves one Google test project and can connect the primary calendars of multiple approved users. The operator maintains OAuth, the webhook, and PostgreSQL. [Service setup and deployment](docs/zh-CN/testing.md) · [HTTP API](spec/api.md#http-endpoints) · [Synchronization behavior](spec/behavior.md)

```bash
npm ci
npm test
npm run test:python
```

Both SDKs ship an in-memory fake service for application tests without network access. [Test doubles](spec/api.md#test-doubles) · [Hosting the SDK in a Node.js daemon](docs/sdk-integration.md)

[Contributing](CONTRIBUTING.md)

## License

Gabriel Calendar is independent of Google and uses the [MIT license](LICENSE).
