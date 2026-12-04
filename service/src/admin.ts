import type { IncomingMessage, ServerResponse } from "node:http";
import { escape, page } from "./admin-page.js";
import {
  clearedSessionCookie, clearSignInFailures, cookieToken, createSession, endAllSessions, endSession,
  recordSignInFailure, sessionSetCookie, signInDelay, validSession,
} from "./admin-auth.js";
import { changeAdminPassword, samePassword, validAdminPassword, verifyAdminPassword } from "./admin-password.js";
import { ApiError, clientAddress, log, opaque, uuid } from "./core.js";
import type { CalendarService } from "./service.js";

const statusLabels = { active: "Connected", auth_required: "Reconnect needed", disconnected: "Disconnected" };

function masked(calendar: string) {
  return calendar.length > 5 ? `${calendar.slice(0, 2)}…${calendar.slice(-3)}` : "•••";
}

function timestamp(date: Date) {
  const iso = date.toISOString();
  return `<time datetime="${escape(iso)}">${escape(iso.slice(0, 16).replace("T", " "))} UTC</time>`;
}

async function form(req: IncomingMessage, keys: readonly string[]) {
  const types = req.headersDistinct["content-type"];
  if (types?.length !== 1 || types[0]!.split(";")[0]!.trim().toLowerCase() !== "application/x-www-form-urlencoded") {
    throw new ApiError("INVALID_ARGUMENT");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += bytes.length;
    if (size > 6144) {
      req.resume();
      throw new ApiError("INVALID_ARGUMENT");
    }
    chunks.push(bytes);
  }
  let input: URLSearchParams;
  try {
    input = new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ApiError("INVALID_ARGUMENT");
  }
  if (input.size !== keys.length || keys.some(key => input.getAll(key).length !== 1)) {
    throw new ApiError("INVALID_ARGUMENT");
  }
  return input;
}

function copyAccessCode(token: string) {
  return `<div class="stack">
<label class="field">Access code<input class="mono" id="access-code" value="${escape(token)}" readonly spellcheck="false"></label>
<div class="actions"><button class="button primary" id="copy-code" type="button">Copy access code</button>
<span class="meta" id="copy-status" role="status"></span></div></div>`;
}

function accessCode(res: ServerResponse, baseUrl: string, token: string, title = "Team access code") {
  page(res, title, "Give your team the service URL and the access code through your team’s secret manager.", `
<section class="card narrow stack">
<label class="field">Service URL<input class="mono" value="${escape(baseUrl)}" readonly></label>
${copyAccessCode(token)}<div><a class="button" href="/admin">Back to overview</a></div>
</section>`, true);
}

function minutes(seconds: number) {
  const value = Math.ceil(seconds / 60);
  return value === 1 ? "1 minute" : `${value} minutes`;
}

function signIn(res: ServerResponse, message?: string, status = 400) {
  if (message) res.statusCode = status;
  page(res, "Sign in", "Sign in with the administrator account to manage team access and calendar connections.", `
<section class="card narrow stack">
${message ? `<p class="notice" role="alert">${escape(message)}</p>` : ""}
<form method="post" action="/admin/login">
<label class="field">Username<input name="username" value="admin" autocomplete="username" autocapitalize="none"
 spellcheck="false" required></label>
<label class="field">Password<input name="password" type="password" autocomplete="current-password" required autofocus></label>
<div class="actions"><button class="button primary" type="submit">Sign in</button></div></form>
<p class="meta">Forgot the password? An operator with server access can run <code>reset-admin-password</code>.</p></section>`);
}

