import { createHmac, timingSafeEqual } from "crypto";
import { revalidateTag } from "next/cache";

import { CMS_TAG, cmsTag } from "@/lib/api";

/**
 * Refreshes the site when the CMS says something changed.
 *
 * Every page used to carry `revalidate = 60`: each page, in all four
 * languages, re-read the CMS once a minute whether or not the office had
 * touched anything. Almost every one of those reads found nothing new, and
 * each cost a Vercel function invocation on the web side, another on the CMS
 * side, a pooler client and a database query — the bulk of the free tier's
 * usage, spent discovering that nothing had happened.
 *
 * Now the CMS tells the site instead. A Payload hook on every global and
 * collection (`sveti-marko-cms/src/hooks/revalidate.ts`) posts the slug that
 * changed; this route expires the matching cache tag and the affected pages
 * rebuild on the next visit, which waits for the fresh render rather than
 * being handed the old one. The fallback ISR window in `lib/api.ts` is an
 * hour, so a webhook that never arrives costs freshness for an hour rather
 * than forever.
 *
 * Authentication
 * --------------
 * The CMS and the site are different origins, so there is no same-origin check
 * to lean on: the shared secret is the whole of it. The body is signed rather
 * than the secret being sent as a bearer token, so a leaked request from a log
 * cannot be replayed with a different payload, and the timestamp bounds how
 * long a captured request stays useful.
 *
 * Without `REVALIDATE_SECRET` the route refuses everything. That is the safe
 * default: a missing secret must not mean "let anyone in", and the day-long
 * ISR window keeps the site from going stale while it is unset.
 */

export const dynamic = "force-dynamic";

const secret = process.env.REVALIDATE_SECRET || "";

/** How long a signed request stays valid. Long enough for a slow CMS. */
const MAX_AGE_MS = 5 * 60 * 1000;

/** A body larger than this is not something we sent. */
const MAX_BODY_BYTES = 4 * 1024;

/** Slugs the CMS is allowed to name, so a caller cannot flood the tag space. */
const KNOWN_SLUGS = new Set([
  // globals
  "settings",
  "schedule",
  "home-page",
  "schedule-page",
  "news-page",
  "about-page",
  "contact-page",
  "privacy-page",
  // collections
  "news",
  "news-categories",
  "useful-links",
  "media-images",
  "media-videos",
]);

function signatureMatches(payload: string, candidate: string): boolean {
  const expected = createHmac("sha256", secret).update(payload).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  // timingSafeEqual throws on a length mismatch, which is itself a tell, so
  // the lengths are compared first and the result is the same either way.
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: Request): Promise<Response> {
  if (!secret) {
    console.error("Revalidate: REVALIDATE_SECRET is not set — refusing.");
    return Response.json({ error: "not configured" }, { status: 503 });
  }

  const signature = request.headers.get("x-revalidate-signature");
  const timestamp = request.headers.get("x-revalidate-timestamp");
  if (!signature || !timestamp) {
    return Response.json({ error: "unsigned" }, { status: 401 });
  }

  const sentAt = Number(timestamp);
  if (!Number.isFinite(sentAt) || Math.abs(Date.now() - sentAt) > MAX_AGE_MS) {
    return Response.json({ error: "stale" }, { status: 401 });
  }

  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
    return Response.json({ error: "too large" }, { status: 413 });
  }

  // The timestamp is signed with the body, so neither can be swapped out.
  if (!signatureMatches(`${timestamp}.${raw}`, signature)) {
    return Response.json({ error: "bad signature" }, { status: 401 });
  }

  let slugs: unknown;
  try {
    slugs = (JSON.parse(raw) as { slugs?: unknown }).slugs;
  } catch {
    return Response.json({ error: "bad json" }, { status: 400 });
  }

  if (!Array.isArray(slugs) || slugs.length === 0 || slugs.length > 20) {
    return Response.json({ error: "bad slugs" }, { status: 400 });
  }

  const accepted = slugs.filter(
    (slug): slug is string => typeof slug === "string" && KNOWN_SLUGS.has(slug),
  );

  if (accepted.length === 0) {
    return Response.json({ error: "no known slugs" }, { status: 400 });
  }

  // `{ expire: 0 }` rather than the "max" profile: stale content is never
  // served, so the very first visit after a save shows the new text.
  //
  // "max" is Next's recommendation and is gentler — the next visitor gets the
  // old page instantly while the new one renders behind them. It was the first
  // choice here and it works, but it reads as a bug to the person who just
  // pressed Save: they open the site, see the old wording, and have to refresh.
  // On a parish site that person is nearly always the office checking its own
  // edit, so the cost falls on almost exactly the people who want freshness.
  //
  // The price is that the first request after a save waits for a render
  // instead of being served instantly. That is one slow page load, on a site
  // whose pages are otherwise static.
  //
  // `updateTag` would be the idiomatic read-your-own-writes call, but it is
  // Server-Actions-only and explicitly unavailable in a Route Handler.
  for (const slug of accepted) {
    revalidateTag(cmsTag(slug), { expire: 0 });
  }

  console.log(`Revalidated: ${accepted.join(", ")}`);
  return Response.json({ revalidated: accepted, at: Date.now() });
}

/**
 * Refreshes everything, for the rare case where per-slug tags are not enough —
 * a restored backup, a bulk import, or a webhook outage that went unnoticed.
 * Same signature scheme; the body is empty.
 */
export async function PUT(request: Request): Promise<Response> {
  if (!secret) {
    return Response.json({ error: "not configured" }, { status: 503 });
  }

  const signature = request.headers.get("x-revalidate-signature");
  const timestamp = request.headers.get("x-revalidate-timestamp");
  if (!signature || !timestamp) {
    return Response.json({ error: "unsigned" }, { status: 401 });
  }

  const sentAt = Number(timestamp);
  if (!Number.isFinite(sentAt) || Math.abs(Date.now() - sentAt) > MAX_AGE_MS) {
    return Response.json({ error: "stale" }, { status: 401 });
  }

  if (!signatureMatches(`${timestamp}.`, signature)) {
    return Response.json({ error: "bad signature" }, { status: 401 });
  }

  revalidateTag(CMS_TAG, { expire: 0 });
  console.log("Revalidated: everything");
  return Response.json({ revalidated: "all", at: Date.now() });
}
