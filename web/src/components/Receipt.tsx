// A finished task, shown as a paper receipt with a rubber stamp: the result,
// the reference number (copyable), the screenshots "for your records", and
// ways to keep or share it. A task that didn't finish offers "Try again".
// Two looks: "counter" is the one paper on the ledge of an open request;
// "file" is the fuller copy pasted into the record.

import { motion } from "motion/react";
import { Check, CircleCheck, CircleStop, CircleX, Clock, Copy, Download, ExternalLink, Images, IndianRupee, Landmark, RefreshCw, Share2 } from "lucide-react";
import { useState } from "react";
import { formatDuration, formatTime, splitLinks } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { downloadBlob, receiptPng, saveScreenshots, shareText } from "../lib/receipt-file";
import type { ApiMessage, Attachment, JobResponse } from "../lib/types";
import { Stamp } from "./art";
import { RichText, SpeakButton, Thumbs } from "./Messages";

export function receiptRef(job: JobResponse): string | null {
  const r = job.result;
  if (typeof r?.reference_id === "string" && r.reference_id.trim()) return r.reference_id.trim();
  if (typeof r?.ref === "string" && r.ref.trim()) return r.ref.trim();
  return null;
}

export type ReceiptTone = "done" | "failed" | "stopped" | "pay";

export function receiptTone(job: JobResponse): ReceiptTone {
  if (job.result?.paymentHandoff === true) return "pay";
  return job.status === "DONE" ? "done" : job.status === "FAILED" ? "failed" : "stopped";
}

