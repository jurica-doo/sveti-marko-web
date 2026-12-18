import { guardEnabled, isSameOrigin, issueToken } from "@/lib/contact-guard";

/**
 * Hands the contact form a signed token to submit with.
 *
 * Requiring this before a message is accepted is the single most useful thing
 * the form does against spam: a bot that posts straight to `/api/contact` from
 * a list of harvested URLs has no token and never gets one, because getting one
 * means making a second same-origin request and then waiting a few seconds.
 * That is most contact-form spam, turned away before any validation runs.
 *
 * The token says nothing about the visitor — a timestamp and a random nonce,
 * signed. It sets no cookie, so opening the contact page still leaves nothing
 * behind; only sending a message does.
 *
 * Deliberately not rate-limited: a token is cheap to make, carries no state,
 * and is worthless without the wait that follows it. Limiting this endpoint
 * would risk refusing a token to a parish and a visitor sharing one address
 * while costing an attacker nothing.
 */
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!isSameOrigin(req)) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  if (!guardEnabled) {
    // No signing key, so the POST will not be checking tokens either. Say so
    // in a way the form can act on rather than handing back a token that
    // cannot be verified.
    return Response.json({ token: null, enabled: false });
  }

  return Response.json(
    { token: issueToken(), enabled: true },
    // Never let a CDN or a browser hand the same token to two visitors.
    { headers: { "Cache-Control": "no-store, max-age=0" } },
  );
}
