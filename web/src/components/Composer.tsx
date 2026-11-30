// What goes on a slip when Saathi needs something specific: OTP boxes, the
// captcha picture and its field, Yes / No for consent, a small form for missing
// details, and the handwriting box used wherever the person writes freely.
// Whatever is entered is sent as an ordinary chat message; the backend knows
// what it answers (docs/API.md). The slip's headline and timer line are drawn
// by the screen (ChatPane), so these are only the body and the one button.

import { AnimatePresence, motion } from "motion/react";
import { AlarmClock, ClipboardPaste, Lock, Mic, Send, Square, ThumbsDown, ThumbsUp, Timer } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { errorMessage } from "../lib/errors";
import { FIELD_LABELS, fieldLabel, idFieldKind, looksLikeIdValue } from "../lib/fields";
import { useI18n } from "../lib/i18n";
import { useSession } from "../lib/session";
import { useDictation } from "../lib/speech";
import type { Attachment } from "../lib/types";
import { useNow } from "../lib/useNow";
import { Field, Spinner, TextInput } from "./ui";

const MAX = 4000;
/** The backend stops a task that waits on the user this long (packages/shared constants). */
const WAIT_LIMIT_MS = 15 * 60_000;

export interface QuickReply {
  label: string;
  text: string;
}

/** How a paper comes out from under the sill, and how it leaves. Used for every paper on the ledge. */
export const panelMotion = {
  initial: { opacity: 0, y: -36, scale: 0.95 },
  animate: { opacity: 1, y: 0, scale: 1 },
  exit: { opacity: 0, y: 16, transition: { duration: 0.2 } },
  transition: { type: "spring" as const, stiffness: 380, damping: 30 },
};

/** A field is focused for the person only where that cannot pop a keyboard up (mouse or trackpad). */
const finePointer = () => typeof window !== "undefined" && window.matchMedia("(pointer: fine)").matches;

/** Time left before the backend gives up waiting. Under two minutes the words and the icon change, not just the colour. */
export function Countdown({ askedAt }: { askedAt: string }) {
  const { t } = useI18n();
  const now = useNow(1000);
  const left = Math.max(0, new Date(askedAt).getTime() + WAIT_LIMIT_MS - now);
  const m = Math.floor(left / 60000);
  const s = Math.floor((left % 60000) / 1000);
  const clock = `${m}:${String(s).padStart(2, "0")}`;
  const urgent = left < 120_000;
  return (
    <span className={`countdown${urgent ? " urgent" : ""}`} title={t("time_left_hint")}>
      {urgent ? <AlarmClock size={16} /> : <Timer size={16} />} {urgent ? t("time_hurry", { t: clock }) : t("time_left", { t: clock })}
    </span>
  );
}

/** The handwriting box, with the mic inside it and one labelled button under it. */
export function FreeText({
  text,
  setText,
  placeholder,
  onSend,
  submitLabel,
}: {
  text: string;
  setText: (v: string) => void;
  placeholder: string;
  onSend: (v: string) => void;
  submitLabel: string;
}) {
  const { t, ui } = useI18n();
  const ref = useRef<HTMLTextAreaElement>(null);
  const base = useRef("");
  const spoken = useRef("");
  const dictation = useDictation(ui, (finalText, interim) => {
    spoken.current += finalText;
    setText([base.current, spoken.current + interim].filter(Boolean).join(" ").replace(/\s+/g, " "));
  });

  // The box grows with what is written; the page scrolls, never the box.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  useEffect(() => {
    if (finePointer()) ref.current?.focus();
  }, []);

  const ready = !!text.trim() && text.length <= MAX;
  const submit = () => {
    if (!ready) return;
    if (dictation.listening) dictation.stop();
    onSend(text.trim());
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  const toggleMic = () => {
    if (dictation.listening) return dictation.stop();
    base.current = text.trim();
    spoken.current = "";
    dictation.start();
  };

  return (
    <div className="k1-free">
      <div className={`composer${dictation.listening ? " listening" : ""}`}>
        <textarea
          ref={ref}
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
          placeholder={dictation.listening ? t("mic_listening") : placeholder}
          aria-label={placeholder}
          maxLength={MAX + 200}
        />
        {text.length > MAX - 400 && <span className={`count${text.length > MAX ? " over" : ""}`}>{MAX - text.length}</span>}
        {dictation.supported && (
          <button type="button" className={`mic-btn${dictation.listening ? " on" : ""}`} onClick={toggleMic} aria-label={dictation.listening ? t("mic_stop") : t("mic_start")} title={dictation.listening ? t("mic_stop") : t("mic_start")} aria-pressed={dictation.listening}>
            {dictation.listening ? <Square size={15} fill="currentColor" /> : <Mic size={19} />}
          </button>
        )}
      </div>
      <button type="button" className="btn btn-primary k1-primary" onClick={submit} disabled={!ready}>
        <Send size={17} /> {submitLabel}
      </button>
    </div>
  );
}

