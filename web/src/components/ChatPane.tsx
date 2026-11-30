// One request, at the window: "ek khidki, ek parchi" (one window, one paper).
//  - The window: Saathi behind the bars. He acts out what is happening (writing
//    while he works, a raised hand when he needs you, the stamp when done).
//  - His sentence: one short line under the sill that always answers "do I
//    need to do anything?".
//  - The ledge: exactly one paper. Your token ticket while he works, a slip to
//    fill when he needs you, or the stamped receipt when he is done.
// Everything else (history, the log, earlier receipts) is behind "Full record".

import { AnimatePresence, motion } from "motion/react";
import { ArrowLeft, BookOpenText, Check, CircleExclamationPoint, ClipboardList, Hand, Hourglass, Image as ImageIcon, IndianRupee, KeyRound, MessageCircle, MessageCircleQuestionMark, PenLine, ShieldQuestionMark, Square, StickyNote, WifiOff, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { askNotificationPermission, notificationState, thud, useJobAlerts } from "../lib/alerts";
import { firstName } from "../lib/fields";
import { dayKey, dayLabel, isHolding, quoted, shorten, stageOf, tokenOf } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { stepOf } from "../lib/journey";
import { REC } from "../lib/rec";
import { useSession, type ChatMeta } from "../lib/session";
import { stopSpeaking } from "../lib/speech";
import { isTerminal, type Api, type ApiMessage, type Attachment, type JobResponse, type Profile } from "../lib/types";
import { useConversation, type LocalMessage } from "../lib/useConversation";
import { useNow } from "../lib/useNow";
import { Backstage } from "./Backstage";
import { CaptchaPanel, ConsentPanel, Countdown, DetailsPanel, OtpPanel, panelMotion, type QuickReply } from "./Composer";
import { CounterWindow, type ClerkMood } from "./Khidki";
import { Lightbox } from "./Lightbox";
import { isBareCode } from "./Messages";
import { AskChit, NoteChit, PaperHead, PaperSkeleton, ReturnedChit, SayLine, TokenTicket } from "./Papers";
import { Receipt, receiptRef, receiptTone } from "./Receipt";
import { RecordSheet } from "./RecordSheet";
import type { RegisterItem } from "./Register";

// The backend's fixed wording (packages/shared/src/extra-templates.ts), used to
// offer buttons or a form instead of free typing.
const STUCK = ["I'm stuck going back and forth with the website. Should I keep trying, or stop here?", "Website pe baar baar atak raha hoon. Aage try karun ya yahin rok dun?"];
const NEED_DETAILS = [/^To do this I need a few details: (.+)\. Can you send them\?$/, /^Iske liye kuch details chahiye: (.+)\. Bhej doge\?$/];
const ASKS_PLACE = /\b(state|city|district|town|shehar|shahar|sheher|rajya|zila|jila)\b|राज्य|शहर|ज़िला|जिला/i;

/** A paper lies on the ledge at least this long, so polling flips do not make papers shuttle. */
const PAPER_MIN_MS = 600;
/** How long "Got it" stays in the bubble after you hand something over. */
const GOT_IT_MS = 6000;
/** After this long with no reply the ticket stops saying "reading" and offers a way to write. */
const PATIENCE_MS = 90_000;

/** Labels the assistant asked for in a "need details" message, if it is one. */
function neededLabels(text: string): string[] | null {
  for (const re of NEED_DETAILS) {
    const list = re.exec(text.trim())?.[1];
    if (list) return list.split(/,| and | aur /).map((x) => x.trim()).filter(Boolean);
  }
  return null;
}

/** Reveals newly arrived messages one at a time instead of all at once. */
function useStaggered<T>(list: T[], ready: boolean, gap = 480): T[] {
  const [shown, setShown] = useState(0);
  const started = useRef(false);
  const lastReveal = useRef(0);
  useEffect(() => {
    if (!ready) return;
    if (!started.current) {
      started.current = true;
      setShown(list.length);
      return;
    }
    if (shown >= list.length) {
      if (shown > list.length) setShown(list.length);
      return;
    }
    const wait = Math.max(0, gap - (Date.now() - lastReveal.current));
    const id = window.setTimeout(() => {
      lastReveal.current = Date.now();
      setShown((n) => n + 1);
    }, wait);
    return () => window.clearTimeout(id);
  }, [list.length, shown, ready, gap]);
  return shown >= list.length ? list : list.slice(0, shown);
}

/** Cycles through phrases while `active` (what the clerk mutters as he reads your slip). */
function useRotating(phrases: string[], active: boolean): string {
  const [i, setI] = useState(0);
  useEffect(() => {
    if (!active) return;
    setI(0);
    const id = window.setInterval(() => setI((x) => (x + 1) % phrases.length), 2600);
    return () => window.clearInterval(id);
  }, [active, phrases.length]);
  return phrases[i % phrases.length]!;
}

/**
 * Holds back a change of paper until the one on the ledge has been there for
 * `ms`. While the key is unchanged the newest value passes straight through.
 */
function useSettled<T extends { key: string }>(next: T, ms: number): T {
  const [shownKey, setShownKey] = useState(next.key);
  const since = useRef(Date.now());
  const held = useRef(next);
  if (next.key === shownKey) held.current = next;
  useEffect(() => {
    if (next.key === shownKey) return;
    const id = window.setTimeout(
      () => {
        since.current = Date.now();
        setShownKey(next.key);
      },
      Math.max(0, ms - (Date.now() - since.current)),
    );
    return () => window.clearTimeout(id);
  }, [next.key, shownKey, ms]);
  return held.current;
}

type Composing = "note" | "followup" | "stuck";

/** The one paper on the ledge. */
type Paper =
  | { kind: "loading" }
  | { kind: "returned"; local: LocalMessage }
  | { kind: "slip"; type: "OTP" | "CAPTCHA" | "CONSENT" }
  | { kind: "details"; labels: string[] }
  | { kind: "ask" }
  | { kind: "note"; why: Composing }
  | { kind: "ticket" }
  | { kind: "receipt" };

/** Everything that changes together when the paper changes. */
interface Scene {
  key: string;
  kind: Paper["kind"];
  cls: string;
  node: ReactNode;
  say: { icon: ReactNode; text: string; turn: boolean };
  /** What "Listen" reads after the sentence: the words on the paper. */
  paperText: string;
  mood: ClerkMood;
  /** The one quiet button under the paper, if any. */
  more: { label: string; onClick: () => void } | null;
  jobId: string | null;
  thud: boolean;
}

export function ChatPane({
  api,
  chat,
  onBack,
  firstMessage,
  onFirstSent,
  backstageOpen,
  onToggleBackstage,
}: {
  api: Api;
  chat: ChatMeta;
  onBack: () => void;
  /** The request slip handed over at the counter: sent as this request's first message. */
  firstMessage: string | null;
  onFirstSent: () => void;
  backstageOpen: boolean;
  onToggleBackstage: () => void;
}) {
  const { t, s, lang } = useI18n();
  const { updateChat, saveReceipt, prefs, setPrefs, user, access, connectPublic } = useSession();
  const view = useConversation(api, chat.conversationId, { savedNotStarted: t("saved_not_started") });
  const { local, jobs, latestJob } = view;
  const messages = useStaggered(view.messages, view.loaded);
  const now = useNow(1000);
  const [lightbox, setLightbox] = useState<{ images: Attachment[]; index: number } | null>(null);
  const [flying, setFlying] = useState<{ id: number; text: string } | null>(null);
  const [slotBusy, setSlotBusy] = useState(false);
  const [composing, setComposing] = useState<Composing | null>(null);
  const [draft, setDraft] = useState("");
  const [stuckFor, setStuckFor] = useState<string | null>(null);
  const [recordOpen, setRecordOpen] = useState(false);
  const [answered, setAnswered] = useState<{ key: string; at: number } | null>(null);
  const [gotIt, setGotIt] = useState<{ at: number; otp: boolean } | null>(null);
  const [recordBump, setRecordBump] = useState(0);
  const [handedAt, setHandedAt] = useState(0);

  useJobAlerts(latestJob, { sound: prefs.sound, notify: prefs.notify }, { needTitle: t("notif_need"), need: (type) => t(`j_need_${type}` as "j_need_OTP"), done: t("notif_done"), failed: t("notif_failed") });

  // The whole record, for "Full record".
  const items = useMemo<RegisterItem[]>(() => buildItems(messages, jobs, lang, t("today"), t("yesterday")), [messages, jobs, lang, t]);

  // Keep the counter's ticket and "My receipts" in sync.
  useEffect(() => {
    const firstUser = view.messages.find((m) => m.role === "user");
    const last = view.messages.at(-1);
    const patch: Partial<ChatMeta> = {};
    if (firstUser && !chat.title) patch.title = shorten(firstUser.text, 64);
    if (last) {
      patch.updatedAt = last.createdAt;
      patch.lastRole = last.role;
    }
    if (latestJob) {
      patch.lastJobId = latestJob.jobId;
      patch.lastStatus = latestJob.status;
      patch.lastPending = latestJob.status === "WAITING_USER" ? (latestJob.pending?.type ?? null) : null;
      if (isTerminal(latestJob.status)) patch.lastRef = receiptRef(latestJob);
    }
    if (Object.keys(patch).length) updateChat(chat.conversationId, patch);

    for (const job of Object.values(jobs)) {
      if (!isTerminal(job.status)) continue;
      const final = [...view.messages].reverse().find((m) => m.role === "assistant" && m.jobId === job.jobId && !stageOf(m.text) && !isHolding(m.text));
      if (!final) continue;
      saveReceipt({
        jobId: job.jobId,
        conversationId: chat.conversationId,
        goal: job.plan.goal,
        authority: job.plan.authority,
        status: job.status,
        ref: receiptRef(job),
        payment: job.result?.paymentHandoff === true,
        at: final.createdAt,
        text: shorten(final.text, 280),
      });
    }
  }, [view.messages, jobs, latestJob, chat.conversationId, chat.title, updateChat, saveReceipt]);

  // --- where things stand
  const token = tokenOf(chat.conversationId);
  const live = !!latestJob && !isTerminal(latestJob.status);
  const pending = latestJob?.status === "WAITING_USER" ? latestJob.pending : null;
  // A message already names a task whose details have not been fetched yet (each poll reads
  // messages first, then the task). Until they arrive the ticket stays where it is.
  const jobMissing = view.loaded && !latestJob && view.messages.some((m) => m.jobId);
  const lastMsg = messages.at(-1);
  const lastAssistant = lastMsg?.role === "assistant" ? lastMsg : undefined;
  const finalOfLatest = latestJob && isTerminal(latestJob.status) && lastAssistant && lastAssistant.jobId === latestJob.jobId && !stageOf(lastAssistant.text) && !isHolding(lastAssistant.text) ? lastAssistant : null;
  const lastRole = local.length ? "user" : lastMsg?.role;
  const sending = local.some((m) => m.status === "sending");
  const failedLocal = local.find((m) => m.status === "failed") ?? null;
  // The task has ended but its closing message has not arrived yet.
  const awaitingFinal = !!latestJob && isTerminal(latestJob.status) && !finalOfLatest && lastMsg?.role === "assistant" && lastMsg.jobId === latestJob.jobId;
  // His plain messages since the person last wrote (never progress or holding lines).
  const said = useMemo(() => {
    const out: ApiMessage[] = [];
    for (let i = messages.length - 1; i >= 0 && messages[i]!.role === "assistant"; i--) {
      const m = messages[i]!;
      if (!stageOf(m.text) && !isHolding(m.text)) out.unshift(m);
    }
    return out.slice(-3);
  }, [messages]);

  // --- shortcuts for answering: buttons, or a form for missing details.
  const answerable = !jobMissing && !local.length && lastAssistant && (!latestJob || isTerminal(latestJob.status) || pending?.type === "ROUTER_QUESTION");
  const needDetails = answerable ? neededLabels(lastAssistant.text) : null;
  const quick = useMemo<QuickReply[]>(() => {
    if (!answerable || needDetails) return [];
    const text = lastAssistant.text.trim();
    if (STUCK.includes(text)) {
      return [
        { label: t("qr_keep"), text: t("qr_keep_text") },
        { label: t("qr_stop"), text: t("qr_stop_text") },
      ];
    }
    const place = savedPlace(user?.profile ?? {});
    if (place && !lastAssistant.jobId && text.includes("?") && ASKS_PLACE.test(text)) return [{ label: place, text: t("qr_place", { place }) }];
    return [];
  }, [answerable, needDetails, lastAssistant, t, user]);

  // --- which ask is open, and which paper that puts on the ledge
  const askKey = pending ? `${latestJob!.jobId}:${pending.askedAt}` : needDetails ? `details:${lastAssistant!.sk}` : null;
  // An ask the person just answered stays closed until the job moves on (or 20s pass, in case the backend reopens it).
  const askClosed = !!answered && answered.key === askKey && now - answered.at < 20_000 && !failedLocal;
  const openPending = pending && !askClosed ? pending : null;
  // The prompt for THIS ask only: never an older message (a captcha is held back until its picture arrives).
  const promptForAsk = pending
    ? [...messages].reverse().find((m) => m.role === "assistant" && m.jobId === latestJob!.jobId && !stageOf(m.text) && !isHolding(m.text) && Date.parse(m.createdAt) >= Date.parse(pending.askedAt) - 2000)
    : undefined;
  const isQuestion = pending?.type === "ROUTER_QUESTION" || quick.length > 0 || !!said.at(-1)?.text.includes("?");

  let paper: Paper;
  if (!view.loaded) paper = { kind: "loading" };
  else if (failedLocal) paper = { kind: "returned", local: failedLocal };
  else if (openPending && openPending.type !== "ROUTER_QUESTION" && stuckFor !== askKey) paper = { kind: "slip", type: openPending.type };
  else if (needDetails && stuckFor !== askKey) paper = { kind: "details", labels: needDetails };
  // The ask chit comes out only once its question is here (the task says "waiting" a moment before the question is stored).
  else if (openPending?.type === "ROUTER_QUESTION" && promptForAsk) paper = { kind: "ask" };
  else if (composing) paper = { kind: "note", why: composing };
  else if (sending || lastRole === "user" || live || awaitingFinal || jobMissing) paper = { kind: "ticket" };
  else if (finalOfLatest) paper = { kind: "receipt" };
  else paper = { kind: "ask" };

  // "Stuck" belongs to one form. When that form is gone, what was written becomes an ordinary note.
  useEffect(() => {
    if (composing !== "stuck" || stuckFor === askKey) return;
    setStuckFor(null);
    setComposing(draft.trim() ? "note" : null);
  }, [composing, stuckFor, askKey, draft]);

  // A note for a running task has nowhere to go once that task has ended: the receipt
  // takes the ledge and what was written is kept. Only the moment the closing message
  // arrives counts, so a note opened under a receipt is left alone.
  const finalSk = finalOfLatest?.sk ?? null;
  const lastFinalSk = useRef(finalSk);
  useEffect(() => {
    if (lastFinalSk.current === finalSk) return;
    lastFinalSk.current = finalSk;
    if (finalSk && (composing === "note" || composing === "stuck")) {
      setComposing(null);
      setStuckFor(null);
    }
  }, [finalSk, composing]);

  // --- finished during this visit? (drives the stamp, the thud and the "done" pose)
  const seenLive = useRef<string | null>(null);
  if (latestJob && !isTerminal(latestJob.status)) seenLive.current = latestJob.jobId;
  const justFinished = !!latestJob && isTerminal(latestJob.status) && seenLive.current === latestJob.jobId;
  const stamped = useRef<string | null>(null);
  const fresh = justFinished && stamped.current !== latestJob!.jobId;

  // --- the ticket's lines
  const reading = paper.kind === "ticket" && !live && !awaitingFinal;
  const waitedLong = now - Math.max(view.lastSentAt, handedAt) >= PATIENCE_MS;
  const mutter = useRotating(s.thinking, reading && !waitedLong);
  const ticketJob = live || awaitingFinal ? latestJob : null;
  const step = ticketJob ? stepOf(ticketJob) : null;
  const stepLine = ticketJob && step ? (ticketJob.status === "QUEUED" ? t("j_queued") : t(step.dots[step.current]!.label)) : waitedLong ? t("clerk_working") : mutter;
  const taskNote = live && !pending ? (said.filter((m) => m.jobId === latestJob!.jobId).at(-1)?.text ?? null) : null;
  const requestLine = useMemo(() => {
    let after = -1;
    items.forEach((it, i) => {
      if (it.type === "msg" && it.kind === "receipt") after = i;
    });
    for (let i = after + 1; i < items.length; i++) {
      const it = items[i]!;
      if (it.type === "msg" && it.m.role === "user" && !it.masked && !isBareCode(it.m.text)) return it.m.text;
    }
    const first = local[0]?.text;
    return first && !isBareCode(first) ? first : chat.title;
  }, [items, local, chat.title]);

  // The "want a ping?" tear-off: offered on one task only, and never again once that task ends.
  // Which task that was is saved, so leaving this screen while it runs does not bring the offer back.
  // (Never while recording the demo, ?rec=1.)
  const askNotify = !REC && live && !prefs.notifyAsked && notificationState() === "default" && (!prefs.notifyShownFor || prefs.notifyShownFor === latestJob!.jobId);
  const tearOffFor = askNotify && paper.kind === "ticket" ? latestJob!.jobId : null;
  useEffect(() => {
    if (tearOffFor && prefs.notifyShownFor !== tearOffFor) setPrefs({ notifyShownFor: tearOffFor });
  }, [tearOffFor, prefs.notifyShownFor, setPrefs]);
  useEffect(() => {
    if (latestJob && isTerminal(latestJob.status) && prefs.notifyShownFor === latestJob.jobId && !prefs.notifyAsked) setPrefs({ notifyAsked: true });
  }, [latestJob, prefs.notifyShownFor, prefs.notifyAsked, setPrefs]);

  // The receipt keeps only real records: a picture that was shown as a question (the captcha) is left out.
  const receiptShots = useMemo(() => {
    if (!finalOfLatest) return [];
    const asked = new Set<string>();
    for (const m of messages) if (m.role === "assistant" && m.jobId === finalOfLatest.jobId && m.sk !== finalOfLatest.sk) for (const a of m.attachments) asked.add(a.key);
    return finalOfLatest.attachments.filter((a) => !asked.has(a.key));
  }, [messages, finalOfLatest]);

  // --- handing things over
  const pulseSlot = () => {
    setSlotBusy(true);
    window.setTimeout(() => setSlotBusy(false), 850);
  };
  const shownKind = useRef<Paper["kind"]>("loading");
  // One hand-over at a time: a paper takes a moment to leave the ledge, and a second
  // tap on its button in that moment (a double tap) must not send the same thing twice.
  const handedOver = useRef(0);
  const firstTap = () => {
    if (Date.now() - handedOver.current < 1000) return false;
    handedOver.current = Date.now();
    return true;
  };

  const send = (text: string) => {
    if (!firstTap()) return;
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setFlying({ id: Date.now(), text: isBareCode(text) ? "• • • •" : shorten(text, 36) });
    pulseSlot();
    setHandedAt(Date.now());
    const fromNote = shownKind.current === "note";
    if (pending && askKey) {
      setAnswered({ key: askKey, at: Date.now() });
      // "Hidden now" is only said of what really is hidden: a bare code, not a note written on the OTP slip.
      setGotIt({ at: Date.now(), otp: pending.type === "OTP" && isBareCode(text) });
    } else if (fromNote && composing !== "followup") {
      setGotIt({ at: Date.now(), otp: false });
    }
    // The old receipt has gone into the record: show where.
    if (finalOfLatest) setRecordBump((n) => n + 1);
    // A note that was pushed aside by a slip is not this message: it stays as it was and comes back after the slip.
    if (fromNote) {
      setComposing(null);
      setStuckFor(null);
      setDraft("");
    }
    void view.send(text);
  };

  const sentFirst = useRef(false);
  useEffect(() => {
    if (!firstMessage || !view.loaded || sentFirst.current) return;
    sentFirst.current = true;
    setHandedAt(Date.now());
    void view.send(firstMessage);
    onFirstSent();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstMessage, view.loaded]);

  const openImage = (images: Attachment[], index: number) => setLightbox({ images, index });
  const lightboxClosedAt = useRef(0);
  const closeLightbox = () => {
    lightboxClosedAt.current = Date.now();
    setLightbox(null);
  };
  // The picture viewer takes keyboard focus while it is open (its first control, Zoom) and
  // hands it back to the thumbnail afterwards, so Tab reaches its buttons from Full record too.
  const lightboxOpen = lightbox !== null;
  useEffect(() => {
    if (!lightboxOpen) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = requestAnimationFrame(() => document.querySelector<HTMLElement>(".lightbox .lb-bar .icon-btn")?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(raf);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [lightboxOpen]);
  const openBackstage = () => {
    setRecordOpen(false);
    if (!backstageOpen) onToggleBackstage();
  };

  // --- the scene: the paper, what he says about it, his pose, and the one quiet button
  const name = firstName(user?.profile ?? {});
  const hourglass = <Hourglass size={20} />;
  const timer = pending ? <Countdown askedAt={pending.askedAt} /> : undefined;
  const yourTurn = { icon: <Hand size={20} />, text: t("say_turn"), turn: true };
  const stuckButton = { label: t("more_stuck"), onClick: () => (setStuckFor(askKey), setComposing("stuck")) };
  const noteButton = { label: t("more_note"), onClick: () => setComposing("note") };
  let scene: Scene;

  if (paper.kind === "loading") {
    scene = { key: "loading", kind: paper.kind, cls: "is-ticket", node: <PaperSkeleton />, say: { icon: hourglass, text: t("slip_sending"), turn: false }, paperText: "", mood: "idle", more: null, jobId: null, thud: false };
  } else if (paper.kind === "returned") {
    const m = paper.local;
    scene = {
      key: `returned:${m.tempId}`,
      kind: paper.kind,
      cls: "is-chit",
      node: (
        <ReturnedChit
          text={m.text}
          onRetry={() => {
            if (!firstTap()) return;
            if (pending && askKey) setAnswered({ key: askKey, at: Date.now() });
            view.retry(m.tempId);
          }}
        />
      ),
      // Too many messages is not "it didn't reach me": sending again right away won't help.
      say: { icon: <CircleExclamationPoint size={20} />, text: m.reason === "rate_limited" ? t("rate_limited") : t("say_unsent"), turn: true },
      paperText: isBareCode(m.text) ? "" : m.text,
      mood: "idle",
      more: { label: t("unsent_drop"), onClick: () => (view.dismiss(m.tempId), setAnswered(null)) },
      jobId: null,
      thud: false,
    };
  } else if (paper.kind === "slip") {
    const head = {
      OTP: <PaperHead icon={<KeyRound size={20} />} title={t("otp_title")} timer={timer} />,
      CAPTCHA: <PaperHead icon={<ImageIcon size={20} />} title={t("captcha_title")} timer={timer} />,
      CONSENT: <PaperHead icon={<ShieldQuestionMark size={20} />} title={t("consent_title")} timer={timer} />,
    }[paper.type];
    const body =
      paper.type === "OTP" ? (
        <OtpPanel onSend={send} promptText={promptForAsk?.text} />
      ) : paper.type === "CAPTCHA" ? (
        <CaptchaPanel onSend={send} image={promptForAsk?.attachments.at(-1)} waiting={!promptForAsk} onOpenImage={openImage} onImageError={view.refreshMedia} />
      ) : (
        <ConsentPanel onSend={send} text={promptForAsk ? (quoted(promptForAsk.text) ?? promptForAsk.text) : null} />
      );
    scene = {
      // A captcha's wait restarts when its picture arrives: that is still the same slip.
      key: paper.type === "CAPTCHA" ? `slip:${latestJob!.jobId}:CAPTCHA` : `slip:${askKey}`,
      kind: paper.kind,
      cls: "is-slip",
      node: (
        <>
          {head}
          {body}
        </>
      ),
      say: yourTurn,
      paperText: promptForAsk?.text ?? "",
      mood: "calling",
      // Not on the consent slip: whatever is written while it waits is taken as its answer
      // (anything unclear as "no", which stops the task). "No, don't" is the safe way out there.
      more: paper.type === "CONSENT" ? null : stuckButton,
      jobId: latestJob?.jobId ?? null,
      thud: false,
    };
  } else if (paper.kind === "details") {
    scene = {
      key: `details:${askKey}`,
      kind: paper.kind,
      cls: "is-slip",
      node: (
        <>
          <PaperHead icon={<ClipboardList size={20} />} title={t("nd_title")} timer={timer} />
          <DetailsPanel labels={paper.labels} onSend={send} />
        </>
      ),
      say: yourTurn,
      paperText: lastAssistant?.text ?? "",
      mood: "calling",
      more: stuckButton,
      jobId: null,
      thud: false,
    };
  } else if (paper.kind === "ask") {
    const asking = openPending?.type === "ROUTER_QUESTION";
    const empty = said.length === 0 && !asking;
    // A question asked mid-task shows only what belongs to it, never an older line of the task.
    const mine = asking ? said.filter((m) => m.jobId === latestJob!.jobId && Date.parse(m.createdAt) >= Date.parse(pending!.askedAt) - 2000) : said;
    // (If the ask was reopened after the person wrote, their message is last: the question is still shown.)
    const asked = asking && mine.length === 0 && promptForAsk ? [promptForAsk] : mine;
    scene = {
      key: asking ? `ask:${askKey}` : `ask:${said.at(-1)?.sk ?? "empty"}`,
      kind: paper.kind,
      cls: "is-chit",
      node: (
        <AskChit
          icon={empty ? <PenLine size={20} /> : isQuestion ? <MessageCircleQuestionMark size={20} /> : <StickyNote size={20} />}
          title={empty ? t("slip_title") : isQuestion ? t("chit_asks") : t("chit_says")}
          timer={asking ? timer : undefined}
          messages={asked}
          quick={quick}
          answer={empty ? { placeholder: t("slip_ph"), label: t("slip_send") } : isQuestion ? { placeholder: t("composer_ph_answer"), label: t("chit_answer") } : null}
          onSend={send}
          onOpenImage={openImage}
          onImageError={view.refreshMedia}
        />
      ),
      say: empty ? { icon: <MessageCircle size={20} />, text: t("clerk_greet", { name: name ? `, ${name}` : "" }), turn: true } : isQuestion ? yourTurn : { icon: <StickyNote size={20} />, text: t("say_reply"), turn: false },
      paperText: asked.map((m) => m.text).join(" "),
      mood: isQuestion ? "calling" : "idle",
      more: empty || isQuestion ? null : noteButton,
      jobId: null,
      thud: false,
    };
  } else if (paper.kind === "note") {
    const why = paper.why;
    const title = { note: t("note_title"), followup: t("followup_title"), stuck: t("stuck_title") }[why];
    const back = () => (setComposing(null), setStuckFor(null), why === "note" && setDraft(""));
    scene = {
      key: `note:${why}`,
      kind: paper.kind,
      cls: "is-chit",
      node: (
        <NoteChit
          icon={<PenLine size={20} />}
          title={title}
          sub={why === "note" && live ? t("note_live") : undefined}
          timer={why === "stuck" ? timer : undefined}
          draft={draft}
          setDraft={setDraft}
          placeholder={t("add_note")}
          label={t("slip_send")}
          onSend={send}
        />
      ),
      say: { icon: <PenLine size={20} />, text: t("say_write"), turn: false },
      paperText: title,
      mood: "idle",
      more: { label: { note: t("note_cancel"), followup: t("back_receipt"), stuck: t("back_form") }[why], onClick: back },
      jobId: null,
      thud: false,
    };
  } else if (paper.kind === "ticket") {
    const got = gotIt && now - gotIt.at < GOT_IT_MS ? gotIt : null;
    const sayText = got
      ? t(got.otp ? "say_got_otp" : "say_got")
      : reading
        ? t("say_reading")
        : latestJob?.status === "QUEUED"
          ? t("say_queued")
          : latestJob?.status === "VERIFYING" || awaitingFinal
            ? t("say_checking")
            : t("say_working");
    scene = {
      // One key from "reading" through "running", so the ticket stays put.
      key: "ticket",
      kind: paper.kind,
      cls: "is-ticket",
      node: (
        <TokenTicket
          token={token}
          request={requestLine}
          stepLine={stepLine}
          job={ticketJob}
          slow={live && !!latestJob?.stagesSent.includes("slow")}
          note={taskNote}
          notify={
            askNotify
              ? async () => {
                  const ok = await askNotificationPermission();
                  setPrefs({ notify: ok, notifyAsked: true });
                }
              : null
          }
        />
      ),
      say: { icon: got ? <Check size={20} /> : hourglass, text: sayText, turn: false },
      paperText: stepLine,
      mood: "working",
      more: reading && !waitedLong ? null : noteButton,
      jobId: latestJob?.jobId ?? null,
      thud: false,
    };
  } else {
    const job = latestJob!;
    const final = finalOfLatest!;
    const tone = receiptTone(job);
    const date = new Date(final.createdAt).toLocaleDateString(lang === "hi" ? "hi-IN" : "en-IN", { day: "numeric", month: "short", year: "numeric" });
    const say = {
      done: { icon: <Check size={20} />, text: fresh ? t("say_done") : t("say_old", { date }) },
      pay: { icon: <IndianRupee size={20} />, text: t("say_pay") },
      failed: { icon: <X size={20} />, text: t("say_failed") },
      stopped: { icon: <Square size={18} />, text: t("say_stopped") },
    }[tone];
    const finished = tone === "done" || tone === "pay";
    scene = {
      key: `receipt:${final.sk}`,
      kind: paper.kind,
      cls: `is-receipt tone-${tone}`,
      node: <Receipt variant="counter" m={final} job={job} shots={receiptShots} still={!fresh} onOpenImage={openImage} onImageError={view.refreshMedia} onRetry={finished ? undefined : () => send(t("try_again_text"))} />,
      say: { ...say, turn: false },
      paperText: final.text,
      mood: finished ? (fresh && job.status === "DONE" ? "done" : "idle") : "sorry",
      more: finished ? { label: t("more_followup"), onClick: () => setComposing("followup") } : noteButton,
      jobId: job.jobId,
      thud: fresh && job.status === "DONE",
    };
  }

  const shown = useSettled(scene, PAPER_MIN_MS);
  shownKind.current = shown.kind;

  // The first paper after loading is simply there: opening a request is not an event.
  const firstPaper = useRef<{ key: string | null; left: boolean }>({ key: null, left: false });
  if (shown.kind !== "loading") {
    if (firstPaper.current.key === null) firstPaper.current.key = shown.key;
    else if (shown.key !== firstPaper.current.key) firstPaper.current.left = true;
  }
  const calm = firstPaper.current.key === shown.key && !firstPaper.current.left;

  // When the paper changes: the slot glows, the page returns to the top (unless
  // the person is in a field), and a receipt that has now been seen is remembered.
  const scroller = useRef<HTMLDivElement>(null);
  const paperEl = useRef<HTMLDivElement>(null);
  const before = useRef<{ key: string; kind: Paper["kind"]; jobId: string | null } | null>(null);
  useEffect(() => {
    const prev = before.current;
    before.current = { key: shown.key, kind: shown.kind, jobId: shown.jobId };
    if (!prev || prev.key === shown.key) return;
    if (prev.kind === "receipt" && prev.jobId) stamped.current = prev.jobId;
    if (prev.kind !== "loading") pulseSlot();
    const at = document.activeElement;
    const inField = at instanceof HTMLElement && /^(INPUT|TEXTAREA)$/.test(at.tagName) && !!paperEl.current?.contains(at);
    if (!inField) scroller.current?.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown.key]);

  // The stamp lands on the receipt: one thud, only for a task that finished while watching.
  const soundOn = useRef(prefs.sound);
  soundOn.current = prefs.sound;
  useEffect(() => {
    if (shown.kind !== "receipt" || !shown.thud) return;
    const id = window.setTimeout(() => soundOn.current && thud(), 700);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown.key]);

  // Reading aloud belongs to the paper it was started on: it stops when that paper
  // leaves the ledge, and when the person leaves this request.
  useEffect(() => () => stopSpeaking(), [shown.key]);

  const retrySk = finalOfLatest && latestJob?.status !== "DONE" && !local.length ? finalOfLatest.sk : null;
  const sayId = `say-${shown.key}`;

  return (
    <>
      <main className="chat k-one">
        <h1 className="sr-only">{chat.title || t("untitled")}</h1>

        <div className="k1-top">
          <button type="button" className="k1-topbtn" onClick={onBack}>
            <ArrowLeft size={18} /> <span>{t("file_back")}</span>
          </button>
          <button type="button" className="k1-topbtn" onClick={() => setRecordOpen(true)} aria-haspopup="dialog">
            <span key={recordBump} className={`k1-topbtn-in${recordBump ? " k1-bump" : ""}`}>
              <BookOpenText size={18} /> <span>{t("record_open")}</span>
            </span>
          </button>
        </div>

        <div className="k1-scroll" ref={scroller}>
          <AnimatePresence>
            {view.keyRejected && (
              <motion.div className="banner banner-warn" role="alert" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
                <KeyRound size={15} /> {access === "guest" ? t("guest_unavailable") : t("key_rejected")}
                {access === "owner" && (
                  <button type="button" className="btn btn-ghost btn-sm banner-action" onClick={connectPublic}>
                    {t("use_public")}
                  </button>
                )}
              </motion.div>
            )}
            {view.offline && (
              <motion.div className="banner banner-warn" role="status" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
                <WifiOff size={15} /> {t("offline")}
              </motion.div>
            )}
            {view.notice && (
              <motion.div className="banner banner-info" role="status" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
                {view.notice}
                <button className="icon-btn" onClick={view.clearNotice} aria-label={t("close")}>
                  <X size={14} />
                </button>
              </motion.div>
            )}
          </AnimatePresence>

          {/* ---- the window ---- */}
          <section className="k1-window">
            <CounterWindow mood={shown.mood} plate={`${t("token")} ${token}`} slotBusy={slotBusy} />
          </section>

          {/* ---- the ledge: his sentence, then the one paper ---- */}
          <section className="k1-ledge">
            <SayLine icon={shown.say.icon} text={shown.say.text} turn={shown.say.turn} speakId={sayId} speakText={`${shown.say.text} ${shown.paperText}`.trim()} />
            <AnimatePresence>
              {flying && (
                <motion.div key={flying.id} className="k-chit-fly" aria-hidden="true" initial={{ y: 26, opacity: 1, scale: 1 }} animate={{ y: -34, opacity: 0, scale: 0.72 }} transition={{ duration: 0.6, ease: "easeIn" }} onAnimationComplete={() => setFlying(null)}>
                  {flying.text}
                </motion.div>
              )}
            </AnimatePresence>
            <AnimatePresence mode="wait" initial={false}>
              <motion.div key={shown.key} className="k1-out" initial={calm ? false : panelMotion.initial} animate={panelMotion.animate} exit={panelMotion.exit} transition={panelMotion.transition}>
                <div ref={paperEl} className={`k1-paper ${shown.cls}`}>
                  {shown.node}
                </div>
                {shown.more && (
                  <button type="button" className="k1-more" onClick={shown.more.onClick}>
                    {shown.more.label}
                  </button>
                )}
              </motion.div>
            </AnimatePresence>
          </section>
        </div>
      </main>

      <RecordSheet
        open={recordOpen}
        // The picture viewer sits above the record and also listens for Escape: that press closes only the viewer.
        onClose={() => !lightbox && Date.now() - lightboxClosedAt.current > 80 && setRecordOpen(false)}
        token={token}
        title={chat.title}
        openedAt={chat.createdAt}
        job={latestJob}
        onBackstage={openBackstage}
        items={items}
        jobs={jobs}
        local={local}
        loaded={view.loaded}
        promptSk={promptForAsk?.sk ?? null}
        pendingType={pending?.type ?? null}
        retrySk={retrySk}
        onRetryJob={() => (setRecordOpen(false), send(t("try_again_text")))}
        onOpenImage={openImage}
        onImageError={view.refreshMedia}
        brand={s.brand}
      />
      <Backstage open={backstageOpen} onClose={onToggleBackstage} api={api} jobs={jobs} latestJobId={latestJob?.jobId ?? null} />
      <Lightbox state={lightbox} onClose={closeLightbox} onIndex={(index) => setLightbox((l) => (l ? { ...l, index } : l))} />
    </>
  );
}

function savedPlace(profile: Profile): string | null {
  const parts = [profile.city, profile.state].map((x) => x?.trim()).filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

function buildItems(
  messages: ApiMessage[],
  jobs: Record<string, JobResponse>,
  lang: "en" | "hi",
  today: string,
  yesterday: string,
): RegisterItem[] {
  // The last assistant message of each finished job becomes its receipt.
  const lastByJob = new Map<string, string>();
  for (const m of messages) if (m.role === "assistant" && m.jobId && !stageOf(m.text) && !isHolding(m.text)) lastByJob.set(m.jobId, m.sk);

  const out: RegisterItem[] = [];
  let lastDay = "";
  let lastAsked = "";
  messages.forEach((m) => {
    const day = dayKey(m.createdAt);
    if (day !== lastDay) {
      lastDay = day;
      out.push({ type: "day", key: `day-${day}`, label: dayLabel(m.createdAt, lang, today, yesterday) });
    }
    const job = m.jobId ? jobs[m.jobId] : undefined;
    let kind: "bubble" | "stage" | "receipt" = "bubble";
    let masked = false;
    if (m.role === "assistant") {
      if (m.jobId && stageOf(m.text)) kind = "stage";
      else {
        // A "still working" line is not a question: it must not make a code sent after it look like an ordinary number.
        if (!isHolding(m.text)) lastAsked = m.text;
        if (job && isTerminal(job.status) && lastByJob.get(job.jobId) === m.sk) kind = "receipt";
      }
    } else {
      // A bare code sent right after an OTP request: don't leave it readable on screen.
      masked = isBareCode(m.text) && /\bOTP\b/i.test(lastAsked);
    }
    out.push({ type: "msg", key: m.sk, m, kind, masked });
  });
  return out;
}
