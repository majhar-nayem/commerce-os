// Draws a length of cloth: its pattern, the grain of the weave, soft folds, and the fringe at its end.
import { useId, type ReactNode } from "react";
import type { Pattern, Swatch } from "@/lib/cloth";

interface Tile {
  w: number;
  h: number;
  turn?: number;
  draw: ReactNode;
}
type Draw = (ground: string, second: string, accent: string) => Tile;

const TILES: Record<Pattern, Draw> = {
  gamcha: (_, a, b) => ({
    w: 40,
    h: 40,
    draw: (
      <>
        <path d="M0 6h40M0 11h40M0 16h40M6 0v40M11 0v40M16 0v40" stroke={a} strokeWidth="2.6" opacity=".62" />
        <path d="M0 31h40M31 0v40" stroke={b} strokeWidth="5" opacity=".6" />
      </>
    ),
  }),
  check: (_, a, b) => ({
    w: 18,
    h: 18,
    draw: (
      <>
        <path d="M0 4h18M4 0v18" stroke={a} strokeWidth="1.2" opacity=".7" />
        <path d="M0 13h18M13 0v18" stroke={b} strokeWidth="4" opacity=".4" />
      </>
    ),
  }),
  stripe: (_, a, b) => ({
    w: 40,
    h: 44,
    draw: (
      <>
        <path d="M0 10h40" stroke={a} strokeWidth="7" />
        <path d="M0 19h40M0 23h40" stroke={a} strokeWidth="1.4" />
        <path d="M0 33h40" stroke={b} strokeWidth="2.6" />
      </>
    ),
  }),
  border: (_, a, b) => ({
    w: 120,
    h: 12,
    draw: (
      <>
        <path d="M84 0h28v12H84z" fill={a} />
        <path d="M80 0v12M116 0v12" stroke={a} strokeWidth="2" />
        <path d="M88 12l5-6-5-6M108 12l-5-6 5-6" fill="none" stroke={b} strokeWidth="1.4" />
        <circle cx="98" cy="6" r="2" fill={b} />
      </>
    ),
  }),
  temple: (_, a, b) => ({
    w: 20,
    h: 52,
    draw: (
      <>
        <path d="M0 26L10 4l10 22z" fill={a} />
        <path d="M5 26l5-12 5 12z" fill={b} />
        <path d="M0 29h20" stroke={b} strokeWidth="2" />
        <path d="M0 34h20" stroke={a} strokeWidth="3" />
      </>
    ),
  }),
  jamdani: (_, a, b) => ({
    w: 30,
    h: 36,
    draw: (
      <>
        <path d="M15 4l5 7-5 7-5-7zM5 11l4-3v6zM25 11l-4-3v6zM15 18v6" fill={a} stroke={a} strokeWidth="1" />
        <circle cx="15" cy="11" r="1.8" fill={b} />
        <path d="M0 26l3 4-3 4M30 26l-3 4 3 4" fill={a} />
        <circle cx="7" cy="30" r=".9" fill={b} />
        <circle cx="23" cy="30" r=".9" fill={b} />
      </>
    ),
  }),
  kantha: (_, a, b) => ({
    w: 60,
    h: 60,
    draw: (
      <>
        <path d="M0 3h60M0 9h60M0 15h60M0 45h60M0 51h60M0 57h60" stroke={b} strokeWidth=".8" strokeDasharray="4 3" opacity=".5" />
        {[0, 45, 90, 135, 180, 225, 270, 315].map((d) => (
          <path key={d} d="M30 30c-5-6-5-13 0-19 5 6 5 13 0 19z" transform={`rotate(${String(d)} 30 30)`} fill="none" stroke={d % 90 === 0 ? a : b} strokeWidth="1.5" strokeDasharray="3 1.6" />
        ))}
        <circle cx="30" cy="30" r="3" fill={a} />
      </>
    ),
  }),
  block: (_, a, b) => ({
    w: 30,
    h: 30,
    draw: (
      <>
        {[0, 60, 120, 180, 240, 300].map((d) => (
          <ellipse key={d} cx="15" cy="8.5" rx="2.6" ry="4.6" transform={`rotate(${String(d)} 15 15)`} fill={a} />
        ))}
        <circle cx="15" cy="15" r="2" fill={b} />
        <path d="M0 0l4 0-4 4zM30 0v4l-4-4zM0 30v-4l4 4zM30 30h-4l4-4z" fill={b} />
      </>
    ),
  }),
  slub: (_, a, b) => ({
    w: 60,
    h: 34,
    draw: (
      <>
        <path d="M0 3h22M30 7h30M8 13h34M0 19h14M26 23h34M4 29h26" stroke={a} strokeWidth="1.7" strokeLinecap="round" />
        <path d="M38 17h12M14 25h7" stroke={b} strokeWidth="1" strokeLinecap="round" opacity=".6" />
      </>
    ),
  }),
  jute: (_, a, b) => ({
    w: 12,
    h: 12,
    draw: (
      <>
        <path d="M0 1.5h6M0 4.5h6M6 7.5h6M6 10.5h6" stroke={a} strokeWidth="1.9" />
        <path d="M7.5 0v6M10.5 0v6M1.5 6v6M4.5 6v6" stroke={b} strokeWidth="1.3" opacity=".45" />
      </>
    ),
  }),
  plait: (_, a, b) => ({
    w: 16,
    h: 16,
    turn: 45,
    draw: (
      <>
        <path d="M0 2h8M0 6h8M8 10h8M8 14h8" stroke={a} strokeWidth="2.2" />
        <path d="M10 0v8M14 0v8M2 8v8M6 8v8" stroke={b} strokeWidth=".9" opacity=".6" />
      </>
    ),
  }),
};