function passwordSettings(res: ServerResponse, message?: string, status = 400) {
  if (message) res.statusCode = status;
  page(res, "Change administrator password", "Choose the password you want to use to sign in as admin.", `
<section class="card narrow stack">
${message ? `<p class="notice" role="alert">${escape(message)}</p>` : ""}
<form method="post" action="/admin/password">
<label class="field">Username<input value="admin" autocomplete="username" readonly></label>
<label class="field">Current password<input name="current" type="password" autocomplete="current-password" required></label>
<label class="field">New password<input name="next" type="password" autocomplete="new-password" aria-describedby="password-rules" required></label>
<p id="password-rules" class="meta">Use a unique password or passphrase of 16–128 characters.</p>
<label class="field">Confirm new password<input name="confirm" type="password" autocomplete="new-password" required></label>
<div class="actions"><button class="button primary" type="submit">Save password</button>
<a class="button" href="/admin">Cancel</a></div></form></section>`);
}

async function dashboard(service: CalendarService, res: ServerResponse, after: string | null) {
  const { connections, next, rotatedAt, token } = await service.administration(after ?? "");
  const rows = connections.map(connection => `<tr>
<td>${escape(masked(connection.calendar_id))}</td><td><code>${escape(connection.id)}</code></td>
<td><span class="chip ${escape(connection.status)}">${statusLabels[connection.status]}</span></td>
<td>${connection.last_sync_at ? timestamp(connection.last_sync_at) : "—"}
<br><a class="small" href="/admin/events?connection=${escape(connection.id)}">Events</a></td>
<td>${connection.status === "disconnected" ? "—" :
  `<details><summary>Disconnect</summary><p>This revokes the connection’s SDK access.</p>
<form method="post" action="/admin/connections/${escape(connection.id)}/disconnect">
<button class="button danger" type="submit">Confirm disconnect</button></form></details>`}</td></tr>`);
  const accessActions = !rotatedAt ? `
<form method="post" action="/admin/token/rotate"><button class="button primary" type="submit">Create access code</button></form>`
    : `${token ? copyAccessCode(token) : '<a class="button primary" href="/admin/token/save">Save existing access code</a>'}
<details><summary>Replace access code</summary><p>The old code and incomplete sign-ins stop working.
Existing calendar connections stay connected.</p><form method="post" action="/admin/token/rotate">
<button class="button danger" type="submit">Confirm replacement</button></form></details>`;
  page(res, "Calendar administration", "Manage team access and connected Google calendars.", `
<div class="grid">
<section class="card"><h2>Team access</h2>
<p class="muted">Share this service URL and the access code to let colleagues link their own Google calendars.</p>
<p><code>${escape(service.config.baseUrl)}</code></p>
<p class="meta">${rotatedAt ? `Current code issued ${timestamp(rotatedAt)}.` : "No enrollment token has been created."}</p>
${accessActions}</section>
<section class="card"><h2>Administrator sign-in</h2>
<p class="muted">Manage the password for <strong>admin</strong>.</p>
<div class="actions"><a class="button" href="/admin/password">Change password</a>
<form method="post" action="/admin/logout"><button class="button" type="submit">Sign out</button></form></div></section>
</div>
<section class="card connections"><h2>Calendar connections</h2>
<p class="muted small">See which calendars are linked and when each last synced.
<a href="/admin/events">Trace event delivery</a></p>
${rows.length ? `<div class="table-wrap" tabindex="0" role="region" aria-label="Calendar connections"><table>
<thead><tr><th scope="col">Calendar</th><th scope="col">Connection ID</th><th scope="col">Status</th><th scope="col">Last sync</th>
<th scope="col">Action</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`
    : '<p class="empty">No calendar connections yet.</p>'}
${next ? `<p><a href="/admin?after=${escape(next)}">Next page</a></p>` : ""}</section>`, Boolean(token));
}

const typeLabels: Record<string, string> = {
  "invitation.received": "Invitation received", "event.created": "Event created", "event.updated": "Event updated",
  "event.cancelled": "Event cancelled", "event.rsvp_changed": "RSVP changed", "connection.gap": "Sync gap",
};

function clock(date: Date) {
  const iso = date.toISOString();
  return `<time datetime="${escape(iso)}">${escape(iso.slice(11, 23))}</time>`;
}

