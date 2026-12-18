"use client";

import { motion, useInView, useReducedMotion } from "framer-motion";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { Reveal } from "@/components/ui/Reveal";
import { SmartLink } from "@/components/ui/SmartLink";
import type { Dictionary } from "@/lib/i18n/dictionaries";
import { DURATION, EASE_PARISH, EASE_PARISH_IN_OUT } from "@/lib/motion";
import { PARISH_MAP } from "@/lib/parish-map-data";
import { ROUTES } from "@/lib/routes";
import { animateScrollTo } from "@/lib/scroll";

/**
 * The parish territory, drawn as a self-contained SVG.
 *
 * Deliberately not a tile map: the geometry is baked into
 * `lib/parish-map-data.ts` (see `scripts/build-parish-map.py`), so the map
 * makes no third-party request — unlike the Google map on the contact page,
 * nothing here reaches another company's servers — and costs nothing but a few
 * KB of path data.
 *
 * On first view it draws itself — the boundary traces round, the streets
 * follow one after another, then the church pin drops in. A street lights up
 * with its name when hovered or tapped, on the map or in the list.
 *
 * Zoom and pan: the +/− buttons, drag (once zoomed in), two-finger pinch, and a
 * trackpad pinch or Ctrl/⌘ + wheel. A plain wheel or a one-finger swipe on an
 * un-zoomed map still scrolls the page, so the map never traps the visitor.
 *
 * Everything that should keep its on-screen size — line widths, the pin, the
 * name tag — is sized from `unit` (viewBox units per CSS pixel) and the zoom,
 * so it stays legible on a phone and does not balloon when zoomed.
 *
 * The draw-in uses `pathLength`, which `MotionConfig` in the layout does not
 * cut for reduced motion, so that case is checked here and the map is simply
 * shown finished.
 */

const MIN_K = 1;
const MAX_K = 6;
const STEP = 1.6;
/** Pointer travel (CSS px) below which a press counts as a tap, not a drag. */
const TAP_SLOP = 6;

type View = { k: number; x: number; y: number };
const HOME: View = { k: 1, x: 0, y: 0 };

