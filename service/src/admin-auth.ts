import type { IncomingMessage } from "node:http";
import type { Pool } from "pg";
import { digest, nonce, opaque } from "./core.js";

export const sessionCookie = "__Host-gabriel_admin";
const sessionIdleMs = 30 * 60_000;
const sessionLifetimeMs = 12 * 3600_000;
const touchAfterMs = 60_000;

/**
 * Failed sign-ins lock the scope once `limit` failures fall within `quietMs` of each other.
 * Each further failure doubles the lock, from `baseMs` up to `maxMs`. A quiet period resets the count.
 */
const throttles = {
  address: { limit: 5, quietMs: 15 * 60_000, baseMs: 60_000, maxMs: 3600_000 },
  global: { limit: 50, quietMs: 3600_000, baseMs: 60_000, maxMs: 15 * 60_000 },
} as const;

export function cookieToken(req: IncomingMessage) {
  const headers = req.headersDistinct.cookie;
  if (!headers) return;
  let found: string | undefined;
  for (const part of headers.join(";").split(";")) {
    const split = part.indexOf("=");
    if (split < 0 || part.slice(0, split).trim() !== sessionCookie) continue;
    if (found !== undefined) return;
    found = part.slice(split + 1).trim();
  }
  return found && opaque.test(found) ? found : undefined;
}

export function sessionSetCookie(token: string) {
  return `${sessionCookie}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${sessionLifetimeMs / 1000}`;
}

export const clearedSessionCookie = `${sessionCookie}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;

export async function createSession(pool: Pool) {
  const token = nonce();
  await pool.query(
    "INSERT INTO admin_sessions (token_digest,expires_at) VALUES ($1,now()+$2::bigint*interval '1 millisecond')",
    [digest(token), sessionLifetimeMs]);
  await pool.query("DELETE FROM admin_sessions WHERE expires_at<now() OR last_seen_at<now()-$1::bigint*interval '1 millisecond'",
    [sessionIdleMs]);
  return token;
}

export async function validSession(pool: Pool, token: string | undefined) {
  if (!token) return false;
  const { rows: [session] } = await pool.query<{ stale: boolean }>(
    `SELECT last_seen_at<now()-$3::bigint*interval '1 millisecond' AS stale FROM admin_sessions
     WHERE token_digest=$1 AND expires_at>now() AND last_seen_at>now()-$2::bigint*interval '1 millisecond'`,
    [digest(token), sessionIdleMs, touchAfterMs]);
  if (!session) return false;
  if (session.stale) await pool.query("UPDATE admin_sessions SET last_seen_at=now() WHERE token_digest=$1", [digest(token)]);
  return true;
}

export async function endSession(pool: Pool, token: string | undefined) {
  if (token) await pool.query("DELETE FROM admin_sessions WHERE token_digest=$1", [digest(token)]);
}

export async function endAllSessions(pool: Pool) {
  await pool.query("DELETE FROM admin_sessions");
}

const addressScope = (address: string) => "ip:" + address;

/** Seconds until sign-in is allowed again for this address, or 0. */
export async function signInDelay(pool: Pool, address: string) {
  const { rows: [row] } = await pool.query<{ wait: string | null }>(
    `SELECT ceil(extract(epoch FROM max(locked_until)-now())) AS wait FROM admin_login_throttle
     WHERE scope = ANY($1) AND locked_until>now()`, [[addressScope(address), "global"]]);
  return row?.wait ? Math.max(1, Number(row.wait)) : 0;
}

export async function recordSignInFailure(pool: Pool, address: string) {
  for (const [scope, rule] of [[addressScope(address), throttles.address], ["global", throttles.global]] as const) {
    await pool.query(
      `INSERT INTO admin_login_throttle AS t (scope,failures,last_failure_at) VALUES ($1,1,now())
       ON CONFLICT (scope) DO UPDATE SET
         failures=CASE WHEN t.last_failure_at<now()-$2::bigint*interval '1 millisecond' THEN 1 ELSE t.failures+1 END,
         last_failure_at=now(),
         locked_until=CASE
           WHEN t.last_failure_at<now()-$2::bigint*interval '1 millisecond' OR t.failures+1<$3 THEN t.locked_until
           ELSE now()+least($5::bigint, $4::bigint*power(2, least(t.failures+1-$3, 20))::bigint)*interval '1 millisecond'
         END`,
      [scope, rule.quietMs, rule.limit, rule.baseMs, rule.maxMs]);
  }
  await pool.query(
    `DELETE FROM admin_login_throttle WHERE last_failure_at<now()-interval '1 day'
     AND (locked_until IS NULL OR locked_until<now())`);
}

export async function clearSignInFailures(pool: Pool, address: string) {
  await pool.query("DELETE FROM admin_login_throttle WHERE scope=$1", [addressScope(address)]);
}

export async function clearAllSignInFailures(pool: Pool) {
  await pool.query("DELETE FROM admin_login_throttle");
}