function delta(from: Date | null, to: Date | null, slowMs: number) {
  if (!from || !to) return "";
  const ms = to.getTime() - from.getTime();
  const text = Math.abs(ms) < 1000 ? `${ms} ms` : Math.abs(ms) < 120_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60_000).toFixed(1)} min`;
  return `<span class="delta${ms >= slowMs ? " slow" : ""}">${ms < 0 ? "" : "+"}${escape(text)}</span>`;
}

function stage(at: Date | null, previous: Date | null, slowMs: number, missing = "—") {
  return at ? `<span class="stage">${clock(at)}</span>${delta(previous, at, slowMs)}` : `<span class="muted">${missing}</span>`;
}

async function eventTrace(service: CalendarService, res: ServerResponse, url: URL) {
  if ([...url.searchParams.keys()].some(key => key !== "connection" && key !== "before") ||
      url.searchParams.getAll("connection").length > 1 || url.searchParams.getAll("before").length > 1) {
    throw new ApiError("INVALID_ARGUMENT");
  }
  const connection = url.searchParams.get("connection") || null;
  const before = url.searchParams.get("before");
  if ((connection !== null && !uuid.test(connection)) || (before !== null && !/^[1-9]\d{0,18}$/.test(before))) {
    throw new ApiError("INVALID_ARGUMENT");
  }
  const [connections, { rows, next }] = await Promise.all([service.traceConnections(), service.eventTrace(connection, before)]);
  const options = connections.map(item => `<option value="${escape(item.id)}"${item.id === connection ? " selected" : ""}>
${escape(masked(item.calendar_id))} · ${escape(item.id.slice(0, 8))} · ${escape(statusLabels[item.status as keyof typeof statusLabels] ?? item.status)}</option>`);
  const body = rows.map(row => {
    return `<tr>
<td><code>${escape(row.seq)}</code><span class="delta">${escape(row.observed_at.toISOString().slice(0, 10))}</span></td>
<td>${escape(masked(row.calendar_id))}<span class="delta"><code>${escape(row.connection_id.slice(0, 8))}</code></span></td>
<td>${escape(typeLabels[row.type] ?? row.type)}<span class="delta">${escape(row.changed_fields.join(", ") || "—")}</span></td>
<td class="nowrap">${row.event_start ? escape(row.event_start.replace("T", " ").slice(0, 16)) : "—"}</td>
<td>${stage(row.google_updated_at, null, 0)}</td>
<td>${stage(row.source_webhook_at, row.google_updated_at, 30_000, "Not attributed")}</td>
<td>${stage(row.observed_at, row.source_webhook_at, 5_000)}</td>
<td>${stage(row.first_sent_at, row.observed_at, 5_000, "Not sent")}</td>
<td>${stage(row.first_acked_at, row.first_sent_at, 5_000, row.first_sent_at ? "Not acknowledged" : "—")}
${Number(row.readers) > 1 ? `<span class="delta">${escape(row.readers)} readers</span>` : ""}</td>
<td>${row.google_updated_at && row.first_acked_at ? delta(row.google_updated_at, row.first_acked_at, 60_000).replace("+", "") : "—"}</td></tr>`;
  });
  const query = (extra: Record<string, string>) => {
    const params = new URLSearchParams({ ...(connection ? { connection } : {}), ...extra });
    return params.size ? `?${params}` : "";
  };
  page(res, "Event delivery trace", "Follow each notification from the change in Google Calendar to the client acknowledging it.", `
