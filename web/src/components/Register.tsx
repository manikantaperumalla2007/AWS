// The register: the record of one request, kept inside "Full record".
// Everything said and done is a timed row. What you wrote is in your own hand
// (blue ink), progress is a rubber-stamp mark, screenshots are clipped on, and
// every stamped receipt is pasted in. A code you sent is never shown.

import { motion } from "motion/react";
import { Globe, Hourglass, KeyRound, Lock, LogIn, PenLine, Send, ShieldQuestionMark, Image as ImageIcon, MessageCircleQuestionMark } from "lucide-react";
import type { ReactNode } from "react";
import { formatTime, stageOf } from "../lib/format";
import { useI18n } from "../lib/i18n";
import type { ApiMessage, Attachment, JobResponse, PendingType, Stage } from "../lib/types";
import type { LocalMessage } from "../lib/useConversation";
import { codeDots, isBareCode, RichText, SpeakButton, Thumbs } from "./Messages";
import { Receipt } from "./Receipt";

export type RegisterItem =
  | { type: "day"; key: string; label: string }
  | { type: "msg"; key: string; m: ApiMessage; kind: "bubble" | "stage" | "receipt"; masked: boolean };

const STAGE_ICON: Record<Stage, ReactNode> = {
  started: <Globe size={13} />,
  logging_in: <LogIn size={13} />,
  filling: <PenLine size={13} />,
  submitting: <Send size={13} />,
  slow: <Hourglass size={13} />,
};

const PROMPT_ICON: Record<PendingType, ReactNode> = {
  OTP: <KeyRound size={13} />,
  CAPTCHA: <ImageIcon size={13} />,
  CONSENT: <ShieldQuestionMark size={13} />,
  ROUTER_QUESTION: <MessageCircleQuestionMark size={13} />,
};

const enter = { initial: { opacity: 0, y: 10 }, animate: { opacity: 1, y: 0 }, transition: { type: "spring" as const, stiffness: 380, damping: 30 } };

export function Register({
  items,
  jobs,
  local,
  loaded,
  promptSk,
  pendingType,
  retrySk,
  onRetryJob,
  onOpenImage,
  onImageError,
  brand,
}: {
  items: RegisterItem[];
  jobs: Record<string, JobResponse>;
  local: LocalMessage[];
  loaded: boolean;
  /** The entry the clerk is waiting on an answer to, if any. */
  promptSk: string | null;
  pendingType: PendingType | null;
  /** The receipt that may offer "Try again". */
  retrySk: string | null;
  onRetryJob: () => void;
  onOpenImage: (images: Attachment[], i: number) => void;
  onImageError: () => void;
  brand: string;
}) {
  const { t, lang } = useI18n();
  // The dots are for the eye; a screen reader is told what they stand for instead.
  const hidden = (text: string, label: string) => (
    <p className="masked">
      <Lock size={13} /> <span aria-hidden="true">{codeDots(text)}</span>
      <span className="sr-only">{label}</span>
    </p>
  );

  return (
    <article className="k-reg">
      <ol className="k-reg-rows">
        {!loaded && (
          <li className="k-row k-row-loading" aria-hidden="true">
            <i />
            <i />
            <i />
          </li>
        )}
        {items.map((it) => {
          if (it.type === "day")
            return (
              <li key={it.key} className="k-row-day">
                {it.label}
              </li>
            );
          const { m } = it;
          const time = <time>{formatTime(m.createdAt, lang)}</time>;
          const job = m.jobId ? jobs[m.jobId] : undefined;

          if (it.kind === "stage") {
            const stage = stageOf(m.text)!;
            return (
              <motion.li key={it.key} className="k-row is-stage" {...enter}>
                {time}
                <div className="k-row-entry">
                  <span className="k-inkstamp">
                    {STAGE_ICON[stage]}
                    {m.text.replace(/\.\.\.$/, "")}
                  </span>
                </div>
              </motion.li>
            );
          }

          if (it.kind === "receipt" && job) {
            return (
              <motion.li key={it.key} className="k-row is-receipt" {...enter}>
                {time}
                <div className="k-row-entry">
                  <Receipt m={m} job={job} onOpenImage={onOpenImage} onImageError={onImageError} onRetry={retrySk === m.sk ? onRetryJob : undefined} still />
                </div>
              </motion.li>
            );
          }

          const mine = m.role === "user";
          const prompt = !mine && promptSk === m.sk ? pendingType : null;
          return (
            <motion.li key={it.key} className={`k-row ${mine ? "is-me" : "is-clerk"}${prompt ? " is-prompt" : ""}`} {...enter}>
              {time}
              <div className="k-row-entry">
                <span className="k-row-who">{mine ? t("you") : brand}</span>
                {prompt && (
                  <span className="prompt-tag">
                    {PROMPT_ICON[prompt]} {t(`j_need_${prompt}` as "j_need_OTP")}
                  </span>
                )}
                {it.masked
                  ? hidden(m.text, t("hidden_otp"))
                  : m.text && (
                      <p>
                        <RichText text={m.text} />
                      </p>
                    )}
                {m.attachments.length > 0 && <Thumbs images={m.attachments} onOpen={onOpenImage} onError={onImageError} />}
                {!mine && <SpeakButton id={m.sk} text={m.text} />}
              </div>
            </motion.li>
          );
        })}

        {/* Not yet confirmed by the server. A bare code is hidden here too. */}
        {local.map((m) => (
          <motion.li key={m.tempId} className={`k-row is-me ${m.status === "failed" ? "is-failed" : "is-sending"}`} {...enter}>
            <time>{formatTime(m.at, lang)}</time>
            <div className="k-row-entry">
              <span className="k-row-who">
                {t("you")}
                {m.status === "failed" ? ` · ${t("unsent_title")}` : ""}
              </span>
              {isBareCode(m.text) ? hidden(m.text, t("hidden_code")) : <p>{m.text}</p>}
            </div>
          </motion.li>
        ))}
      </ol>
    </article>
  );
}