const FRINGE = Array.from({ length: 24 }, (_, i) => `M${String(2.5 + i * 5)} 148l${i % 2 === 0 ? "-1" : "1"} ${String(8 + ((i * 7) % 4))}`).join("");

/** `alt` is what a reader hears; without it the drawing is decoration. */
export function Cloth({ swatch, alt, flat = false }: { swatch: Swatch; alt?: string; flat?: boolean }) {
  const id = useId().replaceAll(/[^a-zA-Z0-9_-]/g, "");
  const [ground, second, accent] = swatch.colours;
  const t = TILES[swatch.pattern](ground, second, accent);
  return (
    <svg className="cloth" viewBox={flat ? "20 20 60 60" : "0 0 120 160"} preserveAspectRatio="xMidYMid slice" {...(alt === undefined ? { "aria-hidden": true } : { role: "img", "aria-label": alt })}>
      <defs>
        <pattern id={`${id}p`} width={t.w} height={t.h} patternUnits="userSpaceOnUse" {...(t.turn === undefined ? {} : { patternTransform: `rotate(${String(t.turn)})` })}>
          {t.draw}
        </pattern>
        <pattern id={`${id}g`} width="1.6" height="1.6" patternUnits="userSpaceOnUse">
          <path d="M0 .4h.8M.8 1.2h.8" stroke="#000" strokeWidth=".5" opacity=".13" />
          <path d="M0 1.2h.8M.8 .4h.8" stroke="#fff" strokeWidth=".5" opacity=".13" />
        </pattern>
        <linearGradient id={`${id}f`}>
          <stop offset="0" stopColor="#000" stopOpacity=".2" />
          <stop offset=".14" stopColor="#fff" stopOpacity=".1" />
          <stop offset=".34" stopColor="#000" stopOpacity=".09" />
          <stop offset=".52" stopColor="#fff" stopOpacity=".12" />
          <stop offset=".78" stopColor="#000" stopOpacity=".1" />
          <stop offset="1" stopColor="#000" stopOpacity=".22" />
        </linearGradient>
      </defs>
      {flat ? null : <path d={FRINGE} stroke={ground} strokeWidth="1.5" fill="none" />}
      <path d={flat ? "M0 0h120v160H0z" : "M0 0h120v149H0z"} fill={ground} />
      {[`${id}p`, `${id}g`, ...(flat ? [] : [`${id}f`])].map((x) => (
        <path key={x} d={flat ? "M0 0h120v160H0z" : "M0 0h120v149H0z"} fill={`url(#${x})`} />
      ))}
    </svg>
  );
}
