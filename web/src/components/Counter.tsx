// Home: the counter (khidki). You fill a slip on the ledge and hand it through
// the window; the machine prints a token; the LED board calls your token when
// Saathi needs you; you come back to the window to collect a stamped receipt.

import { AnimatePresence, motion } from "motion/react";
import { ArrowRight, Car, Droplets, FileText, Mic, Search, Send, Square, TrafficCone, Zap } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { chime, thud } from "../lib/alerts";
import { firstName } from "../lib/fields";
import { relativeShort, tokenOf } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { useSession, type ChatMeta } from "../lib/session";
import { useDictation } from "../lib/speech";
import { isTerminal, type JobResponse } from "../lib/types";
import { Stamp } from "./art";
import { CallBell, ChainPen, CounterWindow, LedBoard, StampPad, WallClock, type ClerkMood } from "./Khidki";
import { StatusMark } from "./StatusMark";

type Group = "need" | "progress" | "done";

function groupOf(c: ChatMeta): Group {
  if (c.lastStatus && !isTerminal(c.lastStatus)) return c.lastStatus === "WAITING_USER" ? "need" : "progress";
  if (c.lastStatus) return c.lastRole === "user" ? "progress" : "done";
  return c.lastRole === "assistant" ? "need" : "progress";
}

function refOf(job: JobResponse): string | null {
  const r = job.result?.reference_id;
  return typeof r === "string" && r.trim() ? r.trim() : null;
}

const SERVICE_ICON: Record<string, ReactNode> = {
  challan: <Car size={16} />,
  electricity: <Zap size={16} />,
  water: <Droplets size={16} />,
  civic: <TrafficCone size={16} />,
  papers: <FileText size={16} />,
  track: <Search size={16} />,
};

const wait = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