export function OtpPanel({ onSend, promptText }: { onSend: (v: string) => void; promptText?: string }) {
  const { t } = useI18n();
  const [code, setCode] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const boxes = Math.max(6, Math.min(8, code.length + (code.length >= 6 ? 1 : 0)));
  useEffect(() => {
    if (finePointer()) input.current?.focus();
  }, []);
  const ok = code.length >= 4;
  const canPaste = typeof navigator !== "undefined" && !!navigator.clipboard?.readText;

  async function paste() {
    try {
      const digits = (await navigator.clipboard.readText()).replace(/\D/g, "").slice(0, 8);
      if (digits) setCode(digits);
    } catch {
      /* clipboard not allowed: the person can still type or long-press paste */
    }
    input.current?.focus();
  }

  return (
    <form
      className="panel panel-otp"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) onSend(code);
      }}
    >
      <p className="k1-prompt">{promptText?.trim() || t("otp_plain")}</p>
      <label className="otp" onClick={() => input.current?.focus()}>
        <input ref={input} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 8))} inputMode="numeric" autoComplete="one-time-code" aria-label={t("otp_title")} />
        {Array.from({ length: boxes }, (_, i) => (
          <span key={i} className={`otp-box${i < code.length ? " filled" : ""}${i === code.length ? " caret" : ""}`}>
            <AnimatePresence>
              {code[i] && (
                <motion.b initial={{ y: 8, opacity: 0, scale: 0.6 }} animate={{ y: 0, opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={{ type: "spring", stiffness: 600, damping: 26 }}>
                  {code[i]}
                </motion.b>
              )}
            </AnimatePresence>
          </span>
        ))}
      </label>
      <div className="k1-otp-foot">
        <p className="k1-fine">
          <Lock size={14} /> {t("otp_safe")}
        </p>
        {canPaste && (
          <button type="button" className="k1-small" onClick={() => void paste()}>
            <ClipboardPaste size={15} /> {t("otp_paste")}
          </button>
        )}
      </div>
      <button className="btn btn-primary k1-primary" disabled={!ok}>
        <Lock size={16} /> {t("otp_send")}
      </button>
    </form>
  );
}

export function CaptchaPanel({
  onSend,
  image,
  waiting,
  onOpenImage,
  onImageError,
}: {
  onSend: (v: string) => void;
  /** The picture that came with this captcha prompt, and no other. */
  image?: Attachment;
  /** The prompt (and its picture) has not arrived yet. */
  waiting: boolean;
  onOpenImage: (images: Attachment[], i: number) => void;
  onImageError: () => void;
}) {
  const { t } = useI18n();
  const [v, setV] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const usable = !!image && !waiting;
  useEffect(() => {
    if (usable && finePointer()) input.current?.focus();
  }, [usable]);

  return (
    <form
      className="panel panel-captcha"
      onSubmit={(e) => {
        e.preventDefault();
        if (usable && v.trim()) onSend(v.trim());
      }}
    >
      {image && !waiting ? (
        <figure className="k1-captcha">
          <button type="button" onClick={() => onOpenImage([image], 0)} aria-label={t("captcha_zoom")}>
            <img src={image.url} alt="" onError={onImageError} />
          </button>
          <figcaption>{t("captcha_zoom")}</figcaption>
        </figure>
      ) : (
        <p className={`k1-captcha-none${waiting ? " is-waiting" : ""}`}>{waiting ? t("captcha_wait") : t("captcha_none")}</p>
      )}
      <input ref={input} className="input input-xl mono" value={v} onChange={(e) => setV(e.target.value)} placeholder={t("captcha_ph")} aria-label={t("captcha_ph")} disabled={!usable} autoComplete="off" spellCheck={false} autoCapitalize="off" />
      <button className="btn btn-primary k1-primary" disabled={!usable || !v.trim()}>
        <Send size={17} /> {t("slip_send")}
      </button>
    </form>
  );
}

