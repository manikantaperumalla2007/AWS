// "Behind the scenes": the job log (GET /jobs/{id}/events) as a live timeline.
// "Simple" tells the story in everyday words; "Technical" shows the raw log,
// one lane per actor. The backend already hides OTPs ([hidden]) and personal
// details ({{field}}), so both are safe to show on screen.

import { AnimatePresence, motion } from "motion/react";
import { Bot, Cog, Globe, Lock, Sparkles, User, X } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { fieldLabel } from "../lib/fields";
import { formatTime } from "../lib/format";
import { useI18n, type I18n, type StringKey } from "../lib/i18n";
import { load, save } from "../lib/storage";
import { isTerminal, type Api, type ApiJobEvent, type JobResponse } from "../lib/types";
import { useJobEvents } from "../lib/useConversation";
import { StatusMark } from "./StatusMark";
import { Segmented } from "./ui";

const ACTORS: Record<string, { icon: ReactNode; label: StringKey; tone: string }> = {
  router: { icon: <Sparkles size={14} />, label: "bs_from_router", tone: "indigo" },
  instinct: { icon: <Globe size={14} />, label: "bs_from_instinct", tone: "marigold" },
  user: { icon: <User size={14} />, label: "bs_from_user", tone: "leaf" },
  system: { icon: <Cog size={14} />, label: "bs_from_system", tone: "slate" },
};

type View = "simple" | "technical";

/** Text after the "STATUS:" / "FAILED: CODE" style prefix. */
const afterPrefix = (text: string) => text.replace(/^[A-Z_]+(\[[A-Z_]+\])?\s*:\s*/, "").trim();

/** One log event as an everyday sentence, or null when it isn't worth a line. */
function plain(e: ApiJobEvent, t: I18n["t"]): string | null {
  const need = typeof e.meta?.needType === "string" ? e.meta.needType : "";
  switch (e.kind) {
    case "PLAN":
      return t("pl_plan", { text: e.text });
    case "TASK_SENT":
      return t("pl_task");
    case "STATUS":
      return afterPrefix(e.text) || null;
    case "IMPROVISED":
      return t("pl_improvised", { text: afterPrefix(e.text) });
    case "NEED_INPUT":
      if (need === "OTP" || need === "CAPTCHA" || need === "CONSENT" || need === "PAYMENT") return t(`pl_need_${need}` as "pl_need_OTP");
      return need === "CONFIRM_SUBMIT" ? null : t("pl_need_other");
    case "PAYMENT_READY":
      return t("pl_need_PAYMENT");
    case "USER_REPLY":
      return t("pl_user_private");
    case "USER_ANSWER":
      return t("pl_user");
    case "REPLY_TO_AGENT":
      return t("pl_reply");
    case "ASK_USER":
      return t("pl_ask");
    case "IMAGE":
      return t("pl_image");
    case "DONE":
      return t("pl_done");
    case "SUPERVISOR":
      return e.meta?.verified === true ? t("pl_verified") : null;
    case "FINAL_TO_USER":
      return t("pl_final");
    case "FAILED":
      return t("pl_failed", { text: (typeof e.meta?.reason === "string" && e.meta.reason) || afterPrefix(e.text).replace(/^[A-Z_]+\s+/, "") });
    case "TIMEOUT":
      return t("pl_timeout");
    default:
      return null;
  }
}

