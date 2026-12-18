import { SmartLink } from "@/components/ui/SmartLink";
import { ROUTES } from "@/lib/routes";

/**
 * The Google map on the contact page.
 *
 * It used to sit behind a click-to-load placeholder. That placeholder was the
 * first thing a visitor met under "Kako do nas" — a grey box the size of the
 * map, asking a question most people have no way to weigh — so the map now
 * renders with the page, like any other embed.
 *
 * What that means for the visitor is unchanged and still true: the moment the
 * iframe renders, Google is asked for the tiles, receives the visitor's IP
 * address and may set its own cookies. Because it is no longer their choice to
 * make, the privacy notice says so plainly and a one-line note under the map
 * names Google and links to that notice.
 *
 * `loading="lazy"` keeps the request from going out until the map is near the
 * viewport — a smaller point than consent, but it means someone who never
 * scrolls that far never reaches Google.
 */
export function MapEmbed({
  src,
  title,
  notice,
  privacyLabel,
}: {
  src: string;
  title: string;
  notice: string;
  privacyLabel: string;
}) {
  return (
    <>
      <div className="mt-5 aspect-4/3 w-full overflow-hidden bg-stone-200 ring-1 ring-stone-200 lg:aspect-auto lg:min-h-64 lg:flex-1">
        <iframe
          src={src}
          title={title}
          loading="lazy"
          referrerPolicy="no-referrer-when-downgrade"
          className="h-full w-full border-0"
        />
      </div>

      <p className="mt-3 text-[0.78rem] leading-relaxed text-ink-400">
        {notice}{" "}
        <SmartLink
          href={ROUTES.privacy}
          className="underline underline-offset-2 transition-colors hover:text-brass-600"
        >
          {privacyLabel}
        </SmartLink>
      </p>
    </>
  );
}