export function ParishMap({ dict }: { dict: Dictionary }) {
  const a = dict.about;
  const svgRef = useRef<SVGSVGElement>(null);
  const inView = useInView(svgRef, { once: true, margin: "-120px" });
  const [active, setActive] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const reduced = Boolean(useReducedMotion());

  const [w, h] = PARISH_MAP.viewBox;
  const [cx, cy] = PARISH_MAP.church;
  const shown = reduced || inView;
  const focus = active ?? pinned;

  /* ------------------------------------------------------------ view */

  const [view, setView] = useState<View>(HOME);
  const [gesturing, setGesturing] = useState(false);
  const [unit, setUnit] = useState(1);
  /** The viewBox x-range actually on screen — narrower than `w` on phones (`slice`). */
  const [visibleX, setVisibleX] = useState<[number, number]>([0, w]);

  const clampView = useCallback(
    (v: View): View => {
      const k = Math.min(MAX_K, Math.max(MIN_K, v.k));
      return {
        k,
        x: Math.min(0, Math.max(w * (1 - k), v.x)),
        y: Math.min(0, Math.max(h * (1 - k), v.y)),
      };
    },
    [w, h],
  );

  /** The SVG's on-screen scale and letterbox offset (it uses `slice`). */
  const geometry = useCallback(() => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || !rect.width) return null;
    const s = Math.max(rect.width / w, rect.height / h);
    return { rect, s, ox: (rect.width - w * s) / 2, oy: (rect.height - h * s) / 2 };
  }, [w, h]);

  const toViewBox = useCallback(
    (clientX: number, clientY: number) => {
      const g = geometry();
      if (!g) return { x: w / 2, y: h / 2 };
      return { x: (clientX - g.rect.left - g.ox) / g.s, y: (clientY - g.rect.top - g.oy) / g.s };
    },
    [geometry, w, h],
  );

  /** Zoom by `factor`, keeping the viewBox point (px, py) where it is. */
  const zoomAt = useCallback(
    (factor: number, px: number, py: number) => {
      setView((v) => {
        const k = Math.min(MAX_K, Math.max(MIN_K, v.k * factor));
        const r = k / v.k;
        return clampView({ k, x: px - (px - v.x) * r, y: py - (py - v.y) * r });
      });
    },
    [clampView],
  );

  // Track viewBox units per CSS pixel, for screen-constant sizes.
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const update = () => {
      const g = geometry();
      if (!g) return;
      setUnit(1 / g.s);
      setVisibleX([-g.ox / g.s, w + g.ox / g.s]);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [geometry, w]);

  // Trackpad pinch arrives as a ctrl+wheel; so does Ctrl/⌘ + mouse wheel.
  // Needs a non-passive listener to stop the browser zooming the page.
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const p = toViewBox(e.clientX, e.clientY);
      zoomAt(Math.exp(-e.deltaY * 0.01), p.x, p.y);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [toViewBox, zoomAt]);

  /* -------------------------------------------------------- pointers */

  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{
    start: View;
    startX: number;
    startY: number;
    moved: boolean;
    pinch?: { dist: number; mid: { x: number; y: number } };
    street: string | null;
  } | null>(null);

  function pinchState() {
    const [p1, p2] = [...pointers.current.values()];
    return {
      dist: Math.hypot(p2.x - p1.x, p2.y - p1.y),
      mid: toViewBox((p1.x + p2.x) / 2, (p1.y + p2.y) / 2),
    };
  }

  function onPointerDown(e: ReactPointerEvent<SVGSVGElement>) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const street =
      (e.target as Element).closest?.("[data-street]")?.getAttribute("data-street") ?? null;

    if (pointers.current.size === 1) {
      gesture.current = { start: view, startX: e.clientX, startY: e.clientY, moved: false, street };
    } else if (pointers.current.size === 2 && gesture.current) {
      gesture.current = { ...gesture.current, start: view, moved: true, pinch: pinchState() };
    }
    if (view.k > 1 || pointers.current.size === 2) {
      e.currentTarget.setPointerCapture(e.pointerId);
    }
  }

  function onPointerMove(e: ReactPointerEvent<SVGSVGElement>) {
    if (!pointers.current.has(e.pointerId) || !gesture.current) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    const geo = geometry();
    if (!geo) return;

    if (g.pinch && pointers.current.size === 2) {
      const now = pinchState();
      const k = Math.min(MAX_K, Math.max(MIN_K, g.start.k * (now.dist / g.pinch.dist)));
      const r = k / g.start.k;
      // Keep the content under the starting midpoint under the moving one.
      setGesturing(true);
      setView(
        clampView({
          k,
          x: now.mid.x - (g.pinch.mid.x - g.start.x) * r,
          y: now.mid.y - (g.pinch.mid.y - g.start.y) * r,
        }),
      );
      return;
    }

    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (!g.moved && Math.hypot(dx, dy) < TAP_SLOP) return;
    g.moved = true;
    if (g.start.k <= 1) return; // nothing to pan; let the page scroll
    setGesturing(true);
    setView(clampView({ k: g.start.k, x: g.start.x + dx / geo.s, y: g.start.y + dy / geo.s }));
  }

  function onPointerUp(e: ReactPointerEvent<SVGSVGElement>) {
    const g = gesture.current;
    pointers.current.delete(e.pointerId);
    if (pointers.current.size === 0) {
      if (g && !g.moved) {
        // A tap: a street toggles its tag, empty map clears it.
        setPinned((p) => (g.street && p !== g.street ? g.street : null));
      }
      gesture.current = null;
      setGesturing(false);
    } else if (g) {
      // One finger lifted mid-pinch: carry on as a pan from here.
      const [rest] = [...pointers.current.values()];
      gesture.current = { start: view, startX: rest.x, startY: rest.y, moved: true, street: null };
    }
  }

  /**
   * A street picked in the list: on a phone the list sits under the map, so
   * bring the map back into view; zoomed in, also pan the street to the centre.
   */
  function selectFromList(name: string) {
    const turningOn = pinned !== name;
    setPinned(turningOn ? name : null);
    if (!turningOn) return;
    const s = PARISH_MAP.streets.find((x) => x.name === name);
    if (s && view.k > 1) {
      setView(clampView({ k: view.k, x: w / 2 - view.k * s.anchor[0], y: h / 2 - view.k * s.anchor[1] }));
    }
    // The site's own scroller, not `scrollIntoView` — see `lib/scroll`.
    const rect = svgRef.current?.getBoundingClientRect();
    if (rect && (rect.top < 0 || rect.bottom > window.innerHeight)) {
      const top = window.scrollY + rect.top - Math.max(80, (window.innerHeight - rect.height) / 2);
      if (reduced) window.scrollTo({ top, behavior: "instant" });
      else animateScrollTo(top);
    }
  }

  /* ---------------------------------------------------------- render */

  const streets = a.parishStreets.map((entry) => ({
    ...entry,
    geometry: PARISH_MAP.streets.find((s) => s.name === entry.name),
  }));

  const draw = (delay: number, duration = 1.1) =>
    reduced
      ? { duration: 0 }
      : { pathLength: { duration, delay, ease: EASE_PARISH_IN_OUT }, opacity: { duration: 0.2, delay } };

  /** A street that is not in focus steps back, so the one in focus reads clearly. */
  const fade = (focused: string | null, name: string) => ({
    opacity: focused !== null && focused !== name ? 0.28 : 1,
    transition: `opacity ${DURATION.hover}s`,
  });

  const { k } = view;
  // Lines grow a little with zoom (so it feels like zooming) but far less than
  // the map does; and never fall below a readable width on a narrow screen.
  const px = Math.max(1, unit * 0.75);
  const line = (base: number) => (base * px) / Math.pow(k, 0.7);
  const moveTransition = gesturing || reduced ? "none" : `transform ${DURATION.move}s cubic-bezier(0.22, 1, 0.36, 1)`;
  const toScreen = (p: [number, number]) => [k * p[0] + view.x, k * p[1] + view.y] as const;

  const [pinX, pinY] = toScreen([cx, cy]);
  const focusStreet = focus ? PARISH_MAP.streets.find((s) => s.name === focus) : null;

  const zoomButton = (factor: number) => () => zoomAt(factor, -view.x / k + w / (2 * k), -view.y / k + h / (2 * k));

  return (
    <section className="py-16 lg:py-24">
      <div className="shell">
        <Reveal className="max-w-2xl">
          <p className="eyebrow">{a.mapEyebrow}</p>
          <h2 className="mt-5 text-[1.9rem] leading-[1.18] text-ink-900 sm:text-[2.3rem]">
            {a.mapTitle}
          </h2>
          <p className="mt-4 text-[1rem] leading-relaxed text-ink-500">{a.mapIntro}</p>
        </Reveal>

        <div className="mt-10 grid items-start gap-8 lg:mt-14 lg:grid-cols-12 lg:gap-10">
          <div className="lg:col-span-8">
            <Reveal className="relative overflow-hidden bg-stone-100 ring-1 ring-stone-200">
              <svg
                ref={svgRef}
                viewBox={`0 0 ${w} ${h}`}
                preserveAspectRatio="xMidYMid slice"
                role="img"
                aria-label={a.mapAriaLabel}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                className={`block aspect-5/4 h-auto w-full select-none sm:aspect-1000/590 ${
                  k > 1 ? (gesturing ? "cursor-grabbing" : "cursor-grab") : ""
                }`}
                // Un-zoomed, a vertical swipe belongs to the page; zoomed, all to the map.
                style={{ touchAction: k > 1 ? "none" : "pan-y" }}
              >
                <defs>
                  <radialGradient id="pm-glow" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="var(--color-brass-300)" stopOpacity="0.55" />
                    <stop offset="100%" stopColor="var(--color-brass-300)" stopOpacity="0" />
                  </radialGradient>
                  <pattern id="pm-hatch" width="9" height="9" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                    <line x1="0" y1="0" x2="0" y2="9" stroke="var(--color-brass-500)" strokeOpacity="0.14" strokeWidth="3" />
                  </pattern>
                  {/* Soft fade at the frame edges, so the city runs off rather than stops. */}
                  <radialGradient id="pm-vignette-g" cx="50%" cy="50%" r="70%">
                    <stop offset="60%" stopColor="#fff" />
                    <stop offset="100%" stopColor="#000" />
                  </radialGradient>
                  <mask id="pm-vignette">
                    <rect width={w} height={h} fill="url(#pm-vignette-g)" />
                  </mask>
                </defs>

                <g mask="url(#pm-vignette)">
                  <g
                    style={{
                      transform: `translate(${view.x}px, ${view.y}px) scale(${k})`,
                      transformOrigin: "0 0",
                      transition: moveTransition,
                    }}
                  >
                    {/* City context */}
                    <g fill="none" strokeLinecap="round" strokeLinejoin="round">
                      <g stroke="var(--color-stone-300)" strokeOpacity="0.7" strokeWidth={line(1.4)}>
                        {PARISH_MAP.roads.minor.map((d, i) => (
                          <path key={i} d={d} />
                        ))}
                      </g>
                      <g stroke="var(--color-stone-300)" strokeWidth={line(3.2)}>
                        {PARISH_MAP.roads.mid.map((d, i) => (
                          <path key={i} d={d} />
                        ))}
                      </g>
                      <g stroke="var(--color-stone-300)" strokeWidth={line(5)}>
                        {PARISH_MAP.roads.major.map((d, i) => (
                          <path key={i} d={d} />
                        ))}
                      </g>
                      <g
                        stroke="var(--color-ink-400)"
                        strokeOpacity="0.35"
                        strokeWidth={line(1.6)}
                        strokeDasharray={`${line(5)} ${line(5)}`}
                      >
                        {PARISH_MAP.rail.map((d, i) => (
                          <path key={i} d={d} />
                        ))}
                      </g>
                    </g>

                    {/* Parish boundary: fill fades in once its outline has traced round. */}
                    <motion.path
                      d={PARISH_MAP.boundary}
                      fill="url(#pm-hatch)"
                      initial={{ opacity: 0 }}
                      animate={shown ? { opacity: 1 } : undefined}
                      transition={reduced ? { duration: 0 } : { duration: 0.9, delay: 1.2, ease: EASE_PARISH }}
                    />
                    <motion.path
                      d={PARISH_MAP.boundary}
                      fill="var(--color-brass-300)"
                      initial={{ opacity: 0 }}
                      animate={shown ? { opacity: 0.12 } : undefined}
                      transition={reduced ? { duration: 0 } : { duration: 0.9, delay: 1.2, ease: EASE_PARISH }}
                    />
                    <motion.path
                      d={PARISH_MAP.boundary}
                      fill="none"
                      stroke="var(--color-brass-500)"
                      strokeWidth={line(2.4)}
                      strokeLinecap="round"
                      initial={{ pathLength: reduced ? 1 : 0, opacity: reduced ? 1 : 0 }}
                      animate={shown ? { pathLength: 1, opacity: 1 } : undefined}
                      transition={draw(0.1, 1.6)}
                    />
                    {/* A slow dash crawling along the outline once it is drawn. */}
                    {shown && !reduced ? (
                      <path
                        d={PARISH_MAP.boundary}
                        fill="none"
                        stroke="var(--color-stone-50)"
                        strokeWidth={line(2.6)}
                        strokeDasharray="2 14"
                        className="parish-map-march"
                      />
                    ) : null}

                    {/* The parish streets.
                      *
                      * Three passes over the whole set — every halo, then
                      * every line, then the hit areas — rather than halo and
                      * line per street. Painted street by street, the pale
                      * halo of whichever street was drawn later cut a notch
                      * out of the line drawn before it, at every junction and
                      * every crossing. Laying all the halos down first means
                      * no street can erase another.
                      */}
                    <g fill="none" strokeLinecap="round" strokeLinejoin="round">
                      <g pointerEvents="none">
                        {streets.map((street, i) => (
                          <g key={street.name} style={fade(focus, street.name)}>
                            {street.geometry?.d.map((d, j) => (
                              <motion.path
                                key={j}
                                d={d}
                                stroke="var(--color-stone-50)"
                                strokeWidth={line(focus === street.name ? 13 : 9)}
                                initial={{ pathLength: reduced ? 1 : 0, opacity: reduced ? 1 : 0 }}
                                animate={shown ? { pathLength: 1, opacity: 1 } : undefined}
                                transition={draw(0.6 + i * 0.12, 0.9)}
                              />
                            ))}
                          </g>
                        ))}
                      </g>

                      <g pointerEvents="none">
                        {streets.map((street, i) => {
                          const lit = focus === street.name;
                          return (
                            <g key={street.name} style={fade(focus, street.name)}>
                              {street.geometry?.d.map((d, j) => (
                                <motion.path
                                  key={j}
                                  d={d}
                                  stroke={lit ? "var(--color-brass-500)" : "var(--color-sea-800)"}
                                  strokeWidth={line(lit ? 7 : 4.5)}
                                  style={{ transition: `stroke ${DURATION.hover}s, stroke-width ${DURATION.hover}s` }}
                                  initial={{ pathLength: reduced ? 1 : 0, opacity: reduced ? 1 : 0 }}
                                  animate={shown ? { pathLength: 1, opacity: 1 } : undefined}
                                  transition={draw(0.6 + i * 0.12, 0.9)}
                                />
                              ))}
                            </g>
                          );
                        })}
                      </g>

                      {/* Wide invisible hit areas: a finger needs more than a line. */}
                      <g>
                        {streets.map((street) => (
                          <g
                            key={street.name}
                            data-street={street.name}
                            className="cursor-pointer"
                            onPointerEnter={(e) => e.pointerType === "mouse" && setActive(street.name)}
                            onPointerLeave={(e) => e.pointerType === "mouse" && setActive(null)}
                          >
                            {street.geometry?.d.map((d, j) => (
                              <path
                                key={j}
                                d={d}
                                stroke="transparent"
                                strokeWidth={(26 * unit) / k}
                                pointerEvents="stroke"
                              />
                            ))}
                          </g>
                        ))}
                      </g>
                    </g>
                  </g>
                </g>

                {/* Church pin — outside the zoom group, so it keeps its size. */}
                <g
                  pointerEvents="none"
                  style={{
                    transform: `translate(${pinX}px, ${pinY}px) scale(${px})`,
                    transition: moveTransition,
                  }}
                >
                  <motion.g
                    initial={{ opacity: 0, y: reduced ? 0 : -24 }}
                    animate={shown ? { opacity: 1, y: 0 } : undefined}
                    transition={reduced ? { duration: 0 } : { duration: 0.7, delay: 2.1, ease: EASE_PARISH }}
                  >
                    {!reduced ? <circle r="16" fill="url(#pm-glow)" className="parish-map-pulse" /> : null}
                    <circle r="34" fill="url(#pm-glow)" />
                    <circle r="15" fill="var(--color-brass-500)" stroke="var(--color-stone-50)" strokeWidth="3" />
                    <path d="M0 -8V8M-5.5 -3H5.5" stroke="var(--color-stone-50)" strokeWidth="2.4" strokeLinecap="round" />
                  </motion.g>
                </g>

                {/* Name tag for the lit street */}
                {focusStreet ? (
                  <StreetTag
                    key={focusStreet.name}
                    name={focusStreet.name}
                    at={toScreen(focusStreet.anchor)}
                    unit={unit}
                    visibleX={visibleX}
                    transition={moveTransition}
                  />
                ) : null}
              </svg>

              {/* Zoom controls */}
              <div className="absolute top-3 right-3 flex flex-col overflow-hidden rounded-xl bg-stone-50/90 shadow-[0_6px_20px_-8px_rgba(16,29,38,0.35)] ring-1 ring-stone-200 backdrop-blur-sm">
                <MapButton label={a.mapZoomIn} onClick={zoomButton(STEP)} disabled={k >= MAX_K}>
                  <path d="M12 6v12M6 12h12" />
                </MapButton>
                <span aria-hidden="true" className="mx-2 h-px bg-stone-200" />
                <MapButton label={a.mapZoomOut} onClick={zoomButton(1 / STEP)} disabled={k <= MIN_K}>
                  <path d="M6 12h12" />
                </MapButton>
              </div>
              <motion.div
                className="absolute top-3 left-3"
                initial={false}
                animate={k > 1.01 ? { opacity: 1, scale: 1 } : { opacity: 0, scale: 0.9 }}
                transition={{ duration: DURATION.hover, ease: EASE_PARISH }}
                style={{ pointerEvents: k > 1.01 ? "auto" : "none" }}
              >
                <button
                  type="button"
                  onClick={() => setView(HOME)}
                  tabIndex={k > 1.01 ? 0 : -1}
                  className="press inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-stone-50/90 px-3.5 py-2 text-[0.7rem] font-semibold tracking-[0.12em] text-ink-700 uppercase shadow-[0_6px_20px_-8px_rgba(16,29,38,0.35)] ring-1 ring-stone-200 backdrop-blur-sm transition-colors hover:text-brass-600"
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <path d="M4 12a8 8 0 1 0 2.3-5.6M4 4v4h4" />
                  </svg>
                  {a.mapZoomReset}
                </button>
              </motion.div>

              {/* Legend + attribution */}
              <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-stone-200 bg-stone-50/80 px-5 py-3 text-[0.72rem] text-ink-400 backdrop-blur-sm">
                <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5">
                  <span className="inline-flex items-center gap-2">
                    <span aria-hidden="true" className="inline-block h-2.5 w-2.5 rounded-full bg-brass-500 ring-2 ring-brass-100" />
                    {a.mapChurch}
                  </span>
                  <span className="inline-flex items-center gap-2">
                    <span aria-hidden="true" className="inline-block h-0.75 w-5 rounded-full bg-sea-800" />
                    {a.mapEyebrow}
                  </span>
                  <span className="hidden text-ink-400/80 md:inline">{a.mapHint}</span>
                </div>
                <a
                  href="https://www.openstreetmap.org/copyright"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="transition-colors hover:text-brass-600"
                >
                  {a.mapAttribution}
                </a>
              </div>
            </Reveal>

            <p className="mt-5 text-[0.9rem] text-ink-500">
              <SmartLink
                href={ROUTES.contact}
                className="text-sea-800 underline underline-offset-2 transition-colors hover:text-brass-600"
              >
                {a.mapNote}
              </SmartLink>
            </p>
          </div>

          {/* The street list */}
          <Reveal delay={0.1} className="lg:col-span-4">
            <h3 className="text-[0.68rem] font-semibold uppercase tracking-[0.18em] text-ink-400">
              {a.mapStreetsLabel}
            </h3>
            <ul className="mt-4 divide-y divide-stone-200 border-y border-stone-200" onMouseLeave={() => setActive(null)}>
              {streets.map((street, i) => {
                const lit = focus === street.name;
                return (
                  <motion.li
                    key={street.name}
                    initial={{ opacity: 0, x: reduced ? 0 : 12 }}
                    whileInView={{ opacity: 1, x: 0 }}
                    viewport={{ once: true }}
                    transition={{ duration: DURATION.move, delay: reduced ? 0 : 0.15 + i * 0.05, ease: EASE_PARISH }}
                  >
                    <button
                      type="button"
                      aria-pressed={pinned === street.name}
                      onMouseEnter={() => setActive(street.name)}
                      onFocus={() => setActive(street.name)}
                      onBlur={() => setActive(null)}
                      onClick={() => selectFromList(street.name)}
                      className={`group flex w-full cursor-pointer items-baseline gap-3 py-3 text-left transition-colors ${
                        lit ? "text-ink-900" : "text-ink-700"
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`relative -top-px inline-block h-2 w-2 shrink-0 rounded-full transition-all ${
                          lit ? "scale-125 bg-brass-500" : "bg-sea-800/70 group-hover:bg-brass-500"
                        }`}
                      />
                      <span className="flex-1">
                        <span className="block text-[0.98rem] font-medium">{street.name}</span>
                        <span className="block text-[0.8rem] text-ink-400">{street.range}</span>
                      </span>
                    </button>
                  </motion.li>
                );
              })}
            </ul>
          </Reveal>
        </div>
      </div>
    </section>
  );
}

/** The dark pill naming a street, sized in screen pixels via `unit`. */
function StreetTag({
  name,
  at,
  unit,
  visibleX,
  transition,
}: {
  name: string;
  at: readonly [number, number];
  unit: number;
  visibleX: [number, number];
  transition: string;
}) {
  const s = Math.max(0.9, unit);
  const halfW = (name.length * 4.6 + 14) * s;
  const x = Math.min(Math.max(at[0], visibleX[0] + halfW + 8 * s), visibleX[1] - halfW - 8 * s);
  const y = Math.max(at[1], 52 * s);

  return (
    <g pointerEvents="none" style={{ transform: `translate(${x}px, ${y}px) scale(${s})`, transition }}>
      <motion.g
        initial={{ opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: DURATION.hover, ease: EASE_PARISH }}
      >
        <rect
          x={-(name.length * 4.6 + 14)}
          y={-44}
          width={(name.length * 4.6 + 14) * 2}
          height={28}
          rx={14}
          fill="var(--color-ink-900)"
        />
        <path d="M-6 -16.5L0 -10L6 -16.5Z" fill="var(--color-ink-900)" />
        <text y={-25} textAnchor="middle" fontSize="14" fontWeight="600" fill="var(--color-stone-50)" style={{ letterSpacing: "0.02em" }}>
          {name}
        </text>
      </motion.g>
    </g>
  );
}

function MapButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className="press flex h-10 w-10 cursor-pointer items-center justify-center text-ink-700 transition-colors hover:bg-stone-100 hover:text-brass-600 disabled:cursor-default disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-ink-700"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" className="h-4.5 w-4.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        {children}
      </svg>
    </button>
  );
}
