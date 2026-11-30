// The sarkari khidki: the counter window with its iron grill and pass-through,
// the clerk (Saathi) at his desk behind it, the wall clock, and the red LED
// token board. All drawn in SVG and CSS; the animation lives in khidki.css.

import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState, type ReactNode } from "react";

export type ClerkMood = "idle" | "working" | "calling" | "done" | "sorry";

const SKIN = "#d7a074";
const SKIN_SHADE = "#bf8759";
const HAIR = "#2a2230";

/** Saathi, the clerk. `mood` drives what he is doing (see khidki.css). */
export function Clerk({ mood = "idle" }: { mood?: ClerkMood }) {
  return (
    <svg className={`k-clerk mood-${mood}`} viewBox="0 0 240 196" aria-hidden="true">
      <rect x="78" y="96" width="84" height="80" rx="16" fill="#5b3b22" />
      {/* shirt */}
      <path d="M52 196c0-48 26-70 68-70s68 22 68 70z" fill="#dbe6f3" />
      <path d="M104 127l16 20 16-20-16-6z" fill="#fff" />
      <path d="M120 147v49" stroke="#b9c8da" strokeWidth="2" />
      <rect x="142" y="150" width="16" height="18" rx="2" fill="#c6d5e6" />
      <path d="M147 146v10M152 146v10" stroke="#2a2766" strokeWidth="2.4" strokeLinecap="round" />
      {/* neck and head */}
      <rect x="108" y="104" width="24" height="24" rx="8" fill={SKIN_SHADE} />
      <g className="k-head">
        <ellipse cx="89" cy="80" rx="6" ry="9" fill={SKIN_SHADE} />
        <ellipse cx="151" cy="80" rx="6" ry="9" fill={SKIN_SHADE} />
        <ellipse cx="120" cy="78" rx="31" ry="35" fill={SKIN} />
        <path d="M89 72c-3-26 14-38 33-38 20 0 34 12 30 38-5-13-13-19-30-19-18 0-27 6-33 19z" fill={HAIR} />
        <path d="M98 66q9-5 17 0M125 66q9-5 17 0" stroke={HAIR} strokeWidth="3" fill="none" strokeLinecap="round" />
        <g className="k-eyes">
          <ellipse cx="107" cy="78" rx="3.2" ry="4" fill="#1d1420" />
          <ellipse cx="133" cy="78" rx="3.2" ry="4" fill="#1d1420" />
        </g>
        <g fill="rgba(255,255,255,.28)" stroke={HAIR} strokeWidth="2.6">
          <rect x="95" y="69" width="23" height="18" rx="7" />
          <rect x="122" y="69" width="23" height="18" rx="7" />
        </g>
        <path d="M118 77h4M95 76l-7-3M145 76l7-3" stroke={HAIR} strokeWidth="2.6" strokeLinecap="round" />
        <path d="M120 84v8" stroke={SKIN_SHADE} strokeWidth="3" strokeLinecap="round" />
        <path d="M104 97c5-6 11-3 16 0 5-3 11-6 16 0-6 4-11 4-16 2-5 2-10 2-16-2z" fill={HAIR} />
        <path className="k-mouth" d="M113 103q7 5 14 0" stroke="#8a4a3a" strokeWidth="2.4" fill="none" strokeLinecap="round" />
      </g>
      {/* the waving arm (shown when calling you to the window) */}
      <g className="k-arm-wave">
        <path d="M66 150c-12-10-20-30-18-52" stroke="#dbe6f3" strokeWidth="20" strokeLinecap="round" fill="none" />
        <circle cx="48" cy="92" r="11" fill={SKIN} />
      </g>
      {/* desk things */}
      <rect x="0" y="172" width="240" height="24" fill="#7a4d27" />
      <rect x="0" y="172" width="240" height="4" fill="#9a6a3c" />
      <g className="k-files">
        <rect x="6" y="150" width="46" height="8" rx="1.5" fill="#e9d59c" />
        <rect x="9" y="142" width="42" height="8" rx="1.5" fill="#c9dcc0" />
        <rect x="5" y="134" width="46" height="8" rx="1.5" fill="#f0c9b8" />
        <rect x="8" y="158" width="44" height="14" rx="1.5" fill="#d8c183" />
        <path d="M28 134v38" stroke="#b5483a" strokeWidth="2" />
      </g>
      <path d="M70 172l8-16h40l8 16z" fill="#1f3a6d" />
      <text x="98" y="169" textAnchor="middle" fontSize="10" fontWeight="700" fill="#fff" fontFamily="var(--font-ui)">
        SAATHI
      </text>
      {/* a glass of chai, steaming */}
      <path d="M198 172l-3-22h20l-3 22z" fill="#b9682a" opacity=".92" />
      <path d="M194 150h22" stroke="rgba(255,255,255,.7)" strokeWidth="2" />
      <path className="k-steam s1" d="M201 144c-4-6 4-8 0-14" stroke="rgba(255,255,255,.7)" strokeWidth="2" fill="none" strokeLinecap="round" />
      <path className="k-steam s2" d="M209 144c-4-6 4-8 0-14" stroke="rgba(255,255,255,.7)" strokeWidth="2" fill="none" strokeLinecap="round" />
      {/* the writing arm, with paper and pen */}
      <rect className="k-paper" x="128" y="163" width="44" height="9" rx="1" fill="#fffdf6" transform="skewX(-18)" />
      <g className="k-arm-write">
        <path d="M176 150c2 12-10 18-26 19" stroke="#dbe6f3" strokeWidth="20" strokeLinecap="round" fill="none" />
        <circle cx="146" cy="168" r="10" fill={SKIN} />
        <path className="k-pen-in-hand" d="M140 172l-8-18" stroke="#1f4e9c" strokeWidth="3" strokeLinecap="round" />
      </g>
      {/* the stamp he brings down when a job is done */}
      <g className="k-stamp-hand">
        <rect x="140" y="140" width="16" height="20" rx="3" fill="#5b3b22" />
        <rect x="136" y="158" width="24" height="7" rx="2" fill="#2b2330" />
      </g>
    </svg>
  );
}

