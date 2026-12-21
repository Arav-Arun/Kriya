// Signed customer sessions.
//
// POST /api/identify signs the web chat in by registered mobile number and sets
// an httpOnly cookie holding "<customerId>.<expiresAt>.<signature>", where the
// signature is an HMAC-SHA256 of the first two parts keyed with
// WEBHOOK_SIGNING_SECRET. Customer routes and the chat-turn workflow trust only
// the customer id inside a valid, unexpired token, never an id from the URL or
// the request body. Nothing is stored server-side.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { config } from './env.ts';

export const SESSION_COOKIE = 'kriya_session';
const SESSION_TTL_SECONDS = 12 * 60 * 60;

function sign(payload: string): string {
  if (!config.webhookSigningSecret) throw new Error('WEBHOOK_SIGNING_SECRET is not set');
  return createHmac('sha256', config.webhookSigningSecret).update(payload).digest('base64url');
}

/** A session token for `customerId`, valid for 12 hours. */
export function createSessionToken(customerId: number): string {
  const payload = `${customerId}.${Date.now() + SESSION_TTL_SECONDS * 1000}`;
  return `${payload}.${sign(payload)}`;
}

/** The customer id a token was issued for, or null if it is missing, forged or expired. */
function verifySessionToken(token: string | undefined): number | null {
  const parts = token?.split('.') ?? [];
  if (parts.length !== 3) return null;
  const [customerId, expiresAt, signature] = parts;
  const expected = Buffer.from(sign(`${customerId}.${expiresAt}`));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (Number(expiresAt) <= Date.now()) return null;
  return Number(customerId);
}

/** Sign this browser in as `customerId`. */
export function startSession(c: Context, customerId: number): void {
  setCookie(c, SESSION_COOKIE, createSessionToken(customerId), {
    httpOnly: true, // page scripts cannot read it
    sameSite: 'Lax', // not sent on cross-site POSTs
    secure: c.req.url.startsWith('https:') || c.req.header('x-forwarded-proto') === 'https',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
}

/** Sign out: drop the session cookie. */
export function endSession(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
}

/**
 * Middleware: continue only when the caller's session belongs to the customer
 * the request names. 401 without a valid session, 403 for another customer.
 */
export function requireSession(
  requestedCustomerId: (c: Context) => number | Promise<number>,
): MiddlewareHandler {
  return async (c, next) => {
    const signedInAs = verifySessionToken(getCookie(c, SESSION_COOKIE));
    if (signedInAs === null) return c.json({ error: 'Please sign in again.' }, 401);
    if (signedInAs !== await requestedCustomerId(c)) return c.json({ error: 'Forbidden' }, 403);
    await next();
  };
}
