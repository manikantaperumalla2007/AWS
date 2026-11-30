// The papers that lie on the ledge of an open request, one at a time, and the
// one sentence Saathi says above them. Every paper has the same anatomy: a
// headline, a timer line when the 15 minute limit applies, a body, and at most
// one full-width button. (The slips with special controls are in Composer.tsx,
// the stamped receipt in Receipt.tsx.)

import { AnimatePresence, motion } from "motion/react";
import { BellRing, Check, CircleExclamationPoint, RotateCcw } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useI18n } from "../lib/i18n";
import { stepOf } from "../lib/journey";
import type { ApiMessage, Attachment, JobResponse } from "../lib/types";
import { Stamp } from "./art";
import { FreeText, type QuickReply } from "./Composer";
import { codeDots, isBareCode, RichText, SpeakButton, Thumbs } from "./Messages";

/** Saathi's one sentence: whose turn it is, in the interface language. */
export function SayLine({ icon, text, turn, speakId, speakText }: { icon: ReactNode; text: string; turn: boolean; speakId: string; speakText: string }) {
  return (
    <div className={`k1-say${turn ? " is-turn" : ""}`}>
      <div className="k1-say-text" role="status" aria-live="polite">
        <AnimatePresence mode="wait" initial={false}>
          <motion.p key={text} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }}>
            <span className="k1-say-icon" aria-hidden="true">
              {icon}
            </span>
            <span>{text}</span>
          </motion.p>
        </AnimatePresence>
      </div>
      <SpeakButton labelled id={speakId} text={speakText} />
    </div>
  );
}

/** A paper's headline, and the timer on its own line under it. */
export function PaperHead({ icon, title, timer }: { icon: ReactNode; title: string; timer?: ReactNode }) {
  return (
    <>
      <header className="k1-head">
        <span className="k1-head-icon" aria-hidden="true">
          {icon}
        </span>
        <h2>{title}</h2>
      </header>
      {timer && <p className="k1-timer">{timer}</p>}
    </>
  );
}

/** The token ticket: what you hold while Saathi works. */
export function TokenTicket({
  token,
  request,
  stepLine,
  job,
  slow,
  note,
  notify,
}: {
  token: string;
  /** The person's own words. */
  request: string;
  /** The step in words: a "reading" phrase before there is a task, the current step after. */
  stepLine: string;
  /** The running task, once there is one. Before that the ticket has no dots. */
  job: JobResponse | null;
  slow: boolean;
  /** A free-form sentence the backend sent during the task. */
  note: string | null;
  /** Present while the "want a ping?" tear-off is on offer. */
  notify: (() => void) | null;
}) {
  const { t } = useI18n();
  const step = job ? stepOf(job) : null;
  const count = step ? t("j_step", { n: step.current + 1, total: step.dots.length }) : "";

  return (
    <>
      <header className="k1-ticket-head">
        <h2>
          <small>{t("token")}</small> <b>{token}</b>
        </h2>
        <span className="k1-ticket-stamp">
          <Stamp label={t("stamp_received")} tone="received" />
        </span>
      </header>
      <p className="k1-label">{t("tk_request")}</p>
      <p className="k1-request">{request}</p>

      <div className={`k1-step${step ? "" : " is-reading"}`}>
        <AnimatePresence mode="wait" initial={false}>
          <motion.strong key={stepLine} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }}>
            {stepLine}
          </motion.strong>
        </AnimatePresence>
        {step && (
          <div className="k1-dots-row">
            <ol className="k1-dots" role="img" aria-label={`${count}: ${stepLine}`}>
              {step.dots.map((s, i) => (
                <li key={s.id} className={i < step.current ? "done" : i === step.current ? "now" : ""}>
                  {i < step.current && <Check size={12} strokeWidth={3.5} />}
                </li>
              ))}
            </ol>
            <span aria-hidden="true">{count}</span>
          </div>
        )}
      </div>

      {slow && <p className="k1-fine">{t("tk_slow")}</p>}
      {note && <p className="k1-tasknote">{note}</p>}

      {notify && (
        <div className="k1-tear">
          <p>{t("notify_ask")}</p>
          <button type="button" className="btn btn-ghost" onClick={notify}>
            <BellRing size={16} /> {t("notify_yes")}
          </button>
        </div>
      )}
    </>
  );
}

/** What Saathi wrote to you: a question with an answer box, or a statement with none. */
export function AskChit({
  icon,
  title,
  timer,
  messages,
  quick,
  answer,
  onSend,
  onOpenImage,
  onImageError,
}: {
  icon: ReactNode;
  title: string;
  timer?: ReactNode;
  /** His plain messages since the person last wrote, oldest first. */
  messages: ApiMessage[];
  quick: QuickReply[];
  /** The answer box: its placeholder and button label. Left out when he asked nothing. */
  answer: { placeholder: string; label: string } | null;
  onSend: (text: string) => void;
  onOpenImage: (images: Attachment[], i: number) => void;
  onImageError: () => void;
}) {
  const [text, setText] = useState("");
  return (
    <>
      <PaperHead icon={icon} title={title} timer={timer} />
      {messages.length > 0 && (
        <div className="k1-said">
          {messages.map((m) => (
            <div key={m.sk}>
              <p>
                <RichText text={m.text} />
              </p>
              {m.attachments.length > 0 && <Thumbs images={m.attachments} onOpen={onOpenImage} onError={onImageError} />}
            </div>
          ))}
        </div>
      )}
      {quick.length > 0 && (
        <div className="k1-quick">
          {quick.map((q) => (
            <button key={q.label} type="button" className="btn btn-ghost k1-choice" onClick={() => onSend(q.text)}>
              {q.label}
            </button>
          ))}
        </div>
      )}
      {answer && <FreeText text={text} setText={setText} placeholder={answer.placeholder} submitLabel={answer.label} onSend={onSend} />}
    </>
  );
}

/** A blank chit for the person to write on: a note mid-task, a follow-up, or what is wrong with a form. */
export function NoteChit({
  icon,
  title,
  sub,
  timer,
  draft,
  setDraft,
  placeholder,
  label,
  onSend,
}: {
  icon: ReactNode;
  title: string;
  sub?: string;
  timer?: ReactNode;
  draft: string;
  setDraft: (v: string) => void;
  placeholder: string;
  label: string;
  onSend: (text: string) => void;
}) {
  return (
    <>
      <PaperHead icon={icon} title={title} timer={timer} />
      {sub && <p className="k1-fine">{sub}</p>}
      <FreeText text={draft} setText={setDraft} placeholder={placeholder} submitLabel={label} onSend={onSend} />
    </>
  );
}

/** A message that did not go through, handed back. A bare code is shown as dots. */
export function ReturnedChit({ text, onRetry }: { text: string; onRetry: () => void }) {
  const { t } = useI18n();
  const hidden = isBareCode(text);
  return (
    <>
      <PaperHead icon={<CircleExclamationPoint size={20} />} title={t("unsent_title")} />
      <p className="k1-hand">
        {hidden ? (
          <>
            <span aria-hidden="true">{codeDots(text)}</span>
            <span className="sr-only">{t("hidden_code")}</span>
          </>
        ) : (
          text
        )}
      </p>
      <button type="button" className="btn btn-primary k1-primary" onClick={onRetry}>
        <RotateCcw size={17} /> {t("unsent_retry")}
      </button>
    </>
  );
}

/** The ticket-shaped placeholder shown before the first load. */
export function PaperSkeleton() {
  return (
    <div className="k1-skeleton" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </div>
  );
}
