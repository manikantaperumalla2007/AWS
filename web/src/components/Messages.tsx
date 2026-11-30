// Small pieces shared by the papers on the ledge, the record and the receipt:
// text with clickable links, a read-aloud button, and screenshot thumbnails.

import { Square, Volume2 } from "lucide-react";
import { Fragment } from "react";
import { splitLinks } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { canSpeak, speak, stopSpeaking, useSpeaking } from "../lib/speech";
import type { Attachment } from "../lib/types";

/** A bare 4 to 8 digit code, such as an OTP. What the person typed is never echoed back if it looks like one. */
export const isBareCode = (text: string): boolean => /^\s*\d{4,8}\s*$/.test(text);

/** Dots standing in for a code: same length, no digits. */
export const codeDots = (text: string): string => Array.from({ length: Math.max(4, text.trim().length) }, () => "•").join(" ");

export function RichText({ text }: { text: string }) {
  const { t } = useI18n();
  return (
    <>
      {splitLinks(text).map((part, i) =>
        part.href ? (
          <a key={i} href={part.href} target="_blank" rel="noopener noreferrer" className="msg-link" title={t("open_link")}>
            {part.text}
          </a>
        ) : (
          <Fragment key={i}>{part.text}</Fragment>
        ),
      )}
    </>
  );
}

/** Reads a message aloud; shown only where the browser can speak. `labelled` is the big one with the word "Listen". */
export function SpeakButton({ id, text, labelled }: { id: string; text: string; labelled?: boolean }) {
  const { t } = useI18n();
  const speaking = useSpeaking(id);
  if (!canSpeak() || !text.trim()) return null;
  if (labelled)
    return (
      <button type="button" className={`listen-btn${speaking ? " on" : ""}`} onClick={() => (speaking ? stopSpeaking() : speak(id, text))} aria-pressed={speaking}>
        {speaking ? <Square size={13} fill="currentColor" /> : <Volume2 size={17} />}
        <span>{speaking ? t("listen_stop") : t("listen")}</span>
      </button>
    );
  return (
    <button className={`speak-btn${speaking ? " on" : ""}`} onClick={() => (speaking ? stopSpeaking() : speak(id, text))} aria-label={speaking ? t("speak_stop") : t("speak")} title={speaking ? t("speak_stop") : t("speak")}>
      {speaking ? <Square size={11} fill="currentColor" /> : <Volume2 size={14} />}
    </button>
  );
}

export function Thumbs({ images, onOpen, onError, big }: { images: Attachment[]; onOpen: (images: Attachment[], i: number) => void; onError: () => void; big?: boolean }) {
  const { t } = useI18n();
  return (
    <div className={`thumbs n${Math.min(images.length, 3)}${big ? " big" : ""}`}>
      {images.map((a, i) => (
        <button key={a.key} className="thumb" onClick={() => onOpen(images, i)} aria-label={`${t("lb_open")} (${i + 1}/${images.length})`}>
          <img src={a.url} alt="" loading="lazy" onError={onError} />
        </button>
      ))}
    </div>
  );
}