/** A wall clock that shows the real time. */
export function WallClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const s = now.getSeconds();
  const m = now.getMinutes() + s / 60;
  const h = (now.getHours() % 12) + m / 60;
  return (
    <svg className="k-clock" viewBox="0 0 100 100" role="img" aria-label={now.toLocaleTimeString()}>
      <circle cx="50" cy="50" r="48" fill="#3a2a1c" />
      <circle cx="50" cy="50" r="43" fill="#fbf7ea" />
      {Array.from({ length: 12 }, (_, i) => (
        <line key={i} x1="50" y1="11" x2="50" y2={i % 3 === 0 ? 19 : 15} stroke="#2a2230" strokeWidth={i % 3 === 0 ? 3 : 1.5} transform={`rotate(${i * 30} 50 50)`} />
      ))}
      <line x1="50" y1="50" x2="50" y2="27" stroke="#2a2230" strokeWidth="4" strokeLinecap="round" transform={`rotate(${h * 30} 50 50)`} />
      <line x1="50" y1="50" x2="50" y2="17" stroke="#2a2230" strokeWidth="2.6" strokeLinecap="round" transform={`rotate(${m * 6} 50 50)`} />
      <line x1="50" y1="58" x2="50" y2="14" stroke="#c63f2a" strokeWidth="1.2" transform={`rotate(${s * 6} 50 50)`} />
      <circle cx="50" cy="50" r="3" fill="#c63f2a" />
    </svg>
  );
}

/** The red LED token board. */
export function LedBoard({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={`k-led${className ? ` ${className}` : ""}`}>
      <span className="k-led-screw" />
      <span className="k-led-screw r" />
      <div className="k-led-screen">{children}</div>
    </div>
  );
}

