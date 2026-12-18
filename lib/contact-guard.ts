import "server-only";

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Anti-abuse for the contact form, built to need no extra infrastructure.
 *
 * The form is the one place on this site where a stranger can make the parish's
 * servers send mail, so it is worth more than a honeypot — but a parish site
 * should not acquire a Redis instance or a third-party captcha to defend a
 * handful of messages a week. Everything here is signed data the visitor
 * carries, so it works identically across serverless instances with nothing
 * stored server-side.
 *
 * Two pieces, each answering a different question:
 *
 *   1. A **form token**, issued by `GET /api/contact/token` and required by the
 *      POST. It proves the client actually asked this server for a form rather
 *      than posting blind to a URL found in a list — which is how nearly all
 *      contact-form spam arrives. It carries the time it was issued, so the
 *      server can also tell that a human spent a few seconds on the form
 *      instead of submitting the instant the page parsed.
 *
 *   2. A **quota cookie**, set when a message is accepted. It records how many
 *      messages this browser has sent today and when the last one went, which
 *      gives both a cooling-off period and a daily ceiling. It is signed, so a
 *      visitor can read it but cannot raise their own limit.
 *
 * What this does not do, stated plainly: a determined attacker running a real
 * browser, clearing cookies and rotating addresses gets through all of it. No
 * stateless scheme can stop that. What stops it is a rate-limit rule at the
 * platform edge or a challenge, and the edge rule is still on the launch
 * checklist. This raises the floor a long way above "unprotected" without
 * asking a single visitor to prove they are human.
 *
 * The signing key is `CONTACT_SECRET` when set, and otherwise `RESEND_API_KEY`
 * — already present in production, never sent to a browser, and used here only
 * through an HMAC, so nothing about it leaks into a token. That fallback means
 * the protection is live without anyone having to add a variable first. With
 * neither, the token check disables itself rather than locking the parish out
 * of their own form, and says so in the log.
 */

const secret = process.env.CONTACT_SECRET || process.env.RESEND_API_KEY || "";

/** Whether tokens can be signed at all. See the note above on the fallback. */
export const guardEnabled = secret.length > 0;

if (!guardEnabled) {
  console.warn(
    "Contact guard disabled: neither CONTACT_SECRET nor RESEND_API_KEY is set. " +
      "The form keeps working; the token and quota checks do not run.",
  );
}

/** How long a visitor must plausibly have been on the form. */
const MIN_FILL_MS = 4_000;

/**
 * How long a token stays usable. Generous on purpose: a tab left open over
 * lunch should not cost the visitor their typed message. Replay is handled by
 * the one-use check in the route, not by a short life here.
 */
const MAX_TOKEN_AGE_MS = 12 * 60 * 60 * 1000;

/** Quiet period between two accepted messages from one browser. */
export const COOLDOWN_MS = 60_000;

/** Most messages one browser may send in a day. */
export const DAILY_LIMIT = 5;

/** Name is deliberately opaque — it says nothing about what it protects. */
export const QUOTA_COOKIE = "sm_cq";

function sign(payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

/** Constant-time compare that cannot throw on a length mismatch. */
function signatureMatches(expected: string, received: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

/* ------------------------------------------------------------- token --- */

export function issueToken(): string {
  const issuedAt = Date.now();
  // Identifies this token so the route can refuse a second use of it.
  const nonce = randomBytes(12).toString("base64url");
  const payload = `${issuedAt}.${nonce}`;
  return `${payload}.${sign(payload)}`;
}

export type TokenCheck =
  | { ok: true; nonce: string }
  | { ok: false; reason: "missing" | "malformed" | "expired" | "too-fast" };

export function verifyToken(token: unknown): TokenCheck {
  if (typeof token !== "string" || token.length === 0) return { ok: false, reason: "missing" };

  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };

  const [issuedAtRaw, nonce, signature] = parts;
  if (!signatureMatches(sign(`${issuedAtRaw}.${nonce}`), signature)) {
    return { ok: false, reason: "malformed" };
  }

  const issuedAt = Number(issuedAtRaw);
  if (!Number.isFinite(issuedAt)) return { ok: false, reason: "malformed" };

  const age = Date.now() - issuedAt;
  // A clock skewed into the future is as wrong as one that is far behind.
  if (age > MAX_TOKEN_AGE_MS || age < -MIN_FILL_MS) return { ok: false, reason: "expired" };
  if (age < MIN_FILL_MS) return { ok: false, reason: "too-fast" };

  return { ok: true, nonce };
}

/* ------------------------------------------------------------- quota --- */

export type Quota = { day: string; count: number; lastAt: number };

/** UTC, so the day cannot be shifted by changing the device's time zone. */
export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function readQuota(cookieHeader: string | null): Quota | null {
  if (!cookieHeader) return null;

  const raw = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${QUOTA_COOKIE}=`))
    ?.slice(QUOTA_COOKIE.length + 1);

  if (!raw) return null;

  const parts = decodeURIComponent(raw).split(".");
  if (parts.length !== 4) return null;

  const [day, countRaw, lastAtRaw, signature] = parts;
  if (!signatureMatches(sign(`${day}.${countRaw}.${lastAtRaw}`), signature)) return null;

  const count = Number(countRaw);
  const lastAt = Number(lastAtRaw);
  if (!Number.isFinite(count) || !Number.isFinite(lastAt)) return null;

  return { day, count, lastAt };
}

/**
 * The quota after accepting one more message. A new day starts the count over,
 * which is why the day is carried in the cookie rather than inferred from its
 * expiry.
 */
export function nextQuota(current: Quota | null): Quota {
  const day = today();
  const count = current && current.day === day ? current.count + 1 : 1;
  return { day, count, lastAt: Date.now() };
}

export function quotaCookie(quota: Quota): string {
  const payload = `${quota.day}.${quota.count}.${quota.lastAt}`;
  const value = encodeURIComponent(`${payload}.${sign(payload)}`);

  // Path is the form's own endpoint: the cookie is never sent while someone
  // simply reads the site, which keeps the privacy notice's account of it
  // narrow and true. Lax rather than Strict so a visitor arriving from a search
  // result still carries their own quota.
  return [
    `${QUOTA_COOKIE}=${value}`,
    "Path=/api/contact",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    `Max-Age=${26 * 60 * 60}`,
  ].join("; ");
}

/* ------------------------------------------------------------ origin --- */

/**
 * Rejects a cross-site POST. A browser attaches `Origin` to any request a page
 * makes, so a form on someone else's site cannot reach this endpoint; a request
 * with no `Origin` at all (curl, a server, a same-origin navigation) is left to
 * the other checks rather than refused outright.
 *
 * Shared by the form endpoint and the token endpoint so neither can drift.
 */
export function isSameOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(req.url).host;
  } catch {
    return false;
  }
}