export function Backstage({
  open,
  onClose,
  api,
  jobs,
  latestJobId,
}: {
  open: boolean;
  onClose: () => void;
  api: Api;
  jobs: Record<string, JobResponse>;
  latestJobId: string | null;
}) {
  const { t, lang } = useI18n();
  const [picked, setPicked] = useState<string | null>(null);
  const [view, setView] = useState<View>(() => load<View>("saathi.backstage.view", "simple"));
  const jobId = picked && jobs[picked] ? picked : latestJobId;
  const job = jobId ? jobs[jobId] : undefined;
  const live = open && !!job && !isTerminal(job.status);
  const events = useJobEvents(api, open ? jobId : null, live, job?.conversationId);
  const jobList = useMemo(() => Object.values(jobs).sort((a, b) => a.createdAt.localeCompare(b.createdAt)), [jobs]);
  const rows = useMemo(() => {
    if (view === "technical") return events.map((e) => ({ e, text: null as string | null }));
    return events.map((e) => ({ e, text: plain(e, t) })).filter((r) => r.text);
  }, [events, view, t]);

  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [rows.length]);

  useEffect(() => setPicked(null), [latestJobId]);

  return (
    <>
      <div className={`backstage-scrim${open ? " open" : ""}`} onClick={onClose} />
      <aside className={`backstage${open ? " open" : ""}`} aria-hidden={!open} inert={!open}>
        <header className="bs-head">
          <div>
            <h2>
              <Bot size={18} /> {t("bs_title")}
              {live && (
                <span className="live-tag">
                  <i /> LIVE
                </span>
              )}
            </h2>
            <p>{t("bs_sub")}</p>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label={t("close")}>
            <X size={18} />
          </button>
        </header>

        <div className="bs-controls">
          <Segmented<View>
            label={t("bs_title")}
            value={view}
            onChange={(v) => {
              setView(v);
              save("saathi.backstage.view", v);
            }}
            options={[
              { value: "simple", label: t("bs_simple") },
              { value: "technical", label: t("bs_technical") },
            ]}
          />
        </div>

        {jobList.length > 1 && (
          <div className="bs-jobs" role="tablist" aria-label={t("bs_job")}>
            {jobList.map((j) => (
              <button key={j.jobId} role="tab" aria-selected={j.jobId === jobId} className={j.jobId === jobId ? "on" : ""} onClick={() => setPicked(j.jobId)}>
                <StatusMark status={j.status} />#{j.jobId}
              </button>
            ))}
          </div>
        )}

        <div
          className="bs-scroll"
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
        >
          {!job ? (
            <div className="bs-empty">
              <div className="bs-empty-art" aria-hidden="true">
                {Object.values(ACTORS).map((a, i) => (
                  <span key={i} className={`actor tone-${a.tone}`}>
                    {a.icon}
                  </span>
                ))}
              </div>
              <p>{t("bs_empty")}</p>
            </div>
          ) : (
            <ol className={`bs-list bs-${view}`}>
              <AnimatePresence initial={false}>
                {rows.map(({ e, text }) => (
                  <EventRow key={e.sk} e={e} simple={text} lang={lang} label={t(ACTORS[e.from]?.label ?? "bs_from_system")} />
                ))}
              </AnimatePresence>
              {live && (
                <li className="bs-pulse">
                  <span />
                </li>
              )}
            </ol>
          )}
        </div>
      </aside>
    </>
  );
}

function EventRow({ e, simple, lang, label }: { e: ApiJobEvent; simple: string | null; lang: "en" | "hi"; label: string }) {
  const [expanded, setExpanded] = useState(false);
  const actor = ACTORS[e.from] ?? ACTORS.system!;
  if (simple !== null) {
    return (
      <motion.li className={`ev ev-simple tone-${actor.tone}`} initial={{ opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} transition={{ type: "spring", stiffness: 380, damping: 32 }}>
        <span className="ev-node">{actor.icon}</span>
        <div className="ev-body">
          <p className="ev-plain">{simple}</p>
          <time>{formatTime(e.at, lang)}</time>
        </div>
      </motion.li>
    );
  }
  const text = e.text || summarizeMeta(e);
  const long = text.length > 220;
  return (
    <motion.li className={`ev tone-${actor.tone}`} initial={{ opacity: 0, x: 16 }} animate={{ opacity: 1, x: 0 }} transition={{ type: "spring", stiffness: 380, damping: 32 }}>
      <span className="ev-node">{actor.icon}</span>
      <div className="ev-body">
        <div className="ev-top">
          <span className="ev-actor">{label}</span>
          <span className="ev-kind">{e.kind.replace(/_/g, " ")}</span>
          <time>{formatTime(e.at, lang)}</time>
        </div>
        {text && (
          <p className={`ev-text${long && !expanded ? " clamp" : ""}`} onClick={() => long && setExpanded((x) => !x)}>
            <Highlighted text={text} lang={lang} />
          </p>
        )}
      </div>
    </motion.li>
  );
}

/** Shows {{field}} placeholders and [hidden] values as small privacy chips. */
function Highlighted({ text, lang }: { text: string; lang: "en" | "hi" }) {
  const parts = text.split(/(\{\{[a-z0-9_]+\}\}|\[hidden\]|\[not stored\])/g);
  return (
    <>
      {parts.map((p, i) => {
        const field = /^\{\{([a-z0-9_]+)\}\}$/.exec(p)?.[1];
        if (field)
          return (
            <span key={i} className="ph-chip" title={`{{${field}}}`}>
              {fieldLabel(field, lang)}
            </span>
          );
        if (p === "[hidden]" || p === "[not stored]")
          return (
            <span key={i} className="ph-chip ph-hidden">
              <Lock size={10} /> {p.slice(1, -1)}
            </span>
          );
        return <Fragment key={i}>{p}</Fragment>;
      })}
    </>
  );
}

function summarizeMeta(e: ApiJobEvent): string {
  const m = e.meta ?? {};
  if (e.kind === "STAGE") return "";
  if (typeof m.s3Key === "string") return `📷 ${m.s3Key.split("/").pop()}`;
  if (typeof m.type === "string") return String(m.type);
  if (typeof m.action === "string") return String(m.action);
  return "";
}
