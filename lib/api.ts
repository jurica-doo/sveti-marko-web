import type { Locale } from "./i18n/config";
import {
  AboutPageType,
  ContactPageType,
  HomePageType,
  NewsPageType,
  NewsType,
  PaginatedDocs,
  PrivacyPageType,
  SchedulePageType,
  ScheduleType,
  SettingsType,
  UsefulLinkType,
} from "./types";

const CMS_URL = process.env.NEXT_PUBLIC_CMS_URL || "http://localhost:3001";

/** Generous for a cold serverless CMS; short enough that a dead one is noticed. */
const CMS_TIMEOUT_MS = 10_000;

/**
 * Fallback ISR window for every CMS read: one hour.
 *
 * Freshness does not depend on this. When the office saves anything, the CMS
 * calls `POST /api/revalidate/` (see `app/api/revalidate/route.ts`) and the
 * affected pages refresh within seconds. This window exists only so a webhook
 * that never arrives — the CMS asleep, a network blip, the secret rotated on
 * one side — cannot leave the site stale indefinitely.
 *
 * It used to be 60 seconds on every page, which meant every page in all four
 * languages re-read the CMS once a minute whether or not anything had changed.
 * On Vercel's and Supabase's free tiers that is the bulk of the usage, and
 * almost all of it discovers nothing new. An hour removes about 98% of those
 * reads while keeping the worst case — a webhook that breaks without anyone
 * noticing — down to an hour of staleness rather than a day of it.
 */
const REVALIDATE = 3_600;

/** Tag carried by every CMS read, so one call can refresh the whole site. */
export const CMS_TAG = "cms";

/**
 * Tag for one global or collection, e.g. `cms:news`. The CMS sends exactly
 * this string, built from the same slug, when that document changes.
 *
 * Deliberately not per-locale: a tag covers a slug in all four languages. The
 * office edits one locale at a time, but a page in another language often
 * shows the Croatian text through Payload's `fallback: true`, so refreshing
 * only the edited locale would leave the others showing the old value.
 */
export function cmsTag(slug: string): string {
  return `cms:${slug}`;
}

/**
 * Collections that are never fetched on their own but are pulled into other
 * documents by `depth`. A read with `depth >= 1` resolves image and video
 * relationships, so replacing a photo has to refresh every page showing it —
 * not just the collection nobody reads directly.
 */
const RELATED_AT_DEPTH = ["media-images", "media-videos"].map(cmsTag);

/** Tags a read earns from its `depth`, on top of its own slug. */
function depthTags(depth: number): string[] {
  return depth >= 1 ? RELATED_AT_DEPTH : [];
}

/**
 * Statuses worth trying again. All of them mean "busy or briefly broken",
 * never "this does not exist": a 404 is an answer, and repeating it only
 * wastes the budget below.
 */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * How long all attempts together may take. A page that has never been
 * generated makes a visitor wait for this, so it is a budget rather than a
 * count: three attempts that each hang for ten seconds would be far worse
 * than the failure it is trying to survive.
 */
const RETRY_BUDGET_MS = 20_000;

/** Pauses between attempts, before jitter. */
const RETRY_BACKOFF_MS = [400, 1_200, 3_000];

/**
 * A ceiling on attempts, as well as on time.
 *
 * The budget alone allows about nine tries against a CMS that refuses quickly,
 * and a production build renders roughly a hundred pages at once — nine
 * hundred requests aimed at something already struggling. Five attempts cover
 * some eight seconds of trouble, which is the shape of the pooler burst this
 * exists for, without turning a bad minute into a worse one.
 */
const MAX_ATTEMPTS = 5;

/**
 * Backoff with ±25% jitter.
 *
 * The jitter matters more than the delay here. A production build renders
 * about a hundred pages at once, so without it every one of them would come
 * back at the same instant and recreate the pile-up they are backing off from.
 */