export function Counter({
  onSubmit,
  creating,
  error,
  onOpen,
  onOpenReceipts,
}: {
  /** Opens a new request for this slip; resolves to its conversation id. */
  onSubmit: (text: string) => Promise<string | null>;
  creating: boolean;
  error: string | null;
  onOpen: (conversationId: string) => void;
  onOpenReceipts: () => void;
}) {
  const { t, s, lang, ui } = useI18n();
  const { api, access, user, chats, updateChat, prefs } = useSession();
  // The public version has its own sample slips: tasks a visitor can do with their own details.
  const guest = access === "guest";
  const categories = guest ? s.guest_categories : s.categories;
  const [text, setText] = useState("");
  const [service, setService] = useState<string | null>(null);
  const [phase, setPhase] = useState<"idle" | "handing" | "printing">("idle");
  const [printed, setPrinted] = useState<string | null>(null);
  const [turn, setTurn] = useState(0);
  const box = useRef<HTMLTextAreaElement>(null);
  const name = firstName(user?.profile ?? {});

  // Keep the board honest while nobody is at the window: re-check running tasks.
  const chatsRef = useRef(chats);
  chatsRef.current = chats;
  const soundRef = useRef(prefs.sound);
  soundRef.current = prefs.sound;
  useEffect(() => {
    if (!api) return;
    let alive = true;
    const tick = async () => {
      if (document.hidden) return;
      const running = chatsRef.current.filter((c) => c.lastJobId && c.lastStatus && !isTerminal(c.lastStatus)).slice(0, 5);
      await Promise.allSettled(
        running.map(async (c) => {
          const job = await api.getJob(c.lastJobId!, c.conversationId);
          if (!alive) return;
          if (job.status === "WAITING_USER" && c.lastStatus !== "WAITING_USER" && soundRef.current) chime("need");
          updateChat(c.conversationId, {
            lastStatus: job.status,
            lastPending: job.status === "WAITING_USER" ? (job.pending?.type ?? null) : null,
            lastRef: isTerminal(job.status) ? refOf(job) : (c.lastRef ?? null),
            ...(isTerminal(job.status) ? { lastRole: "assistant" as const } : {}),
          });
        }),
      );
    };
    void tick();
    const id = window.setInterval(() => void tick(), 3000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [api, updateChat]);

  const base = useRef("");
  const spoken = useRef("");
  const dictation = useDictation(ui, (finalText, interim) => {
    spoken.current += finalText;
    setText([base.current, spoken.current + interim].filter(Boolean).join(" ").replace(/\s+/g, " "));
  });

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.max(84, Math.min(el.scrollHeight, 210))}px`;
  }, [text]);

  const files = useMemo(() => chats.filter((c) => c.title), [chats]);
  const groups: Record<Group, ChatMeta[]> = { need: [], progress: [], done: [] };
  for (const c of files) groups[groupOf(c)].push(c);
  const active = [...groups.need, ...groups.progress];

  // The board shows one live token at a time, like the real thing.
  useEffect(() => {
    const id = window.setInterval(() => setTurn((x) => x + 1), 2800);
    return () => window.clearInterval(id);
  }, []);
  const shown = active.length ? active[turn % active.length]! : null;
  const shownGroup = shown ? groupOf(shown) : null;

  const busy = creating || phase !== "idle";
  const ready = !!text.trim() && text.length <= 4000 && !busy;

  // Handing over: stamp, the slip goes through the slot, the machine prints a token.
  const submit = async () => {
    if (!ready) return;
    if (dictation.listening) dictation.stop();
    setPhase("handing");
    if (prefs.sound) window.setTimeout(thud, 170);
    const opening = onSubmit(text.trim());
    await wait(700);
    const id = await opening;
    if (!id) {
      setPhase("idle");
      return;
    }
    setPrinted(tokenOf(id));
    setPhase("printing");
    await wait(1500);
    onOpen(id);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit();
    }
  };

  const mood: ClerkMood = phase !== "idle" ? "working" : groups.need.length ? "calling" : groups.progress.length ? "working" : "idle";
  const speech =
    phase === "printing"
      ? t("token_printing")
      : phase === "handing"
        ? t("clerk_working")
        : groups.need[0]
          ? t("clerk_calling", { token: tokenOf(groups.need[0].conversationId) })
          : groups.progress.length
            ? t("clerk_working")
            : t("clerk_greet", { name: name ? `, ${name}` : "" });

  const openService = categories.find((c) => c.id === service);
  const tickets = [...groups.need, ...groups.progress, ...groups.done.slice(0, 6)];

  return (
    <main className="k-scene">
      {/* ---- the wall: token board, clock, services, the window, notices ---- */}
      <section className="k-wall">
        <div className="k-wall-inner">
          <div className="k-top">
            <LedBoard>
              <div className="k-led-line small">{shown ? t("led_now") : s.kendra}</div>
              <div className="k-led-line big">
                <AnimatePresence mode="wait">
                  <motion.span key={shown?.conversationId ?? "none"} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.25 }}>
                    {shown ? tokenOf(shown.conversationId) : "• • •"}
                  </motion.span>
                </AnimatePresence>
              </div>
              {shown ? (
                <div className={`k-led-line${shownGroup === "need" ? " blink" : ""}`}>{shownGroup === "need" ? t("led_window") : t("led_processing")}</div>
              ) : (
                <div className="k-led-line k-ticker">
                  <span>
                    {t("led_welcome")} · {t("notice_hours")} · {t("notice_touts")}
                  </span>
                </div>
              )}
            </LedBoard>
            <WallClock />
          </div>

          <div className="k-mid">
            <aside className="k-services">
              <h2>{t("services_title")}</h2>
              <ul>
                {categories.map((c) => (
                  <li key={c.id}>
                    <button className={service === c.id ? "on" : ""} aria-expanded={service === c.id} onClick={() => setService(service === c.id ? null : c.id)}>
                      {SERVICE_ICON[c.id]}
                      <span>{c.label}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </aside>

            <CounterWindow mood={mood} speech={speech} plate={t("counter_no")} slotBusy={phase === "handing"} />

            <aside className="k-notice">
              <h2>{t("notice_title")}</h2>
              <p className="k-pin n1">{t("ob_vault_title")}</p>
              <p className="k-pin n2">{t("notice_hours")}</p>
              <p className="k-pin n3">{t("notice_touts")}</p>
            </aside>
          </div>

          <AnimatePresence initial={false} mode="wait">
            {openService && (
              <motion.ul key={openService.id} className="k-samples" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.25 }}>
                {openService.items.map((item, i) => (
                  <motion.li key={item} initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0, rotate: i % 2 ? 0.7 : -0.7 }} transition={{ delay: i * 0.05 }}>
                    <button
                      onClick={() => {
                        setText(item);
                        setService(null);
                        box.current?.focus();
                        box.current?.scrollIntoView({ block: "center", behavior: "smooth" });
                      }}
                    >
                      {item}
                    </button>
                  </motion.li>
                ))}
              </motion.ul>
            )}
          </AnimatePresence>
        </div>
      </section>

      {/* ---- the counter ledge: token machine and the slip ---- */}
      <section className="k-ledge">
        <div className="k-ledge-inner">
          <div className="k-ledge-side">
          <div className={`k-dispenser${phase === "printing" ? " printing" : ""}`} aria-hidden={phase !== "printing"}>
            <span className="k-dispenser-top">{t("token")}</span>
            <span className="k-dispenser-light" />
            <span className="k-dispenser-mouth" />
            <AnimatePresence>
              {phase === "printing" && printed && (
                <motion.div className="k-ticket k-ticket-fresh" initial={{ y: "-100%", clipPath: "inset(100% 0 0 0)" }} animate={{ y: "0%", clipPath: "inset(0% 0 0 0)" }} exit={{ opacity: 0 }} transition={{ duration: 0.95, ease: [0.3, 0.1, 0.3, 1] }}>
                  <span className="k-ticket-head">{t("token")}</span>
                  <b>{printed}</b>
                  <span className="k-ticket-status">{t("led_wait")}</span>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
            <div className="k-props">
              <CallBell ringing={groups.need.length > 0} onRing={() => prefs.sound && chime("need")} label={t("set_alerts")} />
              <StampPad />
            </div>
          </div>
          <ChainPen />

          <motion.div
            className={`slip k-form${ready ? " ready" : ""}`}
            initial={{ opacity: 0, y: 18 }}
            animate={phase !== "idle" ? { opacity: [1, 1, 0], y: [0, 0, -150], scaleY: [1, 1, 0.5], scaleX: [1, 0.99, 0.8] } : { opacity: 1, y: 0, scaleX: 1, scaleY: 1 }}
            transition={phase !== "idle" ? { duration: 0.75, times: [0, 0.55, 1], ease: "easeIn" } : { type: "spring", stiffness: 220, damping: 22 }}
          >
            <div className="slip-head">
              <span className="slip-title">
                {t("form_no")} · {t("slip_title")}
              </span>
              <span className="slip-to">{t("slip_to")}</span>
            </div>
            {guest && <p className="slip-guest">{t("guest_hint")}</p>}
            <textarea ref={box} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKey} placeholder={dictation.listening ? t("mic_listening") : t("slip_ph")} aria-label={t("slip_ph")} maxLength={4200} readOnly={busy} autoFocus />
            <div className="slip-foot">
              <span className={`slip-hint${error ? " is-error" : ""}`}>{error ?? t("slip_hint")}</span>
              {dictation.supported && (
                <button
                  type="button"
                  className={`mic-btn${dictation.listening ? " on" : ""}`}
                  aria-label={dictation.listening ? t("mic_stop") : t("mic_start")}
                  title={dictation.listening ? t("mic_stop") : t("mic_start")}
                  onClick={() => {
                    if (dictation.listening) return dictation.stop();
                    base.current = text.trim();
                    spoken.current = "";
                    dictation.start();
                  }}
                >
                  {dictation.listening ? <Square size={15} fill="currentColor" /> : <Mic size={19} />}
                </button>
              )}
              <motion.button className="btn btn-primary btn-lg slip-send" disabled={!ready} onClick={() => void submit()} whileTap={{ scale: 0.96 }}>
                <Send size={17} />
                {busy ? t("slip_sending") : t("slip_send")}
              </motion.button>
            </div>
            <AnimatePresence>
              {phase === "handing" && (
                <motion.div className="slip-stamp" initial={{ scale: 2.6, opacity: 0, rotate: 10 }} animate={{ scale: 1, opacity: 1, rotate: -9 }} transition={{ delay: 0.05, type: "spring", stiffness: 600, damping: 20 }}>
                  <Stamp label={t("stamp_received")} tone="received" />
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        </div>
      </section>

      {/* ---- your tokens ---- */}
      <section className="k-tokens">
        <div className="k-tokens-inner">
          <h2>
            {t("your_tokens")}
            {groups.done.length > 0 && (
              <button className="link-btn" onClick={onOpenReceipts}>
                {t("all_receipts")} <ArrowRight size={14} />
              </button>
            )}
          </h2>
          {tickets.length === 0 ? (
            <p className="k-tokens-empty">{t("no_tokens")}</p>
          ) : (
            <div className="k-rail">
              <AnimatePresence initial={false}>
                {tickets.map((c) => {
                  const g = groupOf(c);
                  return (
                    <motion.button key={c.conversationId} layout className={`k-ticket is-${g}`} onClick={() => onOpen(c.conversationId)} initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} whileHover={{ y: -5, rotate: -1 }}>
                      <span className="k-ticket-head">{t("token")}</span>
                      <b>{tokenOf(c.conversationId)}</b>
                      <span className="k-ticket-title">{c.title}</span>
                      <span className="k-ticket-status">
                        <StatusMark status={c.lastStatus} />
                        {g === "need" ? (c.lastPending ? t(`j_need_${c.lastPending}` as "j_need_OTP") : t("need_reply")) : g === "done" && c.lastRef ? <code>{c.lastRef}</code> : c.lastStatus ? t(`j_status_${c.lastStatus}` as "j_status_DONE") : t("led_processing")}
                      </span>
                      <span className="k-ticket-time">{relativeShort(c.updatedAt, lang)}</span>
                    </motion.button>
                  );
                })}
              </AnimatePresence>
            </div>
          )}
        </div>
      </section>
    </main>
  );
}
