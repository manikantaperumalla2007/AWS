// Voice: speak a message instead of typing it (Web Speech recognition) and
// have a reply read aloud (speech synthesis). Both are optional browser
// features; the buttons only appear where they exist.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Lang } from "./i18n";

interface RecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

function recognitionCtor(): (new () => RecognitionLike) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: new () => RecognitionLike; webkitSpeechRecognition?: new () => RecognitionLike };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export const canListen = (): boolean => !!recognitionCtor();

/** Dictation. `onText(final, interim)` gets the words as they are recognised. */
export function useDictation(lang: Lang, onText: (finalText: string, interim: string) => void) {
  const [listening, setListening] = useState(false);
  const rec = useRef<RecognitionLike | null>(null);
  const cb = useRef(onText);
  cb.current = onText;

  const stop = useCallback(() => {
    rec.current?.stop();
  }, []);

  const start = useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor) return;
    rec.current?.abort();
    const r = new Ctor();
    // Hindi and Hinglish speakers are both best served by the Hindi recogniser.
    r.lang = lang === "en" ? "en-IN" : "hi-IN";
    r.interimResults = true;
    r.continuous = false;
    r.onresult = (e) => {
      let finalText = "";
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i]!;
        if (res.isFinal) finalText += res[0]!.transcript;
        else interim += res[0]!.transcript;
      }
      cb.current(finalText, interim);
    };
    r.onend = () => setListening(false);
    r.onerror = () => setListening(false);
    rec.current = r;
    try {
      r.start();
      setListening(true);
    } catch {
      setListening(false);
    }
  }, [lang]);

  useEffect(() => () => rec.current?.abort(), []);

  return { listening, start, stop, supported: canListen() };
}

// ---- read aloud: one message at a time, shared across the app

let speakingId: string | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export const canSpeak = (): boolean => typeof window !== "undefined" && "speechSynthesis" in window;

export function stopSpeaking(): void {
  if (!canSpeak()) return;
  window.speechSynthesis.cancel();
  speakingId = null;
  emit();
}

export function speak(id: string, text: string): void {
  if (!canSpeak()) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text.replace(/https?:\/\/\S+/g, ""));
  const hindi = /[ऀ-ॿ]/.test(text);
  u.lang = hindi ? "hi-IN" : "en-IN";
  const voice = window.speechSynthesis.getVoices().find((v) => v.lang.replace("_", "-").startsWith(hindi ? "hi" : "en-IN"));
  if (voice) u.voice = voice;
  u.rate = 0.95;
  u.onend = u.onerror = () => {
    if (speakingId === id) {
      speakingId = null;
      emit();
    }
  };
  speakingId = id;
  emit();
  window.speechSynthesis.speak(u);
}

/** Whether the message with this id is being read aloud right now. */
export function useSpeaking(id: string): boolean {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => speakingId === id,
  );
}