<section class="card">
<form class="filters" method="get" action="/admin/events">
<label class="field">Connection<select name="connection"><option value="">All connections</option>${options.join("")}</select></label>
<button class="button" type="submit">Show</button><a class="button" href="/admin">Back to overview</a></form>
<ol class="legend">
<li><strong>Google updated</strong>: when Google last modified this calendar's copy of the event (Google's clock).</li>
<li><strong>Webhook received</strong>: when Google's push reached the service. Shown only when one push maps to one sync.</li>
<li><strong>Notice queued</strong>: when the service finished syncing and stored the notification.</li>
<li><strong>Sent to client</strong> and <strong>Client ACK</strong>: the first reader that received and acknowledged it.</li>
<li><strong>Total</strong>: from Google's change to the client's ACK. It mixes Google's clock and the service's, so treat it as approximate.</li>
</ol>
<p class="meta">Times are UTC. Each “+” shows the time since the previous stage; slow steps are highlighted.
Notifications are kept for the retention period.</p>
${body.length ? `<div class="table-wrap" tabindex="0" role="region" aria-label="Event delivery trace"><table class="trace">
<thead><tr><th scope="col">Notice</th><th scope="col">Calendar</th><th scope="col">Change</th><th scope="col">Event starts</th>
<th scope="col">Google updated</th><th scope="col">Webhook received</th><th scope="col">Notice queued</th>
<th scope="col">Sent to client</th><th scope="col">Client ACK</th><th scope="col">Total</th></tr></thead><tbody>${body.join("")}</tbody></table></div>`
    : '<p class="empty">No notifications in the retention period.</p>'}
${next ? `<p><a href="/admin/events${escape(query({ before: next }))}">Older notifications</a></p>` : ""}</section>`);
}

function saveCode(res: ServerResponse, message?: string) {
  if (message) res.statusCode = 400;
  page(res, "Save existing access code", "Enter the code you already share with your team. The service will verify it and store an encrypted copy.", `
<section class="card narrow stack">
${message ? `<p class="notice" role="alert">${escape(message)}</p>` : ""}
<form method="post" action="/admin/token/save">
<label class="field">Current team access code<input name="token" type="password" autocomplete="off" required
 minlength="43" maxlength="43" spellcheck="false"></label>