function backoffWithJitter(attempt: number): number {
  const base = RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length - 1)];
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Low-level fetch against the Payload REST API.
 * Every exported getter below goes through this so caching, error logging and
 * the base URL stay identical across the app.
 *
 * Why this retries
 * ----------------
 * On 18 Dec 2026 a deploy failed on a single page with a content fetch that
 * did not come back. Nothing was wrong with the CMS or the database: Supabase's
 * pooler had briefly run out of client slots because two deploys overlapped,
 * and one unlucky request was enough to fail the whole build. One page out of
 * a hundred should not do that.
 *
 * So a request that fails in a way that might come right is tried again, within
 * a fixed time budget. A request that fails for a reason repeating cannot fix —
 * a 404, a malformed path — still fails on the first attempt.
 */
async function cmsFetch<T>(
  path: string,
  {
    label,
    revalidate = REVALIDATE,
    tags = [],
  }: { label: string; revalidate?: number; tags?: string[] },
): Promise<T> {
  const url = `${CMS_URL}${path}`;
  const deadline = Date.now() + RETRY_BUDGET_MS;

  for (let attempt = 0; ; attempt++) {
    let retryable: string | null = null;

    try {
      const res = await fetch(url, {
        next: { revalidate, tags: [CMS_TAG, ...tags] },
        // A CMS that hangs rather than failing must not hang the page with it.
        // Timed out, the read fails like any other error: a page being
        // refreshed in the background keeps its last good version, so a CMS
        // outage costs freshness rather than the site.
        signal: AbortSignal.timeout(CMS_TIMEOUT_MS),
      });

      if (res.ok) return (await res.json()) as T;

      if (!RETRYABLE_STATUS.has(res.status)) {
        console.error(`${label} failed:`, res.status, res.statusText);
        throw new Error(`Failed to fetch ${label}`);
      }
      retryable = `HTTP ${res.status}`;
    } catch (error) {
      // The throw above is ours and must not be swallowed by this catch.
      if (error instanceof Error && error.message.startsWith("Failed to fetch ")) {
        throw error;
      }
      // Anything else here is the network: a timeout, a refused or reset
      // connection, DNS. All worth another try.
      retryable = error instanceof Error ? error.name : "network error";
    }

    const wait = backoffWithJitter(attempt);
    const spent = attempt + 1 >= MAX_ATTEMPTS;
    if (spent || Date.now() + wait >= deadline) {
      console.error(
        `${label} failed: ${retryable}, ${spent ? "out of attempts" : "out of retry budget"}`,
      );
      throw new Error(`Failed to fetch ${label}`);
    }

    console.warn(`${label}: ${retryable}, retrying in ${wait}ms`);
    await sleep(wait);
  }
}

/**
 * `&locale=xx` for every request. Payload is configured with
 * `fallback: true` and `defaultLocale: 'hr'`, so a field the office hasn't
 * translated yet for `locale` comes back as its Croatian value rather than
 * blank — no explicit `fallback-locale` param needed.
 */