/** Where the person pays: the link the task reported, else the only link in the message. */
function payLink(job: JobResponse, text: string): string | null {
  const reported = job.result?.link;
  if (typeof reported === "string" && /^https?:\/\//i.test(reported.trim())) return reported.trim();
  const links = splitLinks(text).filter((p) => p.href);
  return links.length === 1 ? links[0]!.href! : null;
}

const TONE_ICON = { done: CircleCheck, failed: CircleX, stopped: CircleStop, pay: IndianRupee };

export function Receipt({
  m,
  job,
  onOpenImage,
  onImageError,
  onRetry,
  variant = "file",
  still,
  shots,
}: {
  m: ApiMessage;
  job: JobResponse;
  onOpenImage: (images: Attachment[], i: number) => void;
  onImageError: () => void;
  /** Present when this is the latest task and it didn't finish. */
  onRetry?: () => void;
  variant?: "counter" | "file";
  /** No entrance and no stamp slam: for a receipt that is being looked back at. */
  still?: boolean;
  /** The pictures to keep "for your records" (defaults to everything attached). */
  shots?: Attachment[];
}) {
  const { t, s, lang } = useI18n();
  const [copied, setCopied] = useState(false);
  const [shared, setShared] = useState(false);
  const tone = receiptTone(job);
  const heading = { done: t("r_complete"), failed: t("r_failed"), stopped: t("r_stopped"), pay: t("r_payment") }[tone];
  const stampLabel = { done: t("r_stamp_done"), failed: t("r_stamp_failed"), stopped: t("r_stamp_stopped"), pay: t("r_stamp_pay") }[tone];
  const ref = receiptRef(job);
  const took = formatDuration(new Date(job.updatedAt).getTime() - new Date(job.createdAt).getTime());
  const date = new Date(m.createdAt).toLocaleDateString(lang === "hi" ? "hi-IN" : "en-IN", { day: "numeric", month: "short", year: "numeric" });
  const images = shots ?? m.attachments;
  const stampMotion = {
    initial: still ? false : { scale: 2.4, opacity: 0, rotate: 8 },
    animate: { scale: 1, opacity: 1, rotate: -12 },
    transition: { delay: 0.35, type: "spring" as const, stiffness: 520, damping: 18, mass: 0.9 },
  };

  async function copy() {
    if (!ref) return;
    try {
      await navigator.clipboard.writeText(ref);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* clipboard blocked */
    }
  }

  async function share() {
    const lines = [heading, job.plan.goal, job.plan.authority, ref ? `${t("r_ref")}: ${ref}` : "", "", m.text].filter((x, i) => x || i === 4);
    const result = await shareText(job.plan.goal, lines.join("\n"));
    if (result === "copied") {
      setShared(true);
      window.setTimeout(() => setShared(false), 1600);
    }
  }

  async function save() {
    const blob = await receiptPng({ heading, goal: job.plan.goal, authority: job.plan.authority, refLabel: t("r_ref"), ref, text: m.text, date, jobId: job.jobId, brand: s.brand, tone });
    if (blob) downloadBlob(blob, `saathi-receipt-${ref ?? job.jobId}.png`);
  }

  // ---- the one paper on the ledge: stamp, headline, number, result, one action.
  if (variant === "counter") {
    const Icon = TONE_ICON[tone];
    const finished = tone === "done" || tone === "pay";
    const link = tone === "pay" ? payLink(job, m.text) : null;
    const records = images.length > 0 && (
      <div className="k1-shots">
        <span className="k1-label">{t("for_records")}</span>
        <Thumbs images={images} onOpen={onOpenImage} onError={onImageError} />
        <button type="button" className="k1-small" onClick={() => void saveScreenshots(images, job.jobId)}>
          <Images size={15} /> {t("r_save_shots")}
        </button>
      </div>
    );
    return (
      <div className={`k1-receipt is-${tone}`}>
        <motion.div className="k1-receipt-stamp" {...stampMotion}>
          <Stamp label={stampLabel} tone={tone} sub={date.toUpperCase()} />
        </motion.div>
        <header className="k1-head">
          <span className="k1-head-icon" aria-hidden="true">
            <Icon size={20} />
          </span>
          <h2>{heading}</h2>
        </header>
        <p className="k1-goal">{job.plan.goal}</p>
        <p className="k1-office">{job.plan.authority}</p>

        {ref && (
          <button type="button" className={`k1-ref${copied ? " is-copied" : ""}`} onClick={() => void copy()}>
            <span className="k1-label">{t("r_ref")}</span>
            <code>{ref}</code>
            <span className="k1-ref-copy" aria-live="polite">
              {copied ? <Check size={16} /> : <Copy size={16} />} {copied ? t("copied") : t("copy")}
            </span>
          </button>
        )}

        <p className="k1-text">
          <RichText text={m.text} />
        </p>

        {/* When there is a payment to make, the way to it comes before the pictures. */}
        {tone !== "pay" && records}
        {tone === "pay" && (
          <p className="k1-boxed">
            <IndianRupee size={16} /> {t("r_pay_note")}
          </p>
        )}
        {link && (
          <a className="btn btn-primary k1-primary" href={link} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={17} /> {t("r_pay_open")}
          </a>
        )}
        {tone === "pay" && records}
        {!finished && onRetry && (
          <button type="button" className="btn btn-primary k1-primary" onClick={onRetry}>
            <RefreshCw size={17} /> {t("try_again")}
          </button>
        )}
        {finished && (
          <div className="k1-quiet-row">
            <button type="button" className="k1-small" onClick={() => void save()}>
              <Download size={15} /> {t("r_save")}
            </button>
            <button type="button" className="k1-small" onClick={() => void share()}>
              {shared ? <Check size={15} /> : <Share2 size={15} />} {shared ? t("copied") : t("r_share")}
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <motion.article className={`receipt receipt-${tone}`} initial={still ? false : { opacity: 0, y: 24, rotate: -0.6 }} animate={{ opacity: 1, y: 0, rotate: 0 }} transition={{ type: "spring", stiffness: 220, damping: 24 }}>
      <div className="receipt-paper">
        <header className="receipt-head">
          <span className="receipt-kicker">
            <Landmark size={14} /> {heading}
          </span>
          <h3>{job.plan.goal}</h3>
          <p className="receipt-office">{job.plan.authority}</p>
        </header>

        <motion.div className="receipt-stamp" {...stampMotion}>
          <Stamp label={stampLabel} tone={tone} sub={date.toUpperCase()} />
        </motion.div>

        {ref && (
          <div className="receipt-ref">
            <span>{t("r_ref")}</span>
            <button className="ref-value" onClick={() => void copy()} title={t("copy")}>
              <code>{ref}</code>
              {copied ? <Check size={16} /> : <Copy size={16} />}
              <span className="sr-only">{copied ? t("copied") : t("copy")}</span>
            </button>
          </div>
        )}

        <div className="receipt-divider" />

        <p className="receipt-text">
          <RichText text={m.text} />
        </p>

        {images.length > 0 && (
          <div className="receipt-shots">
            <span className="receipt-label">{t("for_records")}</span>
            <Thumbs images={images} onOpen={onOpenImage} onError={onImageError} big />
          </div>
        )}

        <div className="receipt-actions">
          {onRetry && (
            <button className="btn btn-primary" onClick={onRetry}>
              <RefreshCw size={15} /> {t("try_again")}
            </button>
          )}
          <button className="btn btn-ghost" onClick={() => void share()}>
            {shared ? <Check size={15} /> : <Share2 size={15} />} {shared ? t("copied") : t("r_share")}
          </button>
          <button className="btn btn-ghost" onClick={() => void save()}>
            <Download size={15} /> {t("r_save")}
          </button>
          {images.length > 0 && (
            <button className="btn btn-ghost" onClick={() => void saveScreenshots(images, job.jobId)}>
              <Images size={15} /> {t("r_save_shots")}
            </button>
          )}
        </div>

        <footer className="receipt-foot">
          <span>
            <Clock size={13} /> {t("j_took", { t: took })}
          </span>
          <span className="mono">#{job.jobId}</span>
          <span>
            <SpeakButton id={m.sk} text={m.text} /> {formatTime(m.createdAt, lang)}
          </span>
        </footer>
      </div>
      <div className="receipt-edge" aria-hidden="true" />
    </motion.article>
  );
}
