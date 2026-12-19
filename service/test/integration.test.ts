import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { callbackPath, digest, nonce, webhookPath } from "../src/core.js";
import type { Settings } from "../src/core.js";
import { Google } from "../src/google.js";
import { httpServer } from "../src/http.js";
import { migrate } from "../src/main.js";
import { CalendarService } from "../src/service.js";
import { observeVisibility } from "../src/visibility.js";

const calendar = "guest@example.invalid";
const room = "c_synthetic01@resource.calendar.google.com";
const requiredScopes = ["https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events.owned"];
const freeBusyScope = "https://www.googleapis.com/auth/calendar.freebusy";
const roomsScope = "https://www.googleapis.com/auth/admin.directory.resource.calendar.readonly";
const invited = (id: string, title = "Synthetic meeting") => ({
  id, etag: '"v1"', summary: title, status: "confirmed", updated: "2029-12-31T23:59:59.500Z",
  start: { date: "2030-01-01" }, end: { date: "2030-01-02" },
  organizer: { email: "organizer@example.invalid" },
  attendees: [
    { email: "organizer@example.invalid", organizer: true, responseStatus: "accepted" },
    { email: calendar, self: true, responseStatus: "needsAction" },
    { email: "other@example.invalid", responseStatus: "accepted" },
  ],
});

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

test("service CLI migrates and serves readiness", { skip: !process.env.GABRIEL_TEST_DATABASE_URL, timeout: 8000 }, async () => {
  const database = process.env.GABRIEL_TEST_DATABASE_URL!;
  const main = new URL("../src/main.js", import.meta.url);
  const adminToken = nonce();
  const env = {
    ...process.env, DATABASE_URL: database, PUBLIC_BASE_URL: "https://calendar.example.invalid",
    GOOGLE_CLIENT_ID: "synthetic-web-client", GOOGLE_CLIENT_SECRET: nonce(), GABRIEL_DATA_KEY: nonce(),
    GABRIEL_ADMIN_TOKEN_DIGEST: digest(adminToken),
    HOST: "127.0.0.1",
  };
  const args = [decodeURIComponent(main.pathname)];
  const migration = spawn(process.execPath, [...args, "migrate"], { env, stdio: "ignore" });
  assert.equal((await once(migration, "exit"))[0], 0);

  // The smoke test must never start a worker against a database with existing connections.
  const db = new pg.Pool({ connectionString: database });
  try {
    assert.equal((await db.query("SELECT 1 FROM connections LIMIT 1")).rowCount, 0);
  } finally {
    await db.end();
  }
  const reservation = createServer();
  const base = await listen(reservation);
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const processEnv = { ...env, PORT: new URL(base).port };
  const child = spawn(process.execPath, args, { env: processEnv, stdio: "ignore" });
  const exited = once(child, "exit");
  try {
    let healthy: Response | undefined;
    for (let i = 0; i < 50 && child.exitCode === null; i++) {
      healthy = await fetch(base + "/healthz", { signal: AbortSignal.timeout(500) }).catch(() => undefined);
      if (healthy?.ok) break;
      await delay(50);
    }
    assert.equal(healthy?.status, 200);
    const { version } = JSON.parse(await readFile(new URL("../../../sdks/node/package.json", import.meta.url), "utf8"));
    const health = await healthy?.json() as { status: string; version: string; commit?: string };
    // Readiness names the release the build-info step stamped, never configuration or secrets.
    assert.deepEqual(health, { status: "ok", version, ...(health.commit === undefined ? {} : { commit: health.commit }) });
    assert(health.commit === undefined || /^[0-9a-f]{40}(-dirty)?$/.test(health.commit));
    const signIn = (password: string) => fetch(base + "/admin/login", {
      method: "POST", redirect: "manual", headers: { Origin: env.PUBLIC_BASE_URL },
      body: new URLSearchParams({ username: "admin", password }),
    });
    const login = await fetch(base + "/admin/login");
    assert.equal(login.status, 200);
    assert.match(await login.text(), /autocomplete="current-password"/);
    const signedIn = await signIn(adminToken);
    assert.equal(signedIn.status, 303);
    const cookie = /^(__Host-gabriel_admin=[A-Za-z0-9_-]{43});/.exec(signedIn.headers.get("set-cookie") ?? "")?.[1];
    assert(cookie);
    const dashboard = await fetch(base + "/admin", { headers: { Cookie: cookie } });
    assert.equal(dashboard.status, 200);
    assert.equal(dashboard.headers.get("referrer-policy"), "same-origin");
    assert.match(await dashboard.text(), /No enrollment token has been created/);

    // An operator replaces a forgotten password from the server; sessions end and locks clear.
    const recovered = nonce().slice(0, 30);
    const reset = spawn(process.execPath, [...args, "reset-admin-password"], { env, stdio: ["pipe", "ignore", "ignore"] });
    reset.stdin.end(recovered + "\n");
    assert.equal((await once(reset, "exit"))[0], 0);
    assert.equal((await fetch(base + "/admin", { headers: { Cookie: cookie }, redirect: "manual" })).status, 303);
    assert.equal((await signIn(adminToken)).status, 400);
    assert.equal((await signIn(recovered)).status, 303);
    const short = spawn(process.execPath, [...args, "reset-admin-password"], { env, stdio: ["pipe", "ignore", "ignore"] });
    short.stdin.end("too short\n");
    assert.equal((await once(short, "exit"))[0], 2);
  } finally {
    child.kill("SIGTERM");
    assert.equal((await exited)[0], 0);
    const cleanup = new pg.Pool({ connectionString: database });
    await cleanup.query("DELETE FROM admin_password; DELETE FROM admin_sessions; DELETE FROM admin_login_throttle")
      .finally(() => cleanup.end());
  }
});