function withLocale(path: string, locale: Locale): string {
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}locale=${locale}`;
}

/** `GET /api/globals/<slug>` */
export async function getGlobal<T>(
  slug: string,
  locale: Locale,
  { depth = 3, revalidate }: { depth?: number; revalidate?: number } = {},
): Promise<T> {
  return cmsFetch<T>(
    withLocale(`/api/globals/${slug}?depth=${depth}`, locale),
    {
      label: `global ${slug}`,
      revalidate,
      tags: [cmsTag(slug), ...depthTags(depth)],
    },
  );
}

/** `GET /api/<slug>` — returns `docs`. */
export async function getCollection<T>(
  slug: string,
  locale: Locale,
  {
    depth = 2,
    limit = 1000,
    revalidate,
  }: { depth?: number; limit?: number; revalidate?: number } = {},
): Promise<T[]> {
  const data = await cmsFetch<PaginatedDocs<T>>(
    withLocale(`/api/${slug}?limit=${limit}&depth=${depth}`, locale),
    {
      label: `collection ${slug}`,
      revalidate,
      tags: [cmsTag(slug), ...depthTags(depth)],
    },
  );
  return data.docs ?? [];
}

/* --------------------------------------------------------------- globals */

export async function getSettings(locale: Locale): Promise<SettingsType> {
  return getGlobal<SettingsType>("settings", locale, { depth: 1 });
}

export async function getSchedule(locale: Locale): Promise<ScheduleType> {
  return getGlobal<ScheduleType>("schedule", locale, { depth: 0 });
}

export async function getHomePage(locale: Locale): Promise<HomePageType> {
  return getGlobal<HomePageType>("home-page", locale, { depth: 1 });
}

export async function getSchedulePage(
  locale: Locale,
): Promise<SchedulePageType> {
  return getGlobal<SchedulePageType>("schedule-page", locale, { depth: 1 });
}

export async function getPrivacyPage(locale: Locale): Promise<PrivacyPageType> {
  return getGlobal<PrivacyPageType>("privacy-page", locale, { depth: 0 });
}

export async function getNewsPage(locale: Locale): Promise<NewsPageType> {
  return getGlobal<NewsPageType>("news-page", locale, { depth: 1 });
}

export async function getAboutPage(locale: Locale): Promise<AboutPageType> {
  return getGlobal<AboutPageType>("about-page", locale, { depth: 1 });
}

export async function getContactPage(locale: Locale): Promise<ContactPageType> {
  return getGlobal<ContactPageType>("contact-page", locale, { depth: 1 });
}

/* ----------------------------------------------------------- collections */

/** Published news, newest first — the same ordering as the archive. */
export async function getNews(
  locale: Locale,
  { limit = 100 }: { limit?: number } = {},
): Promise<NewsType[]> {
  const data = await cmsFetch<PaginatedDocs<NewsType>>(
    withLocale(
      `/api/news?limit=${limit}&depth=2&sort=-publishedAt&where[_status][equals]=published`,
      locale,
    ),
    { label: "news", tags: [cmsTag("news"), cmsTag("news-categories"), ...depthTags(2)] },
  );
  return data.docs ?? [];
}

/**
 * The path a page of published news lives at.
 *
 * Exported as a string rather than hidden inside a fetch so the archive can
 * request the next page straight from the browser: the CMS origin is public
 * (`NEXT_PUBLIC_CMS_URL`) and already on the CORS allowlist, so paging needs no
 * route of our own standing between the two.
 */
export function newsPagePath(
  locale: Locale,
  { page = 1, limit = 9 }: { page?: number; limit?: number } = {},
): string {
  return `${CMS_URL}${withLocale(
    `/api/news?limit=${limit}&page=${page}&depth=2&sort=-publishedAt&where[_status][equals]=published`,
    locale,
  )}`;
}

/** One page of published news, newest first, with the paging flags. */
export async function getNewsPaginated(
  locale: Locale,
  { page = 1, limit = 9 }: { page?: number; limit?: number } = {},
): Promise<PaginatedDocs<NewsType>> {
  return cmsFetch<PaginatedDocs<NewsType>>(
    newsPagePath(locale, { page, limit }).replace(CMS_URL, ""),
    { label: "news page", tags: [cmsTag("news"), cmsTag("news-categories"), ...depthTags(2)] },
  );
}

export async function getNewsBySlug(
  slug: string,
  locale: Locale,
): Promise<NewsType | null> {
  const data = await cmsFetch<PaginatedDocs<NewsType>>(
    withLocale(
      `/api/news?where[slug][equals]=${encodeURIComponent(
        slug,
      )}&where[_status][equals]=published&depth=2&limit=1`,
      locale,
    ),
    { label: "news by slug", tags: [cmsTag("news"), cmsTag("news-categories"), ...depthTags(2)] },
  );
  return data.docs?.[0] ?? null;
}

export async function getUsefulLinks(
  locale: Locale,
): Promise<UsefulLinkType[]> {
  return getCollection<UsefulLinkType>("useful-links", locale, {
    depth: 0,
    limit: 100,
  });
}
