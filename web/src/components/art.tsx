// Brand mark and illustrations, all inline SVG so they follow the theme tokens.

import type { CSSProperties } from "react";

/** A diya (oil lamp): the helper that lights the way through the paperwork. */
/** `alive` makes the flame flicker; used only where Saathi is "thinking". */
export function Logo({ size = 36, className, alive }: { size?: number; className?: string; alive?: boolean }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <defs>
        <linearGradient id="lg-bowl" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#3d3a8f" />
          <stop offset="1" stopColor="#22205a" />
        </linearGradient>
        <radialGradient id="lg-flame" cx="0.5" cy="0.7" r="0.6">
          <stop offset="0" stopColor="#fff1c9" />
          <stop offset="0.45" stopColor="#ffc15a" />
          <stop offset="1" stopColor="#ee8a1b" />
        </radialGradient>
      </defs>
      <rect width="64" height="64" rx="18" fill="url(#lg-bowl)" />
      <g className={alive ? "logo-flame" : undefined}>
        <path d="M32 9c7 9 11 14.5 11 21a11 11 0 0 1-22 0c0-6.5 4-12 11-21z" fill="url(#lg-flame)" />
        <path d="M32 22c3.2 4.4 5 7.2 5 10.2a5 5 0 0 1-10 0c0-3 1.8-5.8 5-10.2z" fill="#fff6dc" opacity=".9" />
      </g>
      <path d="M12 41h40c0 7.5-8.9 13-20 13S12 48.5 12 41z" fill="#f7efe2" />
      <path d="M12 41h40" stroke="#ee8a1b" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

export function Wordmark({ name }: { name: string }) {
  return <span className="wordmark">{name}</span>;
}

/** A rubber stamp, pressed onto a receipt when a task finishes. */
export function Stamp({ label, tone, sub }: { label: string; tone: "done" | "failed" | "stopped" | "pay" | "received"; sub?: string }) {
  return (
    <div className={`stamp stamp-${tone}`} aria-hidden="true">
      <svg viewBox="0 0 120 120">
        <defs>
          <path id="stamp-arc-top" d="M20 60a40 40 0 0 1 80 0" />
          <path id="stamp-arc-bot" d="M100 60a40 40 0 0 1-80 0" />
          <filter id="stamp-rough">
            <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="3" />
            <feDisplacementMap in="SourceGraphic" scale="2.2" />
          </filter>
        </defs>
        <g filter="url(#stamp-rough)">
          <circle cx="60" cy="60" r="54" fill="none" stroke="currentColor" strokeWidth="4" />
          <circle cx="60" cy="60" r="46" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <text fontSize="9.5" letterSpacing="2.5" fill="currentColor" fontWeight="700">
            <textPath href="#stamp-arc-top" startOffset="50%" textAnchor="middle">
              ★ SAATHI ★
            </textPath>
          </text>
          <text fontSize="8.5" letterSpacing="2" fill="currentColor" fontWeight="700">
            <textPath href="#stamp-arc-bot" startOffset="50%" textAnchor="middle">
              {sub ?? new Date().toLocaleDateString("en-IN")}
            </textPath>
          </text>
          <rect x="14" y="48" width="92" height="24" fill="none" stroke="currentColor" strokeWidth="2.5" />
          <text x="60" y="66" fontSize={label.length > 8 ? 11 : 15} textAnchor="middle" fill="currentColor" fontWeight="800" letterSpacing="1.5">
            {label}
          </text>
        </g>
      </svg>
    </div>
  );
}

/**
 * Welcome illustration: a chat bubble's path winding up to a government
 * building, with the things Saathi handles floating along the way.
 */
export function HeroScene({ style }: { style?: CSSProperties }) {
  const path = "M70 470 C 120 400, 40 360, 120 320 S 260 330, 250 260 S 300 190, 300 168";
  return (
    <svg className="hero-scene" viewBox="0 0 440 520" style={style} aria-hidden="true">
      <defs>
        <radialGradient id="hs-sun" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="var(--marigold-2)" stopOpacity=".55" />
          <stop offset="1" stopColor="var(--marigold-2)" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="hs-build" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--surface)" />
          <stop offset="1" stopColor="var(--surface-3)" />
        </linearGradient>
      </defs>

      <circle cx="300" cy="120" r="130" fill="url(#hs-sun)" />

      {/* building */}
      <g className="hs-building" stroke="var(--indigo)" strokeWidth="2.2" strokeLinejoin="round">
        <line x1="300" y1="22" x2="300" y2="56" />
        <path className="hs-flag" d="M300 24h22l-5 6 5 6h-22z" fill="var(--marigold)" stroke="none" />
        <path d="M262 92a38 38 0 0 1 76 0z" fill="url(#hs-build)" />
        <rect x="256" y="92" width="88" height="8" fill="url(#hs-build)" />
        <path d="M296 56h8v10h-8z" fill="var(--marigold)" stroke="none" />
        <circle cx="300" cy="70" r="5" fill="var(--surface)" />
        <path d="M222 128l78-28 78 28z" fill="url(#hs-build)" />
        <rect x="226" y="128" width="148" height="10" fill="url(#hs-build)" />
        {[240, 268, 296, 324, 352].map((x) => (
          <rect key={x} x={x} y="140" width="10" height="44" rx="2" fill="url(#hs-build)" />
        ))}
        <rect x="218" y="184" width="164" height="10" fill="url(#hs-build)" />
        <rect x="210" y="194" width="180" height="10" fill="url(#hs-build)" />
        <circle cx="300" cy="117" r="5" fill="var(--marigold)" stroke="none" />
      </g>

      {/* the route */}
      <path d={path} fill="none" stroke="var(--line-2)" strokeWidth="3" strokeLinecap="round" strokeDasharray="2 10" />
      <path className="hs-route" d={path} fill="none" stroke="var(--marigold)" strokeWidth="3" strokeLinecap="round" />
      <circle r="7" fill="var(--marigold)" className="hs-traveller">
        <animateMotion dur="6s" repeatCount="indefinite" path={path} keyPoints="0;1" keyTimes="0;1" calcMode="linear" />
      </circle>

      {/* chat bubble (start) */}
      <g className="hs-float hs-f1">
        <rect x="22" y="452" width="120" height="44" rx="16" fill="var(--indigo)" />
        <path d="M44 494l-8 14 18-12z" fill="var(--indigo)" />
        <rect x="38" y="466" width="70" height="6" rx="3" fill="var(--user-ink)" opacity=".85" />
        <rect x="38" y="478" width="48" height="6" rx="3" fill="var(--user-ink)" opacity=".5" />
      </g>

      {/* OTP chip */}
      <g className="hs-float hs-f2">
        <rect x="14" y="300" width="116" height="40" rx="12" fill="var(--surface)" stroke="var(--line)" />
        <rect x="26" y="311" width="18" height="18" rx="5" fill="var(--marigold-soft)" />
        <path d="M31 320h8M35 316v8" stroke="var(--marigold)" strokeWidth="2" strokeLinecap="round" />
        {[56, 72, 88, 104].map((x) => (
          <circle key={x} cx={x} cy="320" r="4" fill="var(--indigo)" />
        ))}
      </g>

      {/* form card */}
      <g className="hs-float hs-f3">
        <rect x="290" y="250" width="132" height="96" rx="14" fill="var(--surface)" stroke="var(--line)" />
        <rect x="304" y="266" width="60" height="7" rx="3.5" fill="var(--indigo)" />
        {[284, 302, 320].map((y) => (
          <g key={y}>
            <rect x="304" y={y} width="104" height="10" rx="5" fill="var(--surface-3)" />
            <rect x="304" y={y} width={y === 320 ? 48 : 80} height="10" rx="5" fill="var(--marigold-soft)" />
          </g>
        ))}
      </g>

      {/* receipt with stamp */}
      <g className="hs-float hs-f4">
        <rect x="300" y="384" width="112" height="118" rx="12" fill="var(--surface)" stroke="var(--line)" />
        <rect x="314" y="400" width="56" height="7" rx="3.5" fill="var(--ink-3)" opacity=".5" />
        <rect x="314" y="414" width="84" height="7" rx="3.5" fill="var(--ink-3)" opacity=".3" />
        <g transform="rotate(-14 362 462)">
          <circle cx="362" cy="462" r="26" fill="none" stroke="var(--leaf)" strokeWidth="3" />
          <path d="M350 462l8 8 16-16" stroke="var(--leaf)" strokeWidth="4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </g>
      </g>
    </svg>
  );
}