test("Google HTTP simulation with PostgreSQL", { skip: !process.env.GABRIEL_TEST_DATABASE_URL }, async t => {
  const ajv = new Ajv2020.Ajv2020();
  addFormats.default(ajv);
  const schema = JSON.parse(await readFile(new URL("../../../spec/schema/notification.schema.json", import.meta.url), "utf8"));
  const validate = ajv.compile(schema);
  const fixture = JSON.parse(await readFile(new URL("../../../spec/fixtures/mvp.json", import.meta.url), "utf8"));
  for (const notice of Object.values(fixture.notifications)) assert(validate(notice), JSON.stringify(validate.errors));
  for (const notice of fixture.invalidNotifications) assert(!validate(notice));

  const pool = new pg.Pool({ connectionString: process.env.GABRIEL_TEST_DATABASE_URL });
  let stopDelivery = () => {};
  let stopServer = () => {};
  t.after(() => {
    stopServer();
    stopDelivery();
    return pool.end();
  });
  await migrate(pool);
  await migrate(pool);

  const adminToken = nonce();
  const organizerSubject = "synthetic-organizer";
  let authorizedSubject = organizerSubject;
  const visitorCalendar = "visitor@example.invalid";
  const access = nonce();
  const refresh = nonce();
  const code = nonce();
  const config: Settings = {
    baseUrl: "https://calendar.example.invalid", googleClientId: "synthetic-web-client", googleClientSecret: nonce(),
    dataKey: randomBytes(32), adminTokenDigest: digest(adminToken),
    tickMs: 5, catchupMs: 10_000, retentionMs: 60_000, renewLeadMs: 60_000,
    trustProxy: true, enrollmentPerMinute: 10_000, requestsPerMinute: 10_000,
  };
  const live = new Map([["baseline", invited("baseline")]]);
  const createdEvents = new Map<string, ReturnType<typeof invited>>();
  const changes: unknown[] = [];
  const visitorChanges: unknown[] = [];
  let hideVisitorLookup = false;
  let visitorListCalls = 0;
  const guestWrites: string[] = [];
  const watchRecords: { id: string; token: string; resource: string }[] = [];
  let base = "";
  let exchanges = 0;
  let refreshes = 0;
  let oauthChallenge = "";
  let requestedScopes: string[] = [];
  let grantRefresh = true;
  let grantFullScope = true;
  let grantOptionalScopes = true;
  let directoryCalls = 0;
  let freeBusyStatus = 200;
  let roomCreates = 0;
  let primaryOwner = true;
  let duringExchange: (() => Promise<void>) | undefined;
  let duringBaseline: (() => Promise<void>) | undefined;
  let duringWatch: (() => Promise<void>) | undefined;
  let failBaseline = false;
  let skipVisitorSyncPush = false;
  let authorizedCalendar = calendar;
  let pageFailure = false;
  let duringPage: (() => Promise<void>) | undefined;
  let invalidateCursor = false;
  let revoke = false;
  let stopped = 0;
  let patchStatus = 200;
  let createCalls = 0;
  let failAfterCreate = false;
  let failCreatedLookup = false;
  let manageCalls = 0;
  let manageStatus = 200;
  let meetUnavailable = false;
  const rangeQueries: Record<string, string>[] = [];
  const instanceQueries: Record<string, string>[] = [];
  // Expanded instances of recurring series, keyed by instance ID, as Google's instances endpoint reports them.
  const seriesInstances = new Map<string, Record<string, any>>();
  let fakeError: unknown;
  const fake = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url!, "http://localhost");
      const path = url.pathname;
      const send = (data: unknown, status = 200) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
      const data = async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        return Buffer.concat(chunks).toString();
      };
      if (path === "/token") {
        const params = new URLSearchParams(await data());
        assert(params.get("client_secret") === config.googleClientSecret);
        if (params.get("grant_type") === "authorization_code") {
          exchanges++;
          assert(params.get("code") === code);
          assert.equal(digest(params.get("code_verifier")!), oauthChallenge);
          assert.equal(params.get("redirect_uri"), config.baseUrl + callbackPath);
          await duringExchange?.();
          return send({
            access_token: access, expires_in: 20,
            ...(grantRefresh ? { refresh_token: refresh } : {}),
            scope: !grantFullScope ? requiredScopes[0] :
              (grantOptionalScopes ? requestedScopes : ["openid", ...requiredScopes]).join(" "),
          });
        }
        refreshes++;
        assert(params.get("refresh_token") === refresh);
        if (revoke) return send({ error: "invalid_grant" }, 400);
        return send({ access_token: access, expires_in: 20 });
      }
      assert(req.headers.authorization === "Bearer " + access);
      if (path === "/userinfo") return send({ sub: authorizedSubject });
      if (path === "/users/me/calendarList/primary") {
        return send({ id: authorizedCalendar, accessRole: primaryOwner ? "owner" : "reader", primary: true });
      }
      if (path === "/directory/customer/my_customer/resources/calendars") {
        directoryCalls++;
        assert.equal(url.searchParams.get("maxResults"), "500");
        assert.match(url.searchParams.get("fields")!, /^nextPageToken,items\(resourceName,resourceEmail,/);
        if (!url.searchParams.has("pageToken")) {
          return send({ items: [{ resourceName: "Synthetic Room", resourceEmail: room, buildingId: "synthetic-building",
            floorName: "7", capacity: 8, resourceType: "Meeting room", resourceCategory: "CONFERENCE_ROOM",
            featureInstances: [{ feature: { name: "Display" } }] }], nextPageToken: "rooms-2" });
        }
        assert.equal(url.searchParams.get("pageToken"), "rooms-2");
        return send({ items: [{ resourceName: "Synthetic Booth", resourceEmail: "c_synthetic02@resource.calendar.google.com" }] });
      }
      if (path === "/directory/customer/my_customer/resources/buildings") {
        return send({ buildings: [{ buildingId: "synthetic-building", buildingName: "Synthetic Tower", floorNames: ["6", "7"] }] });
      }
      if (path === "/freeBusy") {
        assert.equal(req.method, "POST");
        const query = JSON.parse(await data());
        assert.deepEqual(query, { timeMin: "2030-01-03T01:00:00.000Z", timeMax: "2030-01-03T10:00:00.000Z",
          items: [{ id: "primary" }, { id: room }, { id: "missing@example.invalid" }] });
        if (freeBusyStatus !== 200) {
          return send({ error: { code: 403, errors: [{ reason: "insufficientPermissions" }] } }, freeBusyStatus);
        }
        return send({ kind: "calendar#freeBusy", timeMin: query.timeMin, timeMax: query.timeMax, calendars: {
          primary: { busy: [{ start: "2030-01-03T02:00:00Z", end: "2030-01-03T03:00:00Z" }] },
          [room]: { busy: [] },
          "missing@example.invalid": { errors: [{ domain: "global", reason: "notFound" }], busy: [] },
        } });
      }
      if (path === "/channels/stop") {
        const channel = JSON.parse(await data());
        assert(watchRecords.some(record => record.id === channel.id && record.resource === channel.resourceId));
        stopped++;
        return res.writeHead(204).end();
      }
      const eventsPath = "/calendars/" + encodeURIComponent(calendar) + "/events";
      const visitorPath = "/calendars/" + encodeURIComponent(visitorCalendar) + "/events";
      if (path === eventsPath + "/watch" || path === visitorPath + "/watch") {
        const watch = JSON.parse(await data());
        assert.equal(watch.address, config.baseUrl + webhookPath);
        assert.equal(watch.type, "web_hook");
        const record = { id: watch.id, token: watch.token, resource: "synthetic-resource" };
        watchRecords.push(record);
        if (path !== visitorPath + "/watch" || !skipVisitorSyncPush) {
          assert.equal((await push(record, 1, "sync")).status, 204);
        }
        await duringWatch?.();
        return send({ id: record.id, resourceId: record.resource, expiration: Date.now() + 86400_000 });
      }
      if (path === visitorPath) {
        if (url.searchParams.has("iCalUID")) {
          const uid = url.searchParams.get("iCalUID");
          const copy = visitorChanges.findLast(value => (value as { iCalUID?: string }).iCalUID === uid);
          return send({ items: copy && !hideVisitorLookup ? [copy] : [] });
        }
        visitorListCalls++;
        const cursor = Number(url.searchParams.get("syncToken"));
        return send({ items: visitorChanges.slice(cursor), nextSyncToken: String(visitorChanges.length) });
      }
      if (path.startsWith(visitorPath + "/")) {
        const id = path.split("/").at(-1);
        const copy = visitorChanges.findLast(value => (value as { id: string }).id === id);
        return copy ? send(copy) : send({}, 404);
      }
      if (path === eventsPath) {
        if (req.method === "POST") {
          createCalls++;
          const { id, summary, start, end, transparency, reminders, extendedProperties, attendees, description, location,
            conferenceData, ...other } = JSON.parse(await data());
          assert.match(id, /^[a-f0-9]{32}$/);
          assert.equal(transparency, "transparent");
          assert.deepEqual(reminders, { useDefault: false });
          assert.deepEqual(other, {});
          assert.equal(url.searchParams.get("conferenceDataVersion"), conferenceData ? "1" : null);
          if (conferenceData) {
            assert.deepEqual(conferenceData, { createRequest: { requestId: id, conferenceSolutionKey: { type: "hangoutsMeet" } } });
            if (meetUnavailable) return send({ error: { code: 400, errors: [{ reason: "invalid" }] } }, 400);
          }
          if (createdEvents.has(id)) return send({}, 409);
          const meet = conferenceData && { hangoutLink: "https://meet.example.invalid/syn-thet-ic",
            conferenceData: { conferenceSolution: { name: "Google Meet" },
              entryPoints: [{ entryPointType: "video", uri: "https://meet.example.invalid/syn-thet-ic" }] } };
          const entry = { id, summary, start, end, status: "confirmed", etag: '"created"', iCalUID: id + "@provider.example.invalid",
            updated: "2029-12-31T23:59:59.500Z",
            organizer: { email: calendar, self: true }, attendees: attendees ?? [], extendedProperties,
            ...(description === undefined ? {} : { description }), ...(location === undefined ? {} : { location }), ...meet };
          const people = (attendees ?? []).filter((attendee: { resource?: boolean }) => !attendee.resource);
          const resources = (attendees ?? []).filter((attendee: { resource?: boolean }) => attendee.resource);
          if (resources.length) {
            roomCreates++;
            assert.deepEqual(resources, [{ email: room, resource: true }]);
            if (!people.length) assert.equal(url.searchParams.get("sendUpdates"), null);
          }
          if (people.length) {
            assert.deepEqual(people, [{ email: visitorCalendar }]);
            const mode = url.searchParams.get("sendUpdates");
            guestWrites.push("create:" + mode);
            if (mode === "all") visitorChanges.push({ ...entry, id: "copy" + id, updated: "2029-12-31T23:59:59.500Z", organizer: { email: calendar },
              attendees: [{ email: visitorCalendar, self: true, responseStatus: "needsAction" }] });
          }
          createdEvents.set(id, entry);
          live.set(id, entry);
          changes.push(entry);
          return failAfterCreate ? send({}, 503) : send(entry);
        }
        assert.equal(url.searchParams.get("singleEvents"), "true");
        if (url.searchParams.has("timeMin")) {
          rangeQueries.push(Object.fromEntries(url.searchParams));
          assert.equal(url.searchParams.get("orderBy"), "startTime");
          assert.match(url.searchParams.get("fields")!, /^nextPageToken,items\(id,status,etag,/);
          const offset = Number(url.searchParams.get("pageToken") ?? "0");
          if (!Number.isInteger(offset)) return send({ error: { code: 400, errors: [{ reason: "invalid" }] } }, 400);
          const bound = (time: { date?: string; dateTime?: string }) => Date.parse(time.dateTime ?? time.date!);
          const words = url.searchParams.get("q");
          const items = [...live.values()].filter(entry => entry.status !== "cancelled" &&
            bound(entry.end) > Date.parse(url.searchParams.get("timeMin")!) &&
            bound(entry.start) < Date.parse(url.searchParams.get("timeMax")!) && (!words || entry.summary.includes(words)))
            .sort((a, b) => bound(a.start) - bound(b.start) || a.id.localeCompare(b.id));
          const size = Number(url.searchParams.get("maxResults"));
          return send({ items: items.slice(offset, offset + size),
            ...(items.length > offset + size ? { nextPageToken: String(offset + size) } : {}) });
        }
        assert.equal(url.searchParams.get("showDeleted"), "true");
        const sync = url.searchParams.get("syncToken");
        if (sync && invalidateCursor) { invalidateCursor = false; return send({}, 410); }
        if (!sync) {
          await duringBaseline?.();
          if (failBaseline) return send({}, 503);
          return send({ items: [...live.values()], nextSyncToken: String(changes.length) });
        }
        const index = Number(sync);
        const page = url.searchParams.get("pageToken");
        if (page) {
          if (pageFailure) return send({}, 503);
          return send({ items: changes.slice(index + 1), nextSyncToken: String(changes.length) });
        }
        if (duringPage) {
          const fn = duringPage;
          duringPage = undefined;
          await fn();
        }
        if (changes.length - index > 1) return send({ items: changes.slice(index, index + 1), nextPageToken: "next" });
        return send({ items: changes.slice(index), nextSyncToken: String(changes.length) });
      }
      if (path.startsWith(eventsPath + "/") && path.endsWith("/instances")) {
        assert.equal(req.method, "GET");
        const seriesId = path.split("/").at(-2)!;
        instanceQueries.push(Object.fromEntries(url.searchParams));
        assert.equal(url.searchParams.get("showDeleted"), "true");
        assert.equal(url.searchParams.get("singleEvents"), null);
        assert.match(url.searchParams.get("fields")!, /^nextPageToken,items\(id,status,etag,.*,recurrence\)$/);
        const offset = Number(url.searchParams.get("pageToken") ?? "0");
        if (!Number.isInteger(offset)) return send({ error: { code: 400, errors: [{ reason: "invalid" }] } }, 400);
        const bound = (time: { date?: string; dateTime?: string }) => Date.parse(time.dateTime ?? time.date!);
        const timeMin = url.searchParams.get("timeMin");
        const timeMax = url.searchParams.get("timeMax");
        // Google filters by the instance's times and lists instances in their original order.
        const items = [...seriesInstances.values()].filter(item => item.recurringEventId === seriesId &&
          (!timeMin || bound(item.end ?? item.originalStartTime) > Date.parse(timeMin)) &&
          (!timeMax || bound(item.start ?? item.originalStartTime) < Date.parse(timeMax)))
          .sort((a, b) => bound(a.originalStartTime) - bound(b.originalStartTime));
        const size = Number(url.searchParams.get("maxResults"));
        return send({ items: items.slice(offset, offset + size),
          ...(items.length > offset + size ? { nextPageToken: String(offset + size) } : {}) });
      }
      if (path.startsWith(eventsPath + "/")) {
        const id = path.split("/").at(-1)!;
        const entry = live.get(id);
        if (!entry) return send({}, 404);
        if (req.method === "GET" && failCreatedLookup && createdEvents.has(id)) return send({}, 503);
        if (req.method === "GET") return send(entry);
        if (createdEvents.has(id)) {
          manageCalls++;
          assert.equal(req.headers["if-match"], entry.etag);
          const mode = url.searchParams.get("sendUpdates");
          const withGuests = entry.attendees.some(attendee => !(attendee as { resource?: boolean }).resource);
          if (withGuests) guestWrites.push(req.method + ":" + mode);
          else assert.equal(mode, "none");
          if (manageStatus !== 200) return send({}, manageStatus);
          if (req.method === "DELETE") {
            assert.equal(await data(), "");
            live.set(id, { ...entry, status: "cancelled" });
            changes.push({ id, status: "cancelled" });
            if (withGuests && mode === "all") visitorChanges.push({ id: "copy" + id, status: "cancelled" });
            return res.writeHead(204).end();
          }
          assert.equal(req.method, "PATCH");
          const update = JSON.parse(await data());
          assert(Object.keys(update).every(key => ["start", "end", "description", "location", "attendees"].includes(key)));
          const changed = { ...entry, ...update, etag: entry.etag === '"updated"' ? '"updated2"' : '"updated"' };
          live.set(id, changed);
          changes.push(changed);
          if (withGuests && mode === "all") visitorChanges.push({ ...changed, id: "copy" + id, updated: "2029-12-31T23:59:59.500Z",
            organizer: { email: calendar }, attendees: [{ email: visitorCalendar, self: true, responseStatus: "needsAction" }] });
          return send(changed);
        }
        assert.equal(req.method, "PATCH");
        assert.equal(url.searchParams.get("sendUpdates"), "none");
        assert.equal(req.headers["if-match"], entry.etag);
        const patch = JSON.parse(await data());
        assert.equal(patch.attendeesOmitted, true);
        assert.equal(patch.attendees.length, 1);
        assert.equal(patch.attendees[0].email, calendar);
        if (patchStatus !== 200) return send({}, patchStatus);
        const { responseStatus, comment } = patch.attendees[0];
        const updated = { ...entry, etag: '"v2"', attendees: entry.attendees.map(attendee =>
          attendee.self ? { ...attendee, responseStatus, ...(comment === undefined ? {} : { comment }) } : attendee) };
        live.set(id, updated);
        if ("recurrence" in entry) {
          // Google answers every instance of the series and reports each instance's revision to sync, not the series.
          for (const [key, item] of seriesInstances) {
            if (item.recurringEventId !== id || item.status === "cancelled") continue;
            const instance = { ...item, etag: '"answered"', attendees: item.attendees.map((attendee: { self?: boolean }) =>
              attendee.self ? { ...attendee, responseStatus, ...(comment === undefined ? {} : { comment }) } : attendee) };
            seriesInstances.set(key, instance);
            changes.push(instance);
          }
          return send(updated);
        }
        changes.push(updated);
        return send(updated);
      }
      assert.fail("Unexpected provider route");
    })().catch(error => {
      fakeError = error;
      res.writeHead(500).end();
    });
  });
  const provider = await listen(fake);
  t.after(() => { fake.close(); fake.closeAllConnections(); });
  const google = new Google(config, { auth: provider + "/authorize", token: provider + "/token", calendar: provider,
    userinfo: provider + "/userinfo", directory: provider + "/directory" });
  let service = new CalendarService(pool, config, google);
  const serving = service;
  await serving.startDelivery();
  stopDelivery = () => serving.stopDelivery();
  const server = httpServer(serving);
  base = await listen(server);
  stopServer = () => { server.close(); server.closeAllConnections(); };

  function push(watch: typeof watchRecords[number], message: number, state = "exists") {
    return fetch(base + webhookPath, { method: "POST", headers: {
      "X-Goog-Channel-Id": watch.id, "X-Goog-Channel-Token": watch.token, "X-Goog-Resource-Id": watch.resource,
      "X-Goog-Resource-State": state, "X-Goog-Message-Number": String(message),
    } });
  }

  function request(path: string, credential: string, method = "GET", body?: object, headers?: Record<string, string>) {
    return fetch(base + path, {
      method, headers: { Authorization: "Bearer " + credential, "Content-Type": "application/json", ...headers },
      body: body && JSON.stringify(body),
    });
  }

  const adminSessions = new Map<string, string>();
  function signIn(password: string, address = "203.0.113.10", username = "admin", origin = config.baseUrl) {
    return fetch(base + "/admin/login", { method: "POST", redirect: "manual",
      headers: { Origin: origin, "X-Real-IP": address }, body: new URLSearchParams({ username, password }) });
  }
  async function adminSession(password: string) {
    if (!adminSessions.has(password)) {
      const response = await signIn(password);
      const cookie = /^(__Host-gabriel_admin=[A-Za-z0-9_-]{43});/.exec(response.headers.get("set-cookie") ?? "")?.[1];
      if (response.status !== 303 || !cookie) return undefined;
      adminSessions.set(password, cookie);
    }
    return adminSessions.get(password);
  }
  async function admin(path: string, method = "GET", origin = config.baseUrl, credential = adminToken, body?: URLSearchParams) {
    const cookie = await adminSession(credential);
    return fetch(base + path, { method, redirect: "manual", headers: {
      Origin: origin, "X-Real-IP": "203.0.113.10", ...(cookie ? { Cookie: cookie } : {}),
    }, body });
  }

  async function rotate() {
    const response = await admin("/admin/token/rotate", "POST");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const match = /id="access-code" value="([A-Za-z0-9_-]{43})"/.exec(await response.text());
    assert(match, "admin can copy the generated token");
    return match[1]!;
  }

  async function json(response: Response, status = 200): Promise<any> {
    assert.equal(response.status, status);
    assert(response.headers.has("x-request-id"));
    return response.json();
  }

  async function directWrite(result: Promise<Response>, status = 200) {
    const started = Date.now();
    const response = await result;
    const confirmation = response.headers.get("x-gabriel-google-confirmed-at");
    assert(confirmation && /^\d{13}$/.test(confirmation));
    assert(Number(confirmation) >= started && Number(confirmation) <= Date.now());
    return json(response, status);
  }

  let teamToken = await rotate();
  const anonymous = await fetch(base + "/admin", { redirect: "manual" });
  assert.equal(anonymous.status, 303);
  assert.equal(anonymous.headers.get("location"), "/admin/login");
  assert(!(await anonymous.text()).includes(teamToken));
  assert.equal((await fetch(base + "/admin/token/rotate", { method: "POST", headers: { Origin: config.baseUrl } })).status, 401);
  assert.equal((await admin("/admin", "GET", config.baseUrl, teamToken)).status, 303);
  const signInPage = await fetch(base + "/admin/login");
  assert.equal(signInPage.status, 200);
  assert.match(await signInPage.text(), /autocomplete="username"[\s\S]*autocomplete="current-password"/);
  const issued = await signIn(adminToken, "203.0.113.11");
  assert.equal(issued.status, 303);
  assert.match(issued.headers.get("set-cookie")!, /^__Host-gabriel_admin=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=43200$/);
  assert.equal((await signIn(adminToken, "203.0.113.11", "root")).status, 400);
  assert.equal((await signIn(adminToken, "203.0.113.11", "admin", "https://untrusted.example.invalid")).status, 403);
  const signedOut = /^(__Host-gabriel_admin=[^;]+)/.exec(issued.headers.get("set-cookie")!)![1]!;
  assert.equal((await fetch(base + "/admin", { headers: { Cookie: signedOut }, redirect: "manual" })).status, 200);
  const logout = await fetch(base + "/admin/logout", { method: "POST", redirect: "manual",
    headers: { Cookie: signedOut, Origin: config.baseUrl } });
  assert.equal(logout.status, 303);
  assert.match(logout.headers.get("set-cookie")!, /Max-Age=0/);
  assert.equal((await fetch(base + "/admin", { headers: { Cookie: signedOut }, redirect: "manual" })).status, 303);

  // Repeated failures from one address lock it, before any password is checked; other addresses are unaffected.
  const attacker = "198.51.100.7";
  for (let attempt = 1; attempt <= 5; attempt++) assert.equal((await signIn(nonce(), attacker)).status, 400);
  const locked = await signIn(adminToken, attacker);
  assert.equal(locked.status, 429);
  assert(Number(locked.headers.get("retry-after")) > 0 && Number(locked.headers.get("retry-after")) <= 60);
  assert.match(await locked.text(), /Too many failed attempts/);
  assert.equal((await signIn(adminToken, "198.51.100.8")).status, 303);
  await pool.query("UPDATE admin_login_throttle SET locked_until=now()-interval '1 second' WHERE scope=$1", ["ip:" + attacker]);
  assert.equal((await signIn(nonce(), attacker)).status, 400);
  const { rows: [lock] } = await pool.query(
    "SELECT failures, extract(epoch FROM locked_until-now()) AS wait FROM admin_login_throttle WHERE scope=$1", ["ip:" + attacker]);
  assert.equal(lock.failures, 6);
  assert(lock.wait > 60 && lock.wait <= 120, "the lock doubles after each further failure");
  await pool.query("DELETE FROM admin_login_throttle");
  assert.equal((await admin("/admin/token/rotate", "POST", "https://untrusted.example.invalid")).status, 403);
  assert.equal((await admin("/admin/token/reveal", "POST", "https://untrusted.example.invalid")).status, 403);
  assert.equal((await admin("/admin/token/reveal", "GET")).status, 404);
  const overview = await admin("/admin");
  assert.equal(overview.headers.get("cache-control"), "no-store");
  const overviewHtml = await overview.text();
  assert(overviewHtml.includes(`id="access-code" value="${teamToken}"`));
  assert(overviewHtml.includes('id="copy-code"'));
  assert(!overviewHtml.includes('action="/admin/token/reveal"'));

  async function consentSession(response: Response, expected: string[], incremental = false) {
    const { sessionId, authorizationUrl, sessionCredential, requestedFeatures } = await json(response, 201);
    const auth = new URL(authorizationUrl);
    assert.equal(auth.searchParams.get("access_type"), "offline");
    assert.equal(auth.searchParams.get("prompt"), "select_account consent");
    assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
    requestedScopes = auth.searchParams.get("scope")!.split(" ");
    assert.deepEqual(requestedScopes, ["openid", ...requiredScopes, ...expected]);
    assert.equal(auth.searchParams.get("include_granted_scopes"), incremental ? "true" : null);
    oauthChallenge = auth.searchParams.get("code_challenge")!;
    return { credential: sessionCredential as string, requestedFeatures, path: "/v1/connect-sessions/" + sessionId, callback: base + callbackPath + "?" +
      new URLSearchParams({ code, state: auth.searchParams.get("state")! }) };
  }

  async function begin() {
    return consentSession(await request("/v1/connect-sessions", teamToken, "POST"), [freeBusyScope, roomsScope]);
  }

  async function enroll() {
    const session = await begin();
    assert.equal((await fetch(session.callback)).status, 200);
    return json(await request(session.path + "/consumer", session.credential, "POST"), 201);
  }

  const abandoned = await begin();
  // A pre-upgrade code has only a digest. Saving its encrypted copy preserves its revision.
  await pool.query("UPDATE enrollment_code SET credential_ciphertext=NULL WHERE singleton AND credential_digest=$1",
    [digest(teamToken)]);
  assert.equal((await admin("/admin/token/reveal", "POST")).status, 404);
  const legacyHtml = await (await admin("/admin")).text();
  assert.match(legacyHtml, /Save existing access code/);
  assert(!legacyHtml.includes('id="access-code"'));
  const save = (token: string) => admin("/admin/token/save", "POST", config.baseUrl, adminToken, new URLSearchParams({ token }));
  assert.equal((await save(nonce())).status, 400);
  assert.equal((await save(teamToken)).status, 200);
  assert.equal((await request(abandoned.path, abandoned.credential)).status, 200);
  const revealed = await admin("/admin");
  assert.equal(revealed.status, 200);
  assert.equal(revealed.headers.get("cache-control"), "no-store");
  assert((await revealed.text()).includes(`id="access-code" value="${teamToken}"`));
  const oldToken = teamToken;
  teamToken = await rotate();
  assert(oldToken !== teamToken);
  const replacement = await admin("/admin");
  assert.equal(replacement.status, 200);
  const replacementHtml = await replacement.text();
  assert(replacementHtml.includes(`id="access-code" value="${teamToken}"`));
  assert(!replacementHtml.includes(oldToken));
  assert.equal((await request("/v1/connect-sessions", oldToken, "POST")).status, 401);
  assert.equal((await request(abandoned.path, abandoned.credential)).status, 404);
  assert.equal((await fetch(abandoned.callback)).status, 400);

  const denied = await begin();
  const deniedUrl = new URL(denied.callback);
  deniedUrl.searchParams.delete("code");
  deniedUrl.searchParams.set("error", "access_denied");
  assert.equal((await json(await fetch(deniedUrl), 403)).error.code, "OAUTH_CONSENT_DENIED");
  assert.equal((await fetch(denied.callback)).status, 400);
  assert.equal((await json(await request(denied.path, denied.credential))).oauth.phase, "failed");
  grantRefresh = false;
  assert.equal((await json(await fetch((await begin()).callback), 403)).error.code, "OAUTH_OFFLINE_GRANT_MISSING");
  grantRefresh = true;
  grantFullScope = false;
  assert.equal((await json(await fetch((await begin()).callback), 403)).error.code, "OAUTH_SCOPE_MISSING");
  grantFullScope = true;
  primaryOwner = false;
  assert.equal((await json(await fetch((await begin()).callback), 403)).error.code, "OAUTH_PRIMARY_UNAVAILABLE");
  primaryOwner = true;
  const session = await begin();
  assert.equal((await request(session.path, teamToken)).status, 404);
  assert.equal((await request(session.path, denied.credential)).status, 404);
  assert.equal((await request(session.path + "/consumer", session.credential, "POST")).status, 404);
  assert.deepEqual((await json(await request(session.path, session.credential))).oauth,
    { phase: "waiting_for_callback", durationMs: null });
  duringExchange = async () => {
    const processing = await json(await request(session.path, session.credential));
    assert.equal(processing.status, "pending");
    assert.deepEqual(processing.oauth, { phase: "processing", durationMs: null });
    await delay(10);
  };
  const callbacks = await Promise.all([fetch(session.callback), fetch(session.callback)]);
  duringExchange = undefined;
  assert.deepEqual(callbacks.map(res => res.status).sort(), [200, 400]);
  assert.equal(exchanges, 4);
  const { connectionId } = await json(await request(session.path, session.credential));
  assert.equal((await request(session.path + "/consumer", teamToken, "POST")).status, 404);
  assert.equal((await request(session.path + "/consumer", denied.credential, "POST")).status, 404);
  const redemption = await Promise.all(Array.from({ length: 2 }, () =>
    request(session.path + "/consumer", session.credential, "POST")));
  assert.deepEqual(redemption.map(response => response.status).sort(), [201, 404]);
  const reader = await json(redemption.find(response => response.status === 201)!, 201);
  assert.equal(reader.connectionId, connectionId);

  authorizedSubject = "synthetic-visitor";
  const duplicate = await begin();
  assert.equal((await json(await fetch(duplicate.callback), 403)).error.code, "OAUTH_PRIMARY_IN_USE");
  assert.equal((await json(await request(duplicate.path, duplicate.credential))).status, "failed");
  authorizedSubject = organizerSubject;
  authorizedCalendar = "other@example.invalid";
  const switched = await begin();
  assert.equal((await json(await fetch(switched.callback), 403)).error.code, "OAUTH_PRIMARY_MISMATCH");
  assert.equal((await json(await request(switched.path, switched.credential))).status, "failed");
  authorizedCalendar = calendar;
  const path = "/v1/connections/" + connectionId;
  assert.equal((await request(path, teamToken)).status, 401);
  const secondReader = await enroll();
  const capabilities = ["events.read", "events.rsvp", "events.create", "events.update", "events.cancel",
    "freebusy.read", "rooms.read"];
  assert.deepEqual((await json(await request(path, reader.credential))).capabilities, capabilities);
  assert.deepEqual((await json(await request(path, secondReader.credential))).capabilities, capabilities);
  const consumers = path + "/consumers";
  assert.equal((await request(consumers, teamToken, "POST")).status, 401);
  assert.equal((await request(consumers, session.credential, "POST")).status, 401);
  assert.equal((await request("/v1/connections/" + randomUUID() + "/consumers", reader.credential, "POST")).status, 401);
  assert.equal((await request(consumers, reader.credential, "POST", { features: [] })).status, 400);
  const sibling = await json(await request(consumers, reader.credential, "POST"), 201);
  assert.equal(sibling.connectionId, connectionId);
  assert(![reader.consumerId, secondReader.consumerId].includes(sibling.consumerId));
  assert.notEqual(sibling.credential, reader.credential);
  assert.deepEqual((await json(await request(path, sibling.credential))).capabilities, capabilities);
  assert.equal((await request(consumers + "/" + reader.consumerId + "/notifications", sibling.credential)).status, 401,
    "a sibling reads only its own notifications");

  assert.equal((await request(path + "/rooms", teamToken)).status, 401);
  assert.deepEqual(await json(await request(path + "/rooms", reader.credential)), { rooms: [
    { email: room, name: "Synthetic Room", features: ["Display"], buildingId: "synthetic-building", floorName: "7",
      capacity: 8, resourceType: "Meeting room", category: "CONFERENCE_ROOM" },
    { email: "c_synthetic02@resource.calendar.google.com", name: "Synthetic Booth", features: [] },
  ] });
  assert.equal(directoryCalls, 2);
  assert.equal((await request(path + "/rooms?limit=1", reader.credential)).status, 400);
  assert.deepEqual(await json(await request(path + "/buildings", reader.credential)), { buildings: [
    { id: "synthetic-building", name: "Synthetic Tower", floorNames: ["6", "7"] }] });
  const busyQuery = { timeMin: "2030-01-03T09:00:00+08:00", timeMax: "2030-01-03T18:00:00+08:00",
    calendars: ["primary", room, "missing@example.invalid"] };
  assert.deepEqual(await json(await request(path + "/freebusy", secondReader.credential, "POST", busyQuery)), {
    timeMin: "2030-01-03T01:00:00.000Z", timeMax: "2030-01-03T10:00:00.000Z", calendars: {
      primary: { busy: [{ start: "2030-01-03T02:00:00Z", end: "2030-01-03T03:00:00Z" }] },
      [room]: { busy: [] },
      "missing@example.invalid": { busy: [], errors: [{ domain: "global", reason: "notFound" }] },
    } });
  for (const invalid of [{ calendars: [] }, { calendars: ["primary", "primary"] }, { calendars: ["bad id"] },
    { calendars: Array.from({ length: 51 }, (_, i) => `user${i}@example.invalid`) },
    { timeMax: busyQuery.timeMin }, { timeMin: "2030-01-03T09:00:00" }, { items: [] }]) {
    assert.equal((await request(path + "/freebusy", reader.credential, "POST", { ...busyQuery, ...invalid })).status, 400);
  }
  freeBusyStatus = 403;
  assert.deepEqual((await json(await request(path + "/freebusy", reader.credential, "POST", busyQuery), 403)).error, {
    code: "INSUFFICIENT_SCOPE", message: "The connection was not granted a Google permission this operation needs",
    missingScopes: [freeBusyScope] });
  freeBusyStatus = 200;
  assert.equal((await json(await request(path, reader.credential))).status, "active");
  const readerPath = path + "/consumers/" + reader.consumerId;
  const secondReaderPath = path + "/consumers/" + secondReader.consumerId;
  const streamReader = await enroll();
  const streamPath = path + "/consumers/" + streamReader.consumerId;
  async function openStream(readerEndpoint = streamPath, credential = streamReader.credential) {
    const stop = new AbortController();
    t.after(() => stop.abort());
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      response = await fetch(base + readerEndpoint + "/stream", {
        headers: { Authorization: "Bearer " + credential, Accept: "text/event-stream" },
        signal: stop.signal,
      });
      if (response.status !== 409 || attempt >= 20) break;
      await response.body?.cancel();
      await delay(20);
    }
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type")!, /^text\/event-stream/);
    const body = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    return {
      stop: () => stop.abort(),
      async next() {
        const deadline = setTimeout(() => stop.abort(), 2500);
        try {
          while (!buffer.includes("\n\n")) {
            const { done, value } = await body.read();
            assert(!done);
            buffer += decoder.decode(value, { stream: true });
          }
          const boundary = buffer.indexOf("\n\n");
          const frame = buffer.slice(0, boundary).split("\n");
          buffer = buffer.slice(boundary + 2);
          return { event: frame[0]!.slice(7), data: JSON.parse(frame[1]!.slice(6)) };
        } finally {
          clearTimeout(deadline);
        }
      },
    };
  }
  const poll = async () => {
    const { notifications } = await json(await request(readerPath + "/notifications", reader.credential));
    for (const notification of notifications) assert(validate(notification), JSON.stringify(validate.errors));
    return notifications;
  };
  async function timing(notice: { notificationId: string; connectionId: string }) {
    const seq = notice.notificationId.split(":")[1];
    const { rows: [record] } = await pool.query(
      `SELECT source_webhook_at, observed_at, webhooks_before_sync, webhooks_during_sync, sync_notice_count
       FROM notifications WHERE connection_id=$1 AND seq=$2`, [notice.connectionId, seq]);
    assert(record);
    return record;
  }
  const ack = (cursor: string) => request(readerPath + "/ack", reader.credential, "POST", { cursor });
  const invitations = path + "/calendars/primary/events?rsvp=needsAction";
  const rsvp = path + "/calendars/" + encodeURIComponent(calendar) + "/events/newinvite/rsvp";
  assert.equal((await request(invitations, reader.credential)).status, 409);
  const setupState = async () => (await json(await request(path, reader.credential))).onboarding;
  const bound = await setupState();
  assert.equal(bound.stage, "waiting_for_initial_sync");
  assert(bound.oauthCallbackMs >= 8);
  assert.equal(bound.oauthCallbackMs, (await json(await request(session.path, session.credential))).oauth.durationMs);
  assert.equal(bound.initialSyncMs, null);
  duringBaseline = async () => {
    const initial = await setupState();
    assert.equal(initial.stage, "initial_sync");
    assert.equal(initial.initialSyncMs, null);
    assert(initial.syncQueueMs >= 0);
    await delay(10);
  };
  failBaseline = true;
  await service.tick();
  assert.equal(watchRecords.length, 0);
  assert.equal((await setupState()).stage, "initial_sync");
  failBaseline = false;
  await pool.query("UPDATE connections SET sync_retry_at=now() WHERE id=$1", [connectionId]);
  duringWatch = async () => {
    const pendingWatch = await setupState();
    assert.equal(pendingWatch.stage, "watch_registration");
    assert(pendingWatch.initialSyncMs >= 18);
    assert.equal(pendingWatch.watchRegistrationMs, null);
    assert(pendingWatch.firstWebhookMs >= 0);
    assert.equal(pendingWatch.totalMs, null);
    await delay(10);
  };
  await service.tick();
  duringBaseline = duringWatch = undefined;
  const initialTiming = await setupState();
  assert.equal(initialTiming.stage, "ready");
  assert(initialTiming.watchRegistrationMs > initialTiming.firstWebhookMs);
  assert(initialTiming.totalMs >= initialTiming.oauthCallbackMs + initialTiming.initialSyncMs);
  assert.equal(watchRecords.length, 1);
  assert.equal((await json(await request(invitations, reader.credential))).events.length, 1);
  assert.deepEqual(await poll(), []);
  await service.tick();
  const stream = await openStream();
  assert.equal((await stream.next()).event, "ready");
  assert.equal((await json(await request(streamPath + "/notifications", streamReader.credential), 409)).error.code, "READER_BUSY");
  // Idle streams hold leases, not database connections: open more readers than the pool has connections.
  const extraReaders = await Promise.all(Array.from({ length: (pool.options.max ?? 10) * 2 }, async () => {
    const credential = nonce();
    const consumer = randomUUID();
    await pool.query(
      `INSERT INTO consumers (id,connection_id,grant_digest,checkpoint)
       SELECT $1,id,$2,(SELECT coalesce(max(seq),0) FROM notifications WHERE connection_id=$3) FROM connections WHERE id=$3`,
      [consumer, digest(credential), streamReader.connectionId]);
    return openStream(path + "/consumers/" + consumer, credential);
  }));
  for (const extra of extraReaders) assert.equal((await extra.next()).event, "ready");
  assert.equal((await request(path, streamReader.credential)).status, 200, "the pool still serves other requests");
  for (const extra of extraReaders) extra.stop();
  for (let attempt = 0; attempt < 50; attempt++) {
    const { rows: [held] } = await pool.query<{ count: string }>(
      "SELECT count(*) FROM consumers WHERE connection_id=$1 AND reader_lease IS NOT NULL", [streamReader.connectionId]);
    if (held!.count === "1") break;
    await delay(20);
  }
  assert.equal((await pool.query("SELECT 1 FROM consumers WHERE connection_id=$1 AND reader_lease IS NOT NULL",
    [streamReader.connectionId])).rowCount, 1, "closed streams release their leases");
  const watch = watchRecords[0]!;
  const newInvite = invited("newinvite");
  live.set(newInvite.id, newInvite);
  changes.push(newInvite);
  await push({ ...watch, resource: "invalid-resource" }, 2);
  await push({ ...watch, token: nonce() }, 2);
  await service.tick();
  assert.deepEqual(await poll(), []);
  await push(watch, 3);
  await push(watch, 3);
  await push(watch, 2);
  await service.tick();
  const [notice] = await poll();
  assert.equal(notice.type, "invitation.received");
  assert.equal(notice.origin, "other");
  assert.deepEqual(notice.event.organizer, { email: "organizer@example.invalid" });
  assert.equal(notice.event.attendeeCount, 3);
  const firstFrame = await stream.next();
  assert.equal(firstFrame.event, "notification");
  assert.equal(firstFrame.data.notificationId, notice.notificationId);
  const inviteTiming = await timing(notice);
  assert.equal(inviteTiming.webhooks_before_sync, "1");
  assert.equal(inviteTiming.webhooks_during_sync, "0");
  assert.equal(inviteTiming.sync_notice_count, 1);
  assert(inviteTiming.source_webhook_at instanceof Date && inviteTiming.observed_at >= inviteTiming.source_webhook_at);
  const firstCursor = firstFrame.data.cursor;
  assert(validate(firstFrame.data), JSON.stringify(validate.errors));
  stream.stop();
  const resumed = await openStream();
  assert.equal((await resumed.next()).event, "ready");
  assert.deepEqual((await resumed.next()).data, firstFrame.data);
  assert.equal((await request(streamPath + "/ack", streamReader.credential, "POST", { cursor: firstCursor })).status, 204);
  assert.equal((await poll())[0].notificationId, notice.notificationId);
  const page = await json(await request(invitations + "&limit=1", reader.credential));
  assert.equal(page.events[0].ref.eventId, "baseline");
  assert.equal((await json(await request(invitations + "&pageCursor=" + page.nextPageCursor, reader.credential)))
    .events[0].ref.eventId, "newinvite");

  const range = path + "/calendars/primary/events?timeMin=2029-12-31T00:00:00Z&timeMax=" +
    encodeURIComponent("2030-01-02T00:00:00+08:00");
  const firstRange = await json(await request(range + "&limit=1", reader.credential));
  assert.deepEqual(rangeQueries.at(-1), { singleEvents: "true", orderBy: "startTime", timeMin: "2029-12-31T00:00:00.000Z",
    timeMax: "2030-01-01T16:00:00.000Z", maxResults: "1", fields: rangeQueries.at(-1)!.fields });
  assert.deepEqual(firstRange.events.map((item: { ref: { eventId: string } }) => item.ref.eventId), ["baseline"]);
  const [listed] = firstRange.events;
  assert.equal(listed.myResponse, "needsAction");
  assert.equal(listed.attendeeCount, 3);
  assert.deepEqual(listed.attendees[1], { email: calendar, self: true, responseStatus: "needsAction" });
  assert.deepEqual([listed.eventType, listed.transparency, listed.attachments], ["default", "opaque", []]);
  const secondRange = await json(await request(range + "&limit=1&pageCursor=" + encodeURIComponent(firstRange.nextPageCursor),
    reader.credential));
  assert.deepEqual(secondRange.events.map((item: { ref: { eventId: string } }) => item.ref.eventId), ["newinvite"]);
  assert.equal(secondRange.nextPageCursor, undefined);
  assert.equal((await json(await request(range + "&q=" + encodeURIComponent("No match"), reader.credential))).events.length, 0);
  assert.equal(rangeQueries.at(-1)!.q, "No match");
  for (const invalid of ["&timeMax=2030-01-03T00:00:00Z", "&rsvp=needsAction", "&limit=0", "&q=%20", "&pageCursor=a%20b"]) {
    assert.equal((await request(range + invalid, reader.credential)).status, 400, invalid);
  }
  assert.equal((await request(path + "/calendars/primary/events?timeMin=2029-12-31T00:00:00Z", reader.credential)).status, 400);
  assert.equal((await json(await request(range + "&pageCursor=foreign", reader.credential), 400)).error.code,
    "INVALID_ARGUMENT");
  assert.equal((await request(range.replace("/primary/", "/other/"), reader.credential)).status, 404);

  const detailed = { ...invited("detailed"), description: "Agenda\nhttps://docs.example.invalid/prd",
    htmlLink: "https://calendar.example.invalid/event?eid=detailed", hangoutLink: "https://meet.example.invalid/abc",
    creator: { email: "creator@example.invalid", displayName: "Synthetic Creator" },
    conferenceData: { conferenceSolution: { name: "Synthetic Meet" }, entryPoints: [
      { entryPointType: "video", uri: "https://meet.example.invalid/abc", label: "meet.example.invalid/abc" },
      { entryPointType: "phone", uri: "tel:+1-555-0100" }, { entryPointType: "more", uri: "not a uri" }] },
    attachments: [{ fileUrl: "https://drive.example.invalid/file", title: "Synthetic PRD", mimeType: "application/pdf" },
      { fileUrl: "http://insecure.example.invalid/file" }],
    eventType: "focusTime", transparency: "transparent",
    attendees: [...invited("detailed").attendees,
      { email: room, displayName: "Synthetic Room", resource: true, responseStatus: "accepted" },
      { email: "optional@example.invalid", optional: true, responseStatus: "tentative" }] };
  live.set(detailed.id, detailed);
  const read = await json(await request(path + "/calendars/primary/events/detailed", reader.credential));
  live.delete(detailed.id);
  assert.deepEqual(read, {
    ref: { calendarId: calendar, eventId: "detailed" }, status: "confirmed", version: '"v1"', title: "Synthetic meeting",
    start: { date: "2030-01-01" }, end: { date: "2030-01-02" }, myResponse: "needsAction",
    organizer: { email: "organizer@example.invalid" }, attendeeCount: 4,
    creator: { email: "creator@example.invalid", displayName: "Synthetic Creator" },
    attendees: [
      { email: "organizer@example.invalid", responseStatus: "accepted", organizer: true },
      { email: calendar, responseStatus: "needsAction", self: true },
      { email: "other@example.invalid", responseStatus: "accepted" },
      { email: room, displayName: "Synthetic Room", responseStatus: "accepted", resource: true },
      { email: "optional@example.invalid", responseStatus: "tentative", optional: true },
    ],
    description: "Agenda\nhttps://docs.example.invalid/prd", htmlLink: "https://calendar.example.invalid/event?eid=detailed",
    hangoutLink: "https://meet.example.invalid/abc",
    conference: { name: "Synthetic Meet", entryPoints: [
      { type: "video", uri: "https://meet.example.invalid/abc", label: "meet.example.invalid/abc" },
      { type: "phone", uri: "tel:+1-555-0100" }] },
    attachments: [{ fileUrl: "https://drive.example.invalid/file", title: "Synthetic PRD", mimeType: "application/pdf" }],
    eventType: "focusTime", transparency: "transparent",
  });
  assert.equal((await request(secondReaderPath + "/ack", secondReader.credential, "POST", { cursor: notice.cursor })).status, 400);
  assert.equal((await ack(notice.cursor)).status, 204);
  assert.equal((await ack(notice.cursor)).status, 204);
  assert.deepEqual(await poll(), []);
  assert.equal((await request(rsvp, teamToken, "PUT", { status: "tentative" })).status, 401);
  assert.equal((await request(rsvp, reader.credential, "PUT", { status: "tentative", attendee: "other@example.invalid" })).status, 400);
  for (const comment of ["\u0000", "x".repeat(1025), 7]) {
    assert.equal((await request(rsvp, reader.credential, "PUT", { status: "tentative", comment })).status, 400);
  }
  assert.equal((await request(rsvp, reader.credential, "PUT", { status: "tentative" }, { "If-Match": '"stale"' })).status, 409);
  patchStatus = 503;
  assert.equal((await json(await request(rsvp, reader.credential, "PUT", { status: "tentative" }), 502)).error.code,
    "OUTCOME_UNKNOWN");
  patchStatus = 200;
  const confirmed = await json(await request(rsvp, reader.credential, "PUT",
    { status: "tentative", comment: "Joining late\nafter standup" }));
  assert.equal(confirmed.myResponse, "tentative");
  assert.equal((live.get(newInvite.id)?.attendees.find(attendee => attendee.self) as { comment?: string } | undefined)?.comment, "Joining late\nafter standup");
  assert.equal(live.get(newInvite.id)?.attendees.find(attendee => attendee.email === "other@example.invalid")?.responseStatus, "accepted");
  await service.tick();
  const [reply] = await poll();
  assert.equal(reply.type, "event.rsvp_changed");
  assert.equal(reply.origin, "this_consumer", "the reader's own RSVP");
  const noWebhook = await timing(reply);
  assert.equal(noWebhook.webhooks_before_sync, "0");
  assert.equal(noWebhook.webhooks_during_sync, "0");
  assert.equal(noWebhook.source_webhook_at, null);
  const nextFrame = await resumed.next();
  assert.equal(nextFrame.event, "notification");
  assert.equal(nextFrame.data.notificationId, reply.notificationId);
  assert.equal(nextFrame.data.origin, "other", "another consumer's RSVP");
  assert.equal((await request(streamPath + "/ack", streamReader.credential, "POST", { cursor: nextFrame.data.cursor })).status, 204);
  resumed.stop();
  assert.equal((await ack(reply.cursor)).status, 204);

  // Recreate the worker to prove the next request starts from the durable Google cursor.
  service = new CalendarService(pool, config, google);
  const moved = { ...live.get(newInvite.id)!, etag: '"v3"', start: { date: "2030-01-03" }, end: { date: "2030-01-04" } };
  live.set(moved.id, moved);
  changes.push(moved, invited("anotherinvite"));
  live.set("anotherinvite", invited("anotherinvite"));
  duringPage = async () => { await push(watch, 5); };
  await push(watch, 4);
  pageFailure = true;
  await service.tick();
  assert.deepEqual(await poll(), []);
  const { rows: [partial] } = await pool.query("SELECT sync_token FROM connections WHERE id=$1", [connectionId]);
  assert.equal(partial?.sync_token, "2");
  pageFailure = false;
  duringPage = async () => { await push(watch, 6); };
  await pool.query("UPDATE connections SET sync_retry_at=now(),sync_due_at=now() WHERE id=$1", [connectionId]);
  await service.tick();
  const movedBatch = await poll();
  assert.deepEqual(movedBatch.map((item: { type: string }) => item.type), ["event.updated", "invitation.received"]);
  const ambiguous = await timing(movedBatch[0]);
  assert.equal(ambiguous.webhooks_before_sync, "2");
  assert.equal(ambiguous.webhooks_during_sync, "1");
  assert.equal(ambiguous.sync_notice_count, 2);
  assert.equal(ambiguous.source_webhook_at, null);
  assert.equal((await ack(movedBatch.at(-1).cursor)).status, 204);

  // Force renewal while the old channel is valid, then catch up without a push.
  await pool.query("UPDATE channels SET expires_at=now()+interval '30 seconds' WHERE id=$1", [watch.id]);
  await pool.query("UPDATE connections SET watch_retry_at=now(),sync_due_at=now() WHERE id=$1", [connectionId]);
  changes.push({ id: moved.id, status: "cancelled" });
  live.delete(moved.id);
  await service.tick();
  assert.equal(watchRecords.length, 2);
  await push(watch, 7);
  await push(watchRecords[1]!, 2);
  await service.tick();
  assert.deepEqual(await setupState(), initialTiming);
  const cancelled = await poll();
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].type, "event.cancelled");
  assert.equal((await ack(cancelled[0].cursor)).status, 204);

  invalidateCursor = true;
  live.delete("baseline");
  await push(watchRecords[1]!, 3);
  await service.tick();
  const gap = await poll();
  assert.equal(gap.length, 1);
  assert.equal(gap[0].type, "connection.gap");
  assert.equal((await ack(gap[0].cursor)).status, 204);
  assert.deepEqual((await json(await request(invitations, reader.credential))).events.map(
    (item: { ref: { eventId: string } }) => item.ref.eventId), ["anotherinvite"]);

  const createPath = path + "/calendars/primary/events";
  const canonicalPath = path + "/calendars/" + encodeURIComponent(calendar) + "/events";
  const input = { title: "Synthetic SDK creation", start: "2030-01-03T12:00:00+08:00",
    end: "2030-01-03T12:15:00+08:00", showAs: "free" };
  const createHeaders = { "Idempotency-Key": "synthetic-key" };
  assert.equal((await request(createPath, teamToken, "POST", input, createHeaders)).status, 401);
  assert.equal((await request(createPath.replace("/primary/", "/other/"), reader.credential, "POST", input, createHeaders)).status, 404);
  assert.equal((await request(createPath, reader.credential, "POST", input)).status, 400);
  for (const invalid of [{ attendees: [] }, { recurrence: [] }, { start: "2030-02-30T12:00:00Z" },
    { end: input.start }, { start: "2030-01-03T24:00:00Z" }]) {
    assert.equal((await request(createPath, reader.credential, "POST", { ...input, ...invalid }, createHeaders)).status, 400);
  }
  assert.equal(createCalls, 0);
  const createStream = await openStream(readerPath, reader.credential);
  assert.equal((await createStream.next()).event, "ready");
  const [created, retried] = await Promise.all([createPath, canonicalPath].map(async endpoint =>
    json(await request(endpoint, reader.credential, "POST", input, createHeaders), 201)));
  assert.deepEqual(created, retried);
  assert.equal(created.title, input.title);
  assert.equal(created.start.dateTime, "2030-01-03T04:00:00.000Z");
  assert.equal(createCalls, 1);
  assert.equal((await json(await request(createPath, reader.credential, "POST",
    { ...input, title: "Other request" }, createHeaders), 409)).error.code, "IDEMPOTENCY_CONFLICT");
  failAfterCreate = failCreatedLookup = true;
  const uncertainHeaders = { "Idempotency-Key": "synthetic-uncertain" };
  assert.equal((await json(await request(createPath, reader.credential, "POST", input, uncertainHeaders), 502)).error.code,
    "OUTCOME_UNKNOWN");
  failAfterCreate = failCreatedLookup = false;
  const recoveredResponse = await request(createPath, reader.credential, "POST", input, uncertainHeaders);
  assert.equal(recoveredResponse.headers.get("x-gabriel-google-confirmed-at"), null);
  const recovered = await json(recoveredResponse, 201);
  assert.notEqual(recovered.ref.eventId, created.ref.eventId);
  assert.equal(createCalls, 2);
  await push(watchRecords[1]!, 4);
  await service.tick();
  const createNotice = await createStream.next();
  const recoveredNotice = await createStream.next();
  assert.equal(createNotice.data.type, "event.created");
  assert.deepEqual([createNotice.data.origin, recoveredNotice.data.origin], ["this_consumer", "this_consumer"]);
  assert.deepEqual(createNotice.data.ref, created.ref);
  assert.deepEqual(recoveredNotice.data.ref, recovered.ref);
  const recoveredCursor = recoveredNotice.data.cursor;
  assert(validate(recoveredNotice.data), JSON.stringify(validate.errors));
  assert.equal((await ack(recoveredCursor)).status, 204);

  const managed = canonicalPath + "/" + created.ref.eventId;
  const update = { start: "2030-01-03T12:15:00+08:00", end: "2030-01-03T12:30:00+08:00" };
  const previous = { "If-Match": created.version };
  assert.equal((await request(managed.replace(encodeURIComponent(calendar), "primary"), reader.credential,
    "PATCH", update, previous)).status, 404);
  assert.equal((await request(managed, reader.credential, "PATCH", update)).status, 400);
  for (const invalid of [{}, { start: update.start }, { ...update, attendees: [] }, { title: "" }]) {
    assert.equal((await request(managed, reader.credential, "PATCH", invalid, previous)).status, 400);
  }
  assert.equal((await request(canonicalPath + "/anotherinvite/cancel", reader.credential, "POST", {}, previous)).status, 403);
  const original = live.get(created.ref.eventId)!;
  for (const blocked of [{ recurringEventId: "series" }, { eventType: "focusTime" }, { attendeesOmitted: true }]) {
    live.set(original.id, { ...original, ...blocked });
    assert.equal((await request(managed, reader.credential, "PATCH", update, previous)).status, 403);
    assert.equal((await request(managed + "/cancel", reader.credential, "POST", {}, previous)).status, 403);
  }
  live.set(original.id, original);
  assert.equal((await json(await request(managed, reader.credential, "PATCH", update,
    { "If-Match": '"stale"' }), 409)).error.code, "VERSION_CONFLICT");
  assert.equal(manageCalls, 0);
  manageStatus = 412;
  assert.equal((await json(await request(managed, reader.credential, "PATCH", update, previous), 409)).error.code,
    "VERSION_CONFLICT");
  manageStatus = 503;
  assert.equal((await json(await request(managed + "/cancel", reader.credential, "POST", {}, previous), 502)).error.code,
    "OUTCOME_UNKNOWN");
  manageStatus = 200;
  const rescheduled = await json(await request(managed, reader.credential, "PATCH", update, previous));
  assert.equal(rescheduled.start.dateTime, "2030-01-03T04:15:00.000Z");
  assert.equal(rescheduled.end.dateTime, "2030-01-03T04:30:00.000Z");
  assert.notEqual(rescheduled.version, created.version);
  await push(watchRecords[1]!, 5);
  await service.tick();
  const movedNotice = (await createStream.next()).data;
  assert.equal(movedNotice.type, "event.updated");
  assert.deepEqual(movedNotice.ref, created.ref);
  assert.deepEqual(movedNotice.changedFields, ["start", "end"]);
  assert.equal(movedNotice.origin, "this_consumer");
  assert.equal((await ack(movedNotice.cursor)).status, 204);
  assert.equal((await request(managed + "/cancel", reader.credential, "POST", {}, previous)).status, 409);
  const currentVersion = { "If-Match": rescheduled.version };
  assert.deepEqual(await json(await request(managed + "/cancel", reader.credential, "POST", {}, currentVersion)),
    { ref: created.ref, status: "cancelled" });
  assert.equal((await request(managed + "/cancel", reader.credential, "POST", {}, currentVersion)).status, 404);
  await push(watchRecords[1]!, 6);
  await service.tick();
  const removedNotice = (await createStream.next()).data;
  assert.equal(removedNotice.type, "event.cancelled");
  assert.equal(removedNotice.origin, "this_consumer");
  assert.deepEqual(removedNotice.ref, created.ref);
  assert.equal((await ack(removedNotice.cursor)).status, 204);
  assert(validate(removedNotice), JSON.stringify(validate.errors));
  createStream.stop();

  authorizedCalendar = visitorCalendar;
  authorizedSubject = "synthetic-visitor";
  const visitorReader = await enroll();
  authorizedCalendar = calendar;
  authorizedSubject = organizerSubject;
  assert.notEqual(visitorReader.connectionId, connectionId);
  const visitorConnection = "/v1/connections/" + visitorReader.connectionId;
  const visitorReaderPath = visitorConnection + "/consumers/" + visitorReader.consumerId;
  skipVisitorSyncPush = true;
  await service.tick();
  const visitorWatch = watchRecords.at(-1)!;
  assert.equal(watchRecords.length, 3);
  const waiting = (await json(await request(visitorConnection, visitorReader.credential))).onboarding;
  assert.equal(waiting.stage, "waiting_for_webhook");
  assert.equal(waiting.firstWebhookMs, null);
  assert(waiting.watchRegistrationMs >= 0);
  assert.equal((await push(visitorWatch, 1, "sync")).status, 204);
  const visitorTiming = (await json(await request(visitorConnection, visitorReader.credential))).onboarding;
  assert.equal(visitorTiming.stage, "ready");
  assert(visitorTiming.firstWebhookMs >= visitorTiming.watchRegistrationMs);
  await service.tick();
  const visitorStream = await openStream(visitorReaderPath, visitorReader.credential);
  assert.equal((await visitorStream.next()).event, "ready");
  const guests = [visitorCalendar];
  const invite = { ...input, guests, notifyGuests: true };
  const inviteKey = { "Idempotency-Key": "synthetic-guest-invite" };
  assert.equal((await request(createPath, visitorReader.credential, "POST", invite, inviteKey)).status, 401);
  for (const invalid of [{ guests }, { ...invite, guests: ["invalid@example.invalid\n"] },
    { ...invite, guests: [visitorCalendar, visitorCalendar.toUpperCase()] }, { ...invite, guests: [calendar] },
    { ...invite, notifyGuests: "yes" }]) {
    assert.equal((await request(createPath, reader.credential, "POST", { ...input, ...invalid }, inviteKey)).status, 400);
  }
  const readsBeforeInvite = visitorListCalls;
  const guestEvent = await directWrite(request(createPath, reader.credential, "POST", invite, inviteKey), 201);
  const organizerCopy = await google.readCopy(access, calendar, guestEvent.ref.eventId, AbortSignal.timeout(1000));
  assert(organizerCopy?.iCalUid);
  hideVisitorLookup = true;
  const visibility = await observeVisibility(async signal => {
    const copy = await google.findCopy(access, visitorCalendar, organizerCopy.iCalUid!, signal);
    hideVisitorLookup = false;
    return copy;
  }, value => value?.event.title === guestEvent.title, { timeoutMs: 1000, intervalMs: 5 });
  assert.equal(visibility.samples, 2);
  assert(visibility.lastAbsentAtMs !== null && visibility.firstVisibleAtMs !== null &&
    visibility.firstVisibleAtMs >= visibility.lastAbsentAtMs);
  const guestCopyId = visibility.value?.event.ref.eventId;
  assert.equal(guestCopyId, "copy" + guestEvent.ref.eventId);
  const repeated = await request(createPath, reader.credential, "POST", invite, inviteKey);
  assert.equal(repeated.headers.get("x-gabriel-google-confirmed-at"), null);
  assert.deepEqual(await json(repeated, 201), guestEvent);
  assert.equal((await json(await request(createPath, reader.credential, "POST", { ...invite, notifyGuests: false },
    inviteKey), 409)).error.code, "IDEMPOTENCY_CONFLICT");
  const guestPath = canonicalPath + "/" + guestEvent.ref.eventId;
  const guestVersion = { "If-Match": guestEvent.version };
  assert.equal((await request(guestPath, visitorReader.credential, "PATCH", { ...update, notifyGuests: true }, guestVersion)).status, 401);
  assert.equal((await request(guestPath, reader.credential, "PATCH", update, guestVersion)).status, 400);
  assert.equal((await request(guestPath + "/cancel", reader.credential, "POST", {}, guestVersion)).status, 400);
  const guestNotice = async (message: number, type: string) => {
    await push(visitorWatch, message);
    await service.tick();
    const frame = await visitorStream.next();
    assert.equal(frame.event, "notification");
    assert.equal(frame.data.type, type);
    assert.equal(frame.data.ref.eventId, "copy" + guestEvent.ref.eventId);
    const record = await timing(frame.data);
    assert.equal(record.webhooks_before_sync, "1");
    assert.equal(record.webhooks_during_sync, "0");
    assert.equal(record.sync_notice_count, 1);
    assert(record.source_webhook_at instanceof Date);
    const cursor = frame.data.cursor;
    assert(validate(frame.data), JSON.stringify(validate.errors));
    assert.equal((await request(visitorReaderPath + "/ack", visitorReader.credential, "POST", { cursor })).status, 204);
  };
  await service.tick();
  assert.equal(visitorListCalls, readsBeforeInvite);
  await guestNotice(2, "invitation.received");
  const quietMove = await json(await request(guestPath, reader.credential, "PATCH",
    { ...update, notifyGuests: false }, guestVersion));
  const guestMove = await directWrite(request(guestPath, reader.credential, "PATCH", {
    start: "2030-01-03T12:30:00+08:00", end: "2030-01-03T12:45:00+08:00", notifyGuests: true,
  }, { "If-Match": quietMove.version }));
  assert.deepEqual((await google.readCopy(access, visitorCalendar, guestCopyId!, AbortSignal.timeout(1000)))?.event.start,
    guestMove.start);
  await guestNotice(3, "event.updated");
  // A guest reply changes the organizer's version without a notification.
  const answered = live.get(guestEvent.ref.eventId)!;
  live.set(answered.id, { ...answered, etag: '"replied"',
    attendees: answered.attendees.map(attendee => ({ ...attendee, responseStatus: "tentative" })) });
  assert.equal((await json(await request(guestPath + "/cancel", reader.credential, "POST",
    { notifyGuests: true }, { "If-Match": guestMove.version }), 409)).error.code, "VERSION_CONFLICT");
  assert.equal((await request(guestPath, visitorReader.credential)).status, 401);
  assert.equal((await request(canonicalPath + "/absent", reader.credential)).status, 404);
  assert.equal((await request(guestPath + "?fields=etag", reader.credential)).status, 400);
  const latest = await json(await request(guestPath, reader.credential));
  assert.deepEqual(await json(await request(createPath + "/" + guestEvent.ref.eventId, reader.credential)), latest);
  const { attendees: replies, attachments, eventType, transparency, ...snapshot } = latest;
  assert.deepEqual(snapshot, { ...guestMove, version: '"replied"' });
  assert.deepEqual(replies, [{ email: visitorCalendar, responseStatus: "tentative" }]);
  assert.deepEqual([attachments, eventType, transparency], [[], "default", "opaque"]);
  assert.equal((await directWrite(request(guestPath + "/cancel", reader.credential, "POST",
    { notifyGuests: true }, { "If-Match": latest.version }))).status, "cancelled");
  assert.equal((await google.readCopy(access, visitorCalendar, guestCopyId!, AbortSignal.timeout(1000)))?.event.status,
    "cancelled");
  assert.equal(await google.readCopy(access, visitorCalendar, "absent", AbortSignal.timeout(1000)), undefined);
  await guestNotice(4, "event.cancelled");
  visitorStream.stop();
  const quietEvent = await json(await request(createPath, reader.credential, "POST", { ...invite, notifyGuests: false },
    { "Idempotency-Key": "synthetic-quiet-invite" }), 201);
  assert.equal((await json(await request(canonicalPath + "/" + quietEvent.ref.eventId + "/cancel", reader.credential,
    "POST", { notifyGuests: false }, { "If-Match": quietEvent.version }))).status, "cancelled");
  assert.deepEqual(guestWrites, ["create:all", "PATCH:none", "PATCH:all", "DELETE:all", "create:none", "DELETE:none"]);
  const booking = { ...input, title: "Synthetic room booking", rooms: [room] };
  const bookingKey = { "Idempotency-Key": "synthetic-room-booking" };
  for (const invalid of [{ rooms: ["person@example.invalid"] }, { rooms: [room, room.toUpperCase()] },
    { rooms: Array.from({ length: 5 }, (_, i) => `c_synthetic1${i}@resource.calendar.google.com`) }, { rooms: room }]) {
    assert.equal((await request(createPath, reader.credential, "POST", { ...booking, ...invalid }, bookingKey)).status, 400);
  }
  const booked = await json(await request(createPath, reader.credential, "POST", booking, bookingKey), 201);
  assert.equal(roomCreates, 1);
  assert.equal(booked.title, booking.title);
  assert.equal((await json(await request(canonicalPath + "/" + booked.ref.eventId + "/cancel", reader.credential,
    "POST", {}, { "If-Match": booked.version }))).status, "cancelled");
  assert.equal(guestWrites.length, 6);

  const meeting = { ...input, title: "Synthetic Meet", rooms: [room], description: "Agenda\n- one\n- two",
    location: "Floor 7", conference: "meet" };
  for (const invalid of [{ conference: "zoom" }, { description: "\u0000" }, { location: "two\nlines" },
    { description: "x".repeat(8193) }, { guests: [room], notifyGuests: false }]) {
    assert.equal((await request(createPath, reader.credential, "POST", { ...meeting, ...invalid },
      { "Idempotency-Key": "synthetic-invalid-meet" })).status, 400);
  }
  meetUnavailable = true;
  assert.equal((await json(await request(createPath, reader.credential, "POST", meeting,
    { "Idempotency-Key": "synthetic-meet-unavailable" }), 400)).error.code, "INVALID_ARGUMENT");
  meetUnavailable = false;
  const meetEvent = await json(await request(createPath, reader.credential, "POST", meeting,
    { "Idempotency-Key": "synthetic-meet" }), 201);
  assert.equal(meetEvent.location, "Floor 7");
  assert.equal(meetEvent.attendeeCount, 0);
  const meetPath = canonicalPath + "/" + meetEvent.ref.eventId;
  const meetDetails = await json(await request(meetPath, reader.credential));
  assert.equal(meetDetails.description, meeting.description);
  assert.equal(meetDetails.hangoutLink, "https://meet.example.invalid/syn-thet-ic");
  assert.deepEqual(meetDetails.conference.entryPoints, [{ type: "video", uri: "https://meet.example.invalid/syn-thet-ic" }]);
  const meetVersion = { "If-Match": meetEvent.version };
  for (const invalid of [{ addGuests: [visitorCalendar] }, { addGuests: [room], notifyGuests: false },
    { addGuests: [calendar], notifyGuests: false }, { addGuests: [visitorCalendar], removeGuests: [visitorCalendar],
      notifyGuests: false }, { location: "a\tb" }, { guests: [visitorCalendar], notifyGuests: false }]) {
    assert.equal((await request(meetPath, reader.credential, "PATCH", invalid, meetVersion)).status, 400);
  }
  const withGuest = await json(await request(meetPath, reader.credential, "PATCH",
    { description: "", location: "Floor 8", addGuests: [visitorCalendar], notifyGuests: false }, meetVersion));
  assert.equal(withGuest.location, "Floor 8");
  assert.equal(withGuest.attendeeCount, 1);
  assert.deepEqual(live.get(meetEvent.ref.eventId)!.attendees, [{ email: room, resource: true }, { email: visitorCalendar }]);
  assert.equal((live.get(meetEvent.ref.eventId) as { description?: string }).description, "");
  assert.equal((await request(meetPath, reader.credential, "PATCH", { removeGuests: [visitorCalendar] },
    { "If-Match": withGuest.version })).status, 400);
  const removed = await json(await request(meetPath, reader.credential, "PATCH",
    { removeGuests: [visitorCalendar.toUpperCase()], notifyGuests: false }, { "If-Match": withGuest.version }));
  assert.equal(removed.attendeeCount, 0);
  assert.deepEqual(live.get(meetEvent.ref.eventId)!.attendees, [{ email: room, resource: true }]);
  assert.equal((await json(await request(meetPath + "/cancel", reader.credential, "POST", {},
    { "If-Match": removed.version }))).status, "cancelled");
  assert.deepEqual(guestWrites.slice(6), ["PATCH:none"]);

  await pool.query("UPDATE notifications SET observed_at=now()-interval '2 minutes' WHERE connection_id=$1", [connectionId]);
  await service.tick();
  assert.equal((await json(await request(secondReaderPath + "/notifications", secondReader.credential), 410)).error.code, "CURSOR_EXPIRED");
  const checkpoint = async (consumer: string) =>
    (await pool.query("SELECT checkpoint FROM consumers WHERE id=$1", [consumer])).rows[0].checkpoint;
  const readerCheckpoint = await checkpoint(reader.consumerId);
  assert.equal((await request(secondReaderPath + "/reset", reader.credential, "POST")).status, 401);
  assert.equal((await request(secondReaderPath + "/reset", secondReader.credential, "POST", { cursor: "x" })).status, 400);
  assert.equal((await request(readerPath + "/reset", reader.credential, "POST")).status, 204);
  assert.equal(await checkpoint(reader.consumerId), readerCheckpoint, "a consumer inside the window keeps its place");
  assert.equal((await request(secondReaderPath + "/reset", secondReader.credential, "POST")).status, 204);
  const { rows: [newest] } = await pool.query(`SELECT greatest(pruned_through,
    coalesce((SELECT max(seq) FROM notifications WHERE connection_id=$1),0))::text AS seq FROM connections WHERE id=$1`,
  [connectionId]);
  assert.notEqual(newest.seq, "0");
  assert.equal(await checkpoint(secondReader.consumerId), newest.seq);
  assert.equal((await request(secondReaderPath + "/reset", secondReader.credential, "POST")).status, 204);
  assert.deepEqual((await json(await request(secondReaderPath + "/notifications", secondReader.credential))).notifications, []);
  assert.deepEqual(await poll(), []);
  assert(refreshes > 0);
  revoke = true;
  await push(watchRecords[1]!, 7);
  await service.tick();
  assert.equal((await request(readerPath + "/notifications", reader.credential)).status, 401);
  assert.equal((await request(createPath, reader.credential, "POST", input, createHeaders)).status, 401);
  assert.equal((await json(await request(path, reader.credential))).status, "auth_required");

  revoke = false;
  grantOptionalScopes = false;
  const reconnect = await begin();
  assert.equal((await fetch(reconnect.callback)).status, 200);
  assert.equal((await json(await request(reconnect.path, reconnect.credential))).connectionId, connectionId);
  assert.deepEqual((await json(await request(path, reader.credential))).capabilities, capabilities.slice(0, 5));
  const scopeError = async (response: Promise<Response>, scope: string) => assert.deepEqual(
    (await json(await response, 403)).error.missingScopes, [scope]);
  const calls = directoryCalls;
  await scopeError(request(path + "/rooms", reader.credential), roomsScope);
  await scopeError(request(path + "/buildings", reader.credential), roomsScope);
  await scopeError(request(path + "/freebusy", reader.credential, "POST", busyQuery), freeBusyScope);
  assert.equal(directoryCalls, calls);
  grantOptionalScopes = true;
  const upgradePath = path + "/authorize-features";
  assert.equal((await request(upgradePath, teamToken, "POST", { features: ["rooms"] })).status, 401);
  assert.equal((await request(upgradePath, reader.credential, "POST", { features: [] })).status, 400);
  assert.equal((await request("/v1/connect-sessions", teamToken, "POST", { features: [roomsScope] })).status, 400);
  const wrongAccount = await consentSession(
    await request(upgradePath, reader.credential, "POST", { features: ["rooms"] }), [roomsScope], true);
  authorizedCalendar = visitorCalendar;
  authorizedSubject = "synthetic-visitor";
  assert.equal((await fetch(wrongAccount.callback)).status, 403);
  authorizedCalendar = calendar;
  authorizedSubject = organizerSubject;
  const roomsUpgrade = await consentSession(
    await request(upgradePath, reader.credential, "POST", { features: ["rooms"] }), [roomsScope], true);
  assert.deepEqual(roomsUpgrade.requestedFeatures, ["rooms"]);
  assert.equal((await fetch(roomsUpgrade.callback)).status, 200);
  assert.equal((await json(await request(roomsUpgrade.path, roomsUpgrade.credential))).connectionId, connectionId);
  assert.equal((await request(roomsUpgrade.path + "/consumer", roomsUpgrade.credential, "POST")).status, 404);
  assert.deepEqual((await json(await request(path, reader.credential))).capabilities, [...capabilities.slice(0, 5), "rooms.read"]);
  const narrow = await consentSession(await request("/v1/connect-sessions", teamToken, "POST", { features: [] }), []);
  assert.deepEqual(narrow.requestedFeatures, []);
  assert.equal((await fetch(narrow.callback)).status, 200);
  assert.equal((await json(await request(narrow.path + "/consumer", narrow.credential, "POST"), 201)).connectionId, connectionId);
  assert.deepEqual((await json(await request(path, reader.credential))).capabilities, [...capabilities.slice(0, 5), "rooms.read"]);
  const declinedUpgrade = await consentSession(
    await request(upgradePath, reader.credential, "POST", { features: ["freebusy"] }), [freeBusyScope, roomsScope], true);
  grantOptionalScopes = false;
  assert.equal((await fetch(declinedUpgrade.callback)).status, 403);
  assert.deepEqual((await json(await request(path, reader.credential))).capabilities, [...capabilities.slice(0, 5), "rooms.read"]);
  grantOptionalScopes = true;
  const freeBusyUpgrade = await consentSession(
    await request(upgradePath, reader.credential, "POST", { features: ["freebusy"] }), [freeBusyScope, roomsScope], true);
  assert.equal((await fetch(freeBusyUpgrade.callback)).status, 200);
  assert.deepEqual((await json(await request(path, reader.credential))).capabilities, capabilities);
  assert.deepEqual(await setupState(), initialTiming);
  // A recurring series: its rule, its instances and one answer for the whole series.
  const eventIds = (page: { events: { ref: { eventId: string } }[] }) => page.events.map(item => item.ref.eventId);
  for (let batch = await poll(); batch.length; batch = await poll()) {
    assert.equal((await ack(batch.at(-1).cursor)).status, 204);
  }
  const seriesRule = ["RRULE:FREQ=MONTHLY;BYMONTHDAY=10;COUNT=4", "EXDATE;VALUE=DATE:20300410"];
  const series = { ...invited("monthlyseries", "Synthetic monthly"), start: { date: "2030-01-10" },
    end: { date: "2030-01-11" }, recurrence: seriesRule };
  const nextDay = (day: string) => new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
  const occurrence = (day: string, start = day) => ({ ...invited("monthlyseries_" + day.replaceAll("-", ""), "Synthetic monthly"),
    recurringEventId: "monthlyseries", originalStartTime: { date: day }, start: { date: start }, end: { date: nextDay(start) } });
  const january = occurrence("2030-01-10");
  // The organizer moved February's meeting before January's, so it is an exception.
  const february = occurrence("2030-02-10", "2030-01-09");
  const march = { id: "monthlyseries_20300310", status: "cancelled", recurringEventId: "monthlyseries",
    originalStartTime: { date: "2030-03-10" } };
  for (const item of [january, february, march]) seriesInstances.set(item.id, item);
  live.set(series.id, series);
  changes.push(january, february);
  await pool.query("UPDATE connections SET sync_retry_at=now(),sync_due_at=now() WHERE id=$1", [connectionId]);
  await service.tick();
  const seeded = await poll();
  assert.deepEqual(seeded.map((item: { type: string; ref: { eventId: string } }) => [item.type, item.ref.eventId]),
    [["invitation.received", january.id], ["invitation.received", february.id]]);
  assert.equal((await ack(seeded.at(-1).cursor)).status, 204);
  assert(seeded.every((item: { event: object }) => !("recurrence" in item.event)), "the rule is not part of the snapshot");

  const seriesPath = path + "/calendars/primary/events/monthlyseries";
  const seriesRead = await json(await request(seriesPath, reader.credential));
  assert.deepEqual(seriesRead.recurrence, seriesRule);
  assert.deepEqual([seriesRead.myResponse, seriesRead.recurringEventId], ["needsAction", undefined]);
  // An instance never carries the rule, even if a copy reported one.
  live.set(january.id, { ...january, recurrence: seriesRule } as typeof january);
  assert.equal((await json(await request(path + "/calendars/primary/events/" + january.id, reader.credential))).recurrence,
    undefined);
  live.delete(january.id);
  const withRule = (rule: unknown) => ({ ...series, recurrence: rule }) as unknown as typeof series;
  for (const rule of [["FREQ=DAILY"], ["RRULE:FREQ=DAILY\nRRULE:FREQ=WEEKLY"], "RRULE:FREQ=DAILY", [7],
    Array(1001).fill("RRULE:FREQ=DAILY"), ["RRULE:FREQ=DAILY;X-NOTE=" + "x".repeat(8192)]]) {
    live.set(series.id, withRule(rule));
    assert.equal((await json(await request(seriesPath, reader.credential), 503)).error.code, "PROVIDER_UNAVAILABLE",
      JSON.stringify(rule).slice(0, 40));
  }
  live.set(series.id, series);

  const instancesPath = seriesPath + "/instances";
  const allInstances = await json(await request(instancesPath, reader.credential));
  assert.deepEqual(instanceQueries.at(-1), { showDeleted: "true", maxResults: "50", fields: instanceQueries.at(-1)!.fields });
  assert.deepEqual(allInstances.events.map((item: { ref: { eventId: string }; status: string; myResponse?: string }) =>
    [item.ref.eventId, item.status, item.myResponse]),
  [[february.id, "confirmed", "needsAction"], [january.id, "confirmed", "needsAction"], [march.id, "cancelled", undefined]]);
  assert.deepEqual(allInstances.events[2], { ref: { calendarId: calendar, eventId: march.id }, status: "cancelled",
    recurringEventId: "monthlyseries", originalStartTime: { date: "2030-03-10" } });
  assert.deepEqual(allInstances.events[0].originalStartTime, { date: "2030-02-10" });
  assert.equal(allInstances.events[0].recurrence, undefined);
  assert.equal(allInstances.nextPageCursor, undefined);
  const firstInstances = await json(await request(instancesPath + "?limit=2", reader.credential));
  assert.deepEqual(eventIds(firstInstances), [february.id, january.id]);
  const lookups = instanceQueries.length;
  const restInstances = await json(await request(instancesPath + "?limit=2&pageCursor=" +
    encodeURIComponent(firstInstances.nextPageCursor), reader.credential));
  assert.deepEqual(eventIds(restInstances), [march.id]);
  assert.equal(restInstances.nextPageCursor, undefined);
  assert.equal(instanceQueries.at(-1)!.pageToken, firstInstances.nextPageCursor);
  assert.equal(instanceQueries.length, lookups + 1);
  const rangedInstances = await json(await request(instancesPath + "?timeMin=2030-01-10T00:00:00Z&timeMax=" +
    encodeURIComponent("2030-03-01T00:00:00+08:00"), reader.credential));
  assert.deepEqual([instanceQueries.at(-1)!.timeMin, instanceQueries.at(-1)!.timeMax],
    ["2030-01-10T00:00:00.000Z", "2030-02-28T16:00:00.000Z"]);
  assert.deepEqual(eventIds(rangedInstances), [january.id]);
  assert.equal((await json(await request(instancesPath + "?timeMax=2030-01-10T00:00:00Z", reader.credential))).events.length, 1);
  for (const invalid of ["?limit=0", "?limit=101", "?timeMin=2030-01-10", "?timeMax=2030-01-10T25:00:00Z",
    "?timeMin=2030-02-01T00:00:00Z&timeMax=2030-01-01T00:00:00Z", "?pageCursor=a%20b", "?q=monthly", "?rsvp=needsAction"]) {
    assert.equal((await json(await request(instancesPath + invalid, reader.credential), 400)).error.code, "INVALID_ARGUMENT",
      invalid);
  }
  assert.equal((await json(await request(instancesPath + "?pageCursor=foreign", reader.credential), 400)).error.code,
    "INVALID_ARGUMENT");
  assert.equal((await json(await request(path + "/calendars/primary/events/anotherinvite/instances", reader.credential), 400))
    .error.code, "INVALID_ARGUMENT", "a single event is not a series");
  live.set(january.id, january);
  assert.equal((await json(await request(path + "/calendars/primary/events/" + january.id + "/instances",
    reader.credential), 400)).error.code, "INVALID_ARGUMENT", "an instance is not a series");
  live.delete(january.id);
  assert.equal((await request(path + "/calendars/primary/events/absentseries/instances", reader.credential)).status, 404);
  assert.equal((await request(instancesPath.replace("/primary/", "/other/"), reader.credential)).status, 404);
  assert.equal((await request(instancesPath, teamToken)).status, 401);

  const seriesRsvp = path + "/calendars/" + encodeURIComponent(calendar) + "/events/monthlyseries/rsvp";
  live.set(series.id, { ...series, organizer: { email: calendar, self: true } } as typeof series);
  assert.equal((await json(await request(seriesRsvp, reader.credential, "PUT", { status: "accepted" }), 403)).error.code,
    "FORBIDDEN", "the linked user's own series");
  live.set(series.id, { ...series, status: "cancelled" });
  assert.equal((await request(seriesRsvp, reader.credential, "PUT", { status: "accepted" })).status, 404);
  assert.equal((await request(instancesPath, reader.credential)).status, 404);
  live.set(series.id, series);
  assert.equal((await json(await request(seriesRsvp, reader.credential, "PUT", { status: "accepted" },
    { "If-Match": '"stale"' }), 409)).error.code, "VERSION_CONFLICT");
  patchStatus = 503;
  assert.equal((await json(await request(seriesRsvp, reader.credential, "PUT", { status: "accepted" }), 502)).error.code,
    "OUTCOME_UNKNOWN");
  patchStatus = 200;
  const seriesAnswer = await json(await request(seriesRsvp, reader.credential, "PUT", { status: "accepted" },
    { "If-Match": series.etag }));
  assert.deepEqual([seriesAnswer.ref.eventId, seriesAnswer.myResponse, seriesAnswer.recurrence],
    ["monthlyseries", "accepted", undefined]);
  await service.tick();
  const answeredNotices = await poll();
  assert.deepEqual(answeredNotices.map((item: { type: string; ref: { eventId: string }; origin: string; changedFields: string[] }) =>
    [item.type, item.ref.eventId, item.origin, item.changedFields]),
  [["event.rsvp_changed", january.id, "other", ["myResponse"]], ["event.rsvp_changed", february.id, "other", ["myResponse"]]]);
  assert.equal((await ack(answeredNotices.at(-1).cursor)).status, 204);
  assert.deepEqual((await json(await request(instancesPath, reader.credential))).events.map(
    (item: { myResponse?: string }) => item.myResponse), ["accepted", "accepted", undefined]);
  live.delete(series.id);
  const remainingRsvp = path + "/calendars/" + encodeURIComponent(calendar) + "/events/anotherinvite/rsvp";
  for (const status of ["accepted", "declined"]) {
    assert.equal((await json(await request(remainingRsvp, reader.credential, "PUT", { status }))).myResponse, status);
  }
  const rotating = await begin();
  const previousToken = teamToken;
  duringExchange = async () => { teamToken = await rotate(); };
  assert.equal((await fetch(rotating.callback)).status, 401);
  duringExchange = undefined;
  assert(previousToken !== teamToken);
  assert.equal((await request(reconnect.path + "/consumer", reconnect.credential, "POST")).status, 404);
  assert.equal((await json(await request(path, reader.credential))).status, "active");
  const unredeemed = await begin();
  assert.equal((await fetch(unredeemed.callback)).status, 200);
  const dashboard = await admin("/admin");
  assert.equal(dashboard.status, 200);
  const dashboardHtml = await dashboard.text();
  assert(dashboardHtml.includes(connectionId) && dashboardHtml.includes(visitorReader.connectionId));
  assert(!dashboardHtml.includes(calendar) && !dashboardHtml.includes(visitorCalendar));
  assert(dashboardHtml.includes(`id="access-code" value="${teamToken}"`));
  const disconnect = `/admin/connections/${connectionId}/disconnect`;
  assert.equal((await request(disconnect, reader.credential, "POST")).status, 403);
  assert.equal((await request(disconnect, reader.credential, "POST", undefined, { Origin: config.baseUrl })).status, 401);
  assert.equal((await admin(disconnect, "POST", "https://untrusted.example.invalid")).status, 403);
  assert.equal((await admin(disconnect, "POST")).status, 303);
  assert.equal((await request(unredeemed.path + "/consumer", unredeemed.credential, "POST")).status, 404);
  assert(stopped > 0);
  assert.equal((await request(readerPath + "/notifications", reader.credential)).status, 401);
  assert.equal((await request(path, reader.credential)).status, 401);
  assert.equal((await request(path, sibling.credential)).status, 401, "disconnecting revokes added consumers too");
  assert.equal((await request(path + "/consumers", reader.credential, "POST")).status, 401);
  assert.equal((await json(await request(visitorConnection, visitorReader.credential))).status, "active");
  assert.match(await (await admin("/admin")).text(), /Disconnected/);

  // The trace page follows each notice from Google's change to the client's ACK.
  const { rows: [traced] } = await pool.query(
    `SELECT count(*) FILTER (WHERE d.acked_at IS NOT NULL) AS acked, count(*) FILTER (WHERE n.google_updated_at IS NOT NULL) AS stamped
     FROM notifications n LEFT JOIN notification_deliveries d ON d.seq=n.seq WHERE n.connection_id=$1`, [visitorReader.connectionId]);
  assert(Number(traced.acked) > 0, "acknowledged deliveries are recorded");
  assert(Number(traced.stamped) > 0, "Google's modified time is recorded");
  const trace = await admin("/admin/events?connection=" + visitorReader.connectionId);
  assert.equal(trace.status, 200);
  const traceHtml = await trace.text();
  assert.match(traceHtml, /Event delivery trace/);
  assert.match(traceHtml, /<time datetime="2029-12-31T23:59:59\.500Z">/);
  assert(!traceHtml.includes(visitorCalendar) && !traceHtml.includes("Synthetic meeting"), "calendars and titles stay masked");
  assert.equal((await admin("/admin/events?connection=not-a-uuid")).status, 400);
  assert.equal((await fetch(base + "/admin/events", { redirect: "manual" })).status, 303);

  const newPassword = nonce().slice(0, 20) + " : 新密码";
  const change = (current: string, next: string, confirm = next, origin = config.baseUrl, credential = adminToken) =>
    admin("/admin/password", "POST", origin, credential, new URLSearchParams({ current, next, confirm }));
  assert.equal((await change(adminToken, newPassword, newPassword, "https://untrusted.example.invalid")).status, 403);
  assert.equal((await change(nonce(), newPassword)).status, 400);
  assert.equal((await change(adminToken, newPassword, nonce())).status, 400);
  const changed = await change(adminToken, newPassword);
  assert.equal(changed.status, 200);
  assert(!(await changed.text()).includes(newPassword));
  assert.match(changed.headers.get("set-cookie")!, /Max-Age=0/);
  assert.equal((await fetch(base + "/admin", { headers: { Cookie: adminSessions.get(adminToken)! }, redirect: "manual" })).status,
    303, "changing the password signs out every session");
  adminSessions.clear();
  assert.equal((await admin("/admin")).status, 303);
  assert.equal((await admin("/admin", "GET", config.baseUrl, newPassword)).status, 200);
  const nextPassword = nonce().slice(0, 24);
  assert.equal((await change(newPassword, nextPassword, nextPassword, config.baseUrl, newPassword)).status, 200);
  adminSessions.clear();
  assert.equal((await admin("/admin", "GET", config.baseUrl, newPassword)).status, 303);
  assert.equal((await admin("/admin", "GET", config.baseUrl, nextPassword)).status, 200);
  assert.ifError(fakeError);
});