/** The counter window: the room beyond, the clerk, the grill and (at home) what he says. */
export function CounterWindow({
  mood,
  speech,
  plate,
  slotBusy,
}: {
  mood: ClerkMood;
  /** What he says, in a bubble over the grill. Left out on an open request, where his sentence sits under the sill. */
  speech?: string;
  plate: ReactNode;
  slotBusy?: boolean;
}) {
  const today = new Date();
  return (
    <div className="k-window">
      <div className="k-plate">{plate}</div>
      <div className="k-opening">
        <div className="k-room" aria-hidden="true">
          <i className="k-tube" />
          <i className="k-fanrod" />
          <div className="k-fan">
            <span />
            <span />
            <span />
          </div>
          <i className="k-almirah" />
          <i className="k-shelf" />
          <div className="k-cal">
            <b>{today.getDate()}</b>
            <i>{today.toLocaleDateString("en-IN", { month: "short" })}</i>
          </div>
          <i className="k-deskslab" />
          <Clerk mood={mood} />
        </div>
        <i className="k-grill" aria-hidden="true" />
        <i className="k-glass" aria-hidden="true" />
        <i className="k-hole" aria-hidden="true" />
      </div>
      {speech !== undefined && (
        <div className="k-speech-wrap" aria-live="polite">
          <AnimatePresence mode="wait">
            <motion.div key={speech} className="k-speech" initial={{ opacity: 0, y: 8, scale: 0.94 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -6 }} transition={{ type: "spring", stiffness: 380, damping: 26 }}>
              <p>{speech}</p>
            </motion.div>
          </AnimatePresence>
        </div>
      )}
      <div className={`k-sill${slotBusy ? " busy" : ""}`}>
        <span className="k-slot" />
      </div>
    </div>
  );
}

/** A brass call bell on the ledge. It trembles while a token is being called; tap it to ring. */
export function CallBell({ ringing, onRing, label }: { ringing: boolean; onRing: () => void; label: string }) {
  const [hits, setHits] = useState(0);
  return (
    <button
      type="button"
      className={`k-bell${ringing ? " ringing" : ""}`}
      aria-label={label}
      title={label}
      onClick={() => {
        setHits((n) => n + 1);
        onRing();
      }}
    >
      <svg key={hits} className={hits ? "struck" : undefined} viewBox="0 0 64 52" aria-hidden="true">
        <defs>
          <radialGradient id="k-brass" cx=".35" cy=".3" r=".9">
            <stop offset="0" stopColor="#ffe9a0" />
            <stop offset=".5" stopColor="#d9a934" />
            <stop offset="1" stopColor="#8a6a1c" />
          </radialGradient>
        </defs>
        <ellipse cx="32" cy="47" rx="26" ry="4" fill="rgba(0,0,0,.3)" />
        <rect x="8" y="40" width="48" height="6" rx="3" fill="#4a3018" />
        <path d="M12 40a20 20 0 0 1 40 0z" fill="url(#k-brass)" />
        <path d="M20 30a13 13 0 0 1 9-9" stroke="rgba(255,255,255,.7)" strokeWidth="2.5" fill="none" strokeLinecap="round" />
        <rect x="29" y="12" width="6" height="9" rx="2" fill="#8a6a1c" />
        <circle cx="32" cy="10" r="5" fill="#2b2330" />
      </svg>
    </button>
  );
}

/** An ink pad with its rubber stamp resting on it. */
export function StampPad() {
  return (
    <svg className="k-stamppad" viewBox="0 0 84 52" aria-hidden="true">
      <ellipse cx="42" cy="47" rx="38" ry="4" fill="rgba(0,0,0,.3)" />
      <rect x="4" y="30" width="76" height="16" rx="3" fill="#2f3a66" />
      <rect x="9" y="27" width="66" height="8" rx="2" fill="#7a1f1a" />
      <rect x="9" y="27" width="66" height="3" rx="1.5" fill="#b33a2e" />
      <g transform="rotate(-14 52 20)">
        <rect x="40" y="20" width="26" height="9" rx="2" fill="#2b2330" />
        <rect x="47" y="6" width="12" height="16" rx="4" fill="#8a5a2e" />
        <circle cx="53" cy="6" r="7" fill="#a9753f" />
      </g>
    </svg>
  );
}

/** The pen tied to the counter with a cord, as at every public counter. */
export function ChainPen() {
  return (
    <svg className="k-chainpen" viewBox="0 0 120 70" aria-hidden="true">
      <path d="M112 64c-6-30-34-8-44-22s-22-14-34-10" fill="none" stroke="#2f2d33" strokeWidth="2.2" strokeDasharray="1.5 3.5" strokeLinecap="round" />
      <circle cx="112" cy="64" r="4" fill="#2f2d33" />
      <g transform="rotate(-24 30 34)">
        <rect x="6" y="29" width="50" height="8" rx="4" fill="#1f4e9c" />
        <path d="M6 33l-9 0 9-4z" fill="#c9c3b6" />
        <rect x="44" y="29" width="12" height="8" rx="4" fill="#12305f" />
      </g>
    </svg>
  );
}