<div class="actions"><button class="button primary" type="submit">Save access code</button>
<a class="button" href="/admin">Cancel</a></div></form></section>`);
}

function redirect(res: ServerResponse, location: string, cookie?: string) {
  if (cookie) res.setHeader("Set-Cookie", cookie);
  res.writeHead(303, { Location: location });
  res.end();
}

type Check = { ok: true; verifier: string | null } | { ok: false; wait?: number; busy?: boolean };

/** Verify an administrator password with per-address and global throttling of failures. */
async function checkPassword(service: CalendarService, address: string, password: string): Promise<Check> {
  const wait = await signInDelay(service.pool, address);
  if (wait) {
    log({ operation: "admin_sign_in", code: "THROTTLED", address });
    return { ok: false, wait };
  }
  let stored: { verifier: string | null } | undefined;
  try {
    stored = validAdminPassword(password) ? await verifyAdminPassword(service, password) : undefined;
  } catch (error) {
    if (error instanceof ApiError && error.code === "RATE_LIMITED") return { ok: false, busy: true };
    throw error;
  }
  if (!stored) {
    await recordSignInFailure(service.pool, address);
    log({ operation: "admin_sign_in", code: "FAILED", address });
    return { ok: false };
  }
  await clearSignInFailures(service.pool, address);
  return { ok: true, verifier: stored.verifier };
}

function refusal(res: ServerResponse, check: Exclude<Check, { ok: true }>, render: (res: ServerResponse, message: string, status: number) => void,
  wrong: string) {
  if (check.wait) {
    res.setHeader("Retry-After", check.wait);
    return render(res, `Too many failed attempts. Try again in ${minutes(check.wait)}.`, 429);
  }
  if (check.busy) {
    res.setHeader("Retry-After", 1);
    return render(res, "The service is busy. Try again in a moment.", 429);
  }
  render(res, wrong, 400);
}

export async function admin(service: CalendarService, req: IncomingMessage, res: ServerResponse, url: URL) {
  const { pathname } = url;
  const address = clientAddress(req, service.config.trustProxy);
  const token = cookieToken(req);
  if (req.method === "POST") {
    const origin = req.headersDistinct.origin;
    if (origin?.length !== 1 || origin[0] !== service.config.baseUrl) throw new ApiError("FORBIDDEN");
  }
  if (pathname === "/admin/login") {
    if (url.search) throw new ApiError("INVALID_ARGUMENT");
    if (req.method === "GET") {
      if (await validSession(service.pool, token)) return redirect(res, "/admin");
      return signIn(res);
    }
    if (req.method !== "POST") throw new ApiError("NOT_FOUND");
    const input = await form(req, ["username", "password"]);
    const username = input.get("username")!.trim();
    const check = await checkPassword(service, address, input.get("password")!.normalize("NFC"));
    if (!check.ok || username !== "admin") {
      if (check.ok) await recordSignInFailure(service.pool, address);
      return refusal(res, check.ok ? { ok: false } : check, signIn, "The username or password is incorrect.");
    }
    await endSession(service.pool, token);
    log({ operation: "admin_sign_in", code: "SIGNED_IN", address });
    return redirect(res, "/admin", sessionSetCookie(await createSession(service.pool)));
  }
  if (pathname === "/admin/logout") {
    if (url.search || req.method !== "POST") throw new ApiError("NOT_FOUND");
    req.resume();
    await endSession(service.pool, token);
    return redirect(res, "/admin/login", clearedSessionCookie);
  }

  if (!await validSession(service.pool, token)) {
    req.resume();
    if (req.method === "GET") return redirect(res, "/admin/login", token ? clearedSessionCookie : undefined);
    throw new ApiError("AUTH_REQUIRED");
  }

  if (req.method === "GET" && pathname === "/admin") {
    const after = url.searchParams.get("after");
    if ([...url.searchParams.keys()].some(key => key !== "after") ||
        url.searchParams.getAll("after").length > 1 || (after !== null && !uuid.test(after))) {
      throw new ApiError("INVALID_ARGUMENT");
    }
    await dashboard(service, res, after);
    return;
  }
  if (req.method === "GET" && pathname === "/admin/events") return eventTrace(service, res, url);
  if (url.search) throw new ApiError("INVALID_ARGUMENT");
  if (req.method === "GET" && pathname === "/admin/password") return passwordSettings(res);
  if (req.method === "GET" && pathname === "/admin/token/save") return saveCode(res);
  if (req.method !== "POST") throw new ApiError("NOT_FOUND");

  if (pathname === "/admin/password") {
    const input = await form(req, ["current", "next", "confirm"]);
    const current = input.get("current")!.normalize("NFC");
    const next = input.get("next")!.normalize("NFC");
    const confirm = input.get("confirm")!.normalize("NFC");
    if (!validAdminPassword(next)) return passwordSettings(res, "Use a password of 16–128 characters.");
    if (!samePassword(next, confirm)) return passwordSettings(res, "The new passwords do not match.");
    if (samePassword(current, next)) return passwordSettings(res, "Choose a different password.");
    const check = await checkPassword(service, address, current);
    if (!check.ok) return refusal(res, check, passwordSettings, "The current password is incorrect.");
    await changeAdminPassword(service, check.verifier, next);
    await endAllSessions(service.pool);
    log({ operation: "admin_password", code: "CHANGED", address });
    res.setHeader("Set-Cookie", clearedSessionCookie);
    page(res, "Password updated", "All administrator sessions were signed out. Sign in again with your new password.",
      '<a class="button primary" href="/admin/login">Sign in</a>');
    return;
  }
  if (pathname === "/admin/token/save") {
    const token = (await form(req, ["token"])).get("token")!;
    if (token.length !== 43 || !opaque.test(token) || !await service.saveEnrollment(token)) {
      return saveCode(res, "The code could not be saved. Check the current code or return to the overview.");
    }
    accessCode(res, service.config.baseUrl, token, "Access code saved");
    return;
  }
  req.resume();
  if (pathname === "/admin/token/reveal") return accessCode(res, service.config.baseUrl, await service.revealEnrollment());
  if (pathname === "/admin/token/rotate") return accessCode(res, service.config.baseUrl, await service.rotateEnrollment());
  const match = /^\/admin\/connections\/([^/]+)\/disconnect$/.exec(pathname);
  if (!match || !uuid.test(match[1]!)) throw new ApiError("NOT_FOUND");
  await service.disconnect(match[1]!);
  res.writeHead(303, { Location: "/admin" });
  res.end();
}