export function ConsentPanel({ text, onSend }: { text: string | null; onSend: (v: string) => void }) {
  const { t } = useI18n();
  return (
    <div className="panel panel-consent">
      <p className="k1-prompt">{t("consent_asks")}</p>
      {text ? (
        <blockquote>“{text}”</blockquote>
      ) : (
        <blockquote className="is-waiting" aria-hidden="true">
          <i />
          <i />
        </blockquote>
      )}
      <div className="consent-btns">
        {/* The sent words are chosen to match the backend's consent keyword check. */}
        <button type="button" className="btn btn-yes" disabled={!text} onClick={() => onSend(t("consent_yes_text"))}>
          <ThumbsUp size={18} /> {t("consent_yes")}
        </button>
        <button type="button" className="btn btn-no" disabled={!text} onClick={() => onSend(t("consent_no_text"))}>
          <ThumbsDown size={18} /> {t("consent_no")}
        </button>
      </div>
    </div>
  );
}

/**
 * The assistant asked for missing details ("consumer number and mobile").
 * They're saved straight to the profile (the backend's labels are field names
 * with spaces), then a short message tells the assistant to carry on.
 */
export function DetailsPanel({ labels, onSend }: { labels: string[]; onSend: (v: string) => void }) {
  const { t, lang } = useI18n();
  const { api, access, user, setProfile } = useSession();
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);

  const fields = useMemo(() => labels.map((label) => ({ label, name: label.trim().toLowerCase().replace(/\s+/g, "_") })), [labels]);
  const errors: Record<string, string> = {};
  for (const f of fields) {
    const v = values[f.name]?.trim() ?? "";
    const kind = idFieldKind(f.name);
    if (kind) errors[f.name] = t("id_field", { what: kind });
    else if (v && looksLikeIdValue(v)) errors[f.name] = t("id_value");
    else if (f.name === "mobile" && v && !/^(\+91|0)?[6-9]\d{9}$/.test(v.replace(/[\s-]/g, ""))) errors[f.name] = t("mobile_invalid");
  }
  const filled = fields.filter((f) => values[f.name]?.trim() && !errors[f.name]);
  const ok = filled.length > 0 && Object.keys(errors).every((k) => !values[k]?.trim());

  useEffect(() => {
    if (finePointer()) form.current?.querySelector<HTMLInputElement>("input:not(:disabled)")?.focus();
  }, []);

  async function submit() {
    if (!api || !user || !ok || busy) return;
    setBusy(true);
    setError(null);
    try {
      const patch: Record<string, string> = {};
      for (const f of filled) patch[f.name] = values[f.name]!.trim();
      await api.updateProfile(user.userId, patch);
      setProfile({ ...user.profile, ...patch });
      onSend(t("nd_done", { fields: filled.map((f) => f.label).join(", ") }));
    } catch (e) {
      setError(errorMessage(e, access, t));
      setBusy(false);
    }
  }

  return (
    <form
      ref={form}
      className="panel panel-details"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="stack">
        {fields.map((f) => (
          // The label is shown in the interface language where one is known ("My details" uses the same words);
          // the backend's own word is what is sent back to it below.
          <Field key={f.name} label={FIELD_LABELS[f.name] ? fieldLabel(f.name, lang) : f.label.charAt(0).toUpperCase() + f.label.slice(1)} error={values[f.name] || idFieldKind(f.name) ? (errors[f.name] ?? null) : null}>
            {(id) => (
              <TextInput
                id={id}
                value={values[f.name] ?? ""}
                inputMode={/mobile|pin/.test(f.name) ? "numeric" : undefined}
                disabled={!!idFieldKind(f.name)}
                onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))}
              />
            )}
          </Field>
        ))}
      </div>
      <p className="k1-fine">{t("nd_sub")}</p>
      {error && <p className="form-error">{error}</p>}
      <button className="btn btn-primary k1-primary" disabled={!ok || busy}>
        {busy && <Spinner />} {t("nd_send")}
      </button>
    </form>
  );
}
