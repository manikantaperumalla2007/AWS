// Getting the person's attention when a task needs them (OTP, consent, a
// question) or finishes: a short chime, a badge in the tab title while the tab
// is in the background, and a browser notification if they allowed one.

import { useEffect, useRef } from "react";
import { isTerminal, type JobResponse } from "./types";

let audio: AudioContext | null = null;

/** Two soft notes; a rising pair for "needs you", a falling pair otherwise. */
export function chime(kind: "need" | "done"): void {
  try {
    audio ??= new AudioContext();
    if (audio.state === "suspended") void audio.resume();
    const now = audio.currentTime;
    const notes = kind === "need" ? [659.25, 880] : [783.99, 587.33];
    notes.forEach((freq, i) => {
      const osc = audio!.createOscillator();
      const gain = audio!.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      const start = now + i * 0.16;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.16, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.5);
      osc.connect(gain).connect(audio!.destination);
      osc.start(start);
      osc.stop(start + 0.55);
    });
  } catch {
    /* no audio available */
  }
}

/** A rubber stamp landing on paper: a short low thump with a little grit. */
export function thud(): void {
  try {
    audio ??= new AudioContext();
    if (audio.state === "suspended") void audio.resume();
    const now = audio.currentTime;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(140, now);
    osc.frequency.exponentialRampToValueAtTime(48, now + 0.14);
    gain.gain.setValueAtTime(0.5, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.2);
    osc.connect(gain).connect(audio.destination);
    osc.start(now);
    osc.stop(now + 0.22);

    const noise = audio.createBuffer(1, Math.floor(audio.sampleRate * 0.06), audio.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / data.length);
    const src = audio.createBufferSource();
    const ng = audio.createGain();
    ng.gain.value = 0.12;
    src.buffer = noise;
    src.connect(ng).connect(audio.destination);
    src.start(now);
  } catch {
    /* no audio available */
  }
}

export function notificationState(): NotificationPermission | "unsupported" {
  return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}

export async function askNotificationPermission(): Promise<boolean> {
  if (typeof Notification === "undefined") return false;
  try {
    return (await Notification.requestPermission()) === "granted";
  } catch {
    return false;
  }
}

function notify(title: string, body: string, tag: string) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    const n = new Notification(title, { body, tag, icon: "/favicon.svg" });
    n.onclick = () => {
      window.focus();
      n.close();
    };
  } catch {
    /* some browsers only allow notifications from a service worker */
  }
}

const baseTitle = typeof document !== "undefined" ? document.title : "";
function badge(text: string | null) {
  document.title = text ? `(1) ${text} · Saathi` : baseTitle;
}

export interface AlertLabels {
  needTitle: string;
  need: (type: string) => string;
  done: string;
  failed: string;
}

/** Fires alerts when the watched job starts waiting on the user or ends. */
export function useJobAlerts(job: JobResponse | null, opts: { sound: boolean; notify: boolean }, labels: AlertLabels): void {
  const seen = useRef<{ jobId: string; key: string } | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const labelsRef = useRef(labels);
  labelsRef.current = labels;

  useEffect(() => {
    const clear = () => !document.hidden && badge(null);
    document.addEventListener("visibilitychange", clear);
    return () => {
      document.removeEventListener("visibilitychange", clear);
      badge(null);
    };
  }, []);

  useEffect(() => {
    if (!job) return;
    const key = job.status === "WAITING_USER" && job.pending ? `need:${job.pending.type}:${job.pending.askedAt}` : isTerminal(job.status) ? `end:${job.status}` : "busy";
    const prev = seen.current;
    seen.current = { jobId: job.jobId, key };
    // Nothing to announce for the state a chat was opened in.
    if (!prev || (prev.jobId === job.jobId && prev.key === key)) return;
    if (prev.jobId !== job.jobId && key === "busy") return;
    const L = labelsRef.current;
    const o = optsRef.current;
    if (key.startsWith("need:")) {
      const text = L.need(job.pending!.type);
      if (o.sound) chime("need");
      if (document.hidden) {
        badge(text);
        if (o.notify) notify(L.needTitle, text, `saathi-${job.jobId}`);
      }
    } else if (key.startsWith("end:") && prev.jobId === job.jobId) {
      const text = job.status === "DONE" ? L.done : L.failed;
      if (o.sound) chime("done");
      if (document.hidden) {
        badge(text);
        if (o.notify) notify(text, job.plan.goal, `saathi-${job.jobId}`);
      }
    }
  }, [job]);
}
