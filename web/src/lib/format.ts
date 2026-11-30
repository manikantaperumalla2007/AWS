// Formatting helpers: times, durations, links, and spotting the backend's fixed
// progress messages (packages/shared/src/templates.ts) so they can be shown as
// quiet timeline chips instead of full chat bubbles.

import type { Stage } from "./types";

export function formatTime(iso: string, lang: "en" | "hi"): string {
  const d = new Date(iso);
  return d.toLocaleTimeString(lang === "hi" ? "hi-IN" : "en-IN", { hour: "numeric", minute: "2-digit" });
}

export function dayKey(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function dayLabel(iso: string, lang: "en" | "hi", today: string, yesterday: string): string {
  const d = new Date(iso);
  const now = new Date();
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (dayKey(d.toISOString()) === dayKey(now.toISOString())) return today;
  if (dayKey(d.toISOString()) === dayKey(y.toISOString())) return yesterday;
  return d.toLocaleDateString(lang === "hi" ? "hi-IN" : "en-IN", { day: "numeric", month: "short", year: "numeric" });
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return m > 0 ? `${m}m ${String(r).padStart(2, "0")}s` : `${r}s`;
}

export function relativeShort(iso: string, lang: "en" | "hi"): string {
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.round(diff / 60000);
  const rtf = new Intl.RelativeTimeFormat(lang === "hi" ? "hi" : "en", { numeric: "auto", style: "short" });
  if (min < 1) return rtf.format(0, "minute");
  if (min < 60) return rtf.format(-min, "minute");
  const h = Math.round(min / 60);
  if (h < 24) return rtf.format(-h, "hour");
  return rtf.format(-Math.round(h / 24), "day");
}

/** Splits text into plain parts and http(s) links. */
export function splitLinks(text: string): { text: string; href?: string }[] {
  const out: { text: string; href?: string }[] = [];
  const re = /https?:\/\/[^\s<>"')\]]+/gi;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const raw = m[0].replace(/[.,;:*]+$/, "");
    const at = m.index ?? 0;
    if (at > last) out.push({ text: text.slice(last, at) });
    out.push({ text: raw, href: raw });
    last = at + raw.length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

const STAGE_TEXTS: Record<Stage, string[]> = {
  started: ["On it, opening the website now.", "Kaam shuru, website khol rahe hain."],
  logging_in: ["Logging in to your account...", "Aapke account mein login kar rahe hain..."],
  filling: ["Filling in your details...", "Aapki details bhar rahe hain..."],
  submitting: ["Submitting it now...", "Ab submit kar rahe hain..."],
  slow: ["The website's slow today, still working on it.", "Website aaj slow hai, kaam chal raha hai."],
};

const HOLDING = ["Still working on it, I'll update you shortly.", "Abhi kaam chal raha hai, thodi der mein batata hoon."];

/** The progress stage a fixed assistant message announces, if it is one. */
export function stageOf(text: string): Stage | null {
  const t = text.trim();
  for (const [stage, texts] of Object.entries(STAGE_TEXTS) as [Stage, string[]][]) if (texts.includes(t)) return stage;
  return null;
}

export function isHolding(text: string): boolean {
  return HOLDING.includes(text.trim());
}

/** The first quoted passage (for consent prompts). */
export function quoted(text: string): string | null {
  const m = /["“](.+)["”]/s.exec(text);
  return m?.[1] ?? null;
}

export function shorten(text: string, n: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
}

/** A queue-style token number for a request, stable for its conversation id. */
export function tokenOf(conversationId: string): string {
  let h = 7;
  for (let i = 0; i < conversationId.length; i++) h = (h * 31 + conversationId.charCodeAt(i)) % 9973;
  return String(100 + (h % 900));
}
