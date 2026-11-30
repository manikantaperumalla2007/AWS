// Live view of one conversation: polls messages (cursor-based, docs/API.md)
// and the jobs they mention. Polls every 2 s while something is happening and
// every 7 s when the chat is idle; pauses while the tab is hidden.

import { useCallback, useEffect, useRef, useState } from "react";
import { postFailure } from "./errors";
import { ApiError, isTerminal, type Api, type ApiMessage, type JobResponse } from "./types";

export interface LocalMessage {
  tempId: string;
  text: string;
  at: string;
  status: "sending" | "failed";
  /** Why it failed, when there is something better to say than "send it again". */
  reason?: "rate_limited";
}

export interface ConversationView {
  messages: ApiMessage[];
  local: LocalMessage[];
  jobs: Record<string, JobResponse>;
  latestJob: JobResponse | null;
  loaded: boolean;
  offline: boolean;
  /** The server answered "unauthorized": the saved key is no longer accepted. */
  keyRejected: boolean;
  notice: string | null;
  lastSentAt: number;
  send(text: string): Promise<void>;
  retry(tempId: string): void;
  dismiss(tempId: string): void;
  refreshMedia(): void;
  clearNotice(): void;
}

const FAST = 2000;
const SLOW = 7000;
/**
 * How often the whole conversation is read again instead of only what follows
 * the cursor. Messages are ordered by the time in their key, and two writers
 * (your message, the assistant's reply) can store them a few milliseconds out
 * of order: a reply stored just after a newer message was read would never be
 * seen by a cursor that has already moved past it.
 */
const RESYNC_MS = 20_000;

export function useConversation(api: Api, conversationId: string, labels: { savedNotStarted: string }): ConversationView {
  const [messages, setMessages] = useState<ApiMessage[]>([]);
  const [local, setLocal] = useState<LocalMessage[]>([]);
  const [jobs, setJobs] = useState<Record<string, JobResponse>>({});
  const [loaded, setLoaded] = useState(false);
  const [offline, setOffline] = useState(false);
  const [keyRejected, setKeyRejected] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastSentAt, setLastSentAt] = useState(0);

  const cursor = useRef<string | null>(null);
  const msgsRef = useRef<ApiMessage[]>([]);
  const jobsRef = useRef<Record<string, JobResponse>>({});
  const lastActivity = useRef(0);
  const lastSent = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const inFlight = useRef(false);
  const again = useRef(false);
  const alive = useRef(true);
  const lastMediaRefresh = useRef(0);
  const lastFull = useRef(0);
  const tickRef = useRef<() => void>(() => {});

  const merge = useCallback((incoming: ApiMessage[], replace = false) => {
    if (!incoming.length) return;
    const bySk = new Map(msgsRef.current.map((m) => [m.sk, m]));
    let added = false;
    let changed = replace;
    for (const m of incoming) {
      const prev = bySk.get(m.sk);
      if (!prev) added = true;
      else if (prev.jobId !== m.jobId) changed = true;
      bySk.set(m.sk, m);
    }
    if (!added && !changed) return;
    if (added) lastActivity.current = Date.now();
    const next = [...bySk.values()].sort((a, b) => (a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0));
    msgsRef.current = next;
    setMessages(next);
  }, []);

  const setJob = useCallback((job: JobResponse) => {
    const prev = jobsRef.current[job.jobId];
    // Presigned URLs change on every read, so compare screenshot keys only.
    const sig = (j: JobResponse) => JSON.stringify({ ...j, screenshots: j.screenshots.map((x) => x.key) });
    if (prev && sig(prev) === sig(job)) return;
    lastActivity.current = Date.now();
    jobsRef.current = { ...jobsRef.current, [job.jobId]: job };
    setJobs(jobsRef.current);
  }, []);

  const latestJobId = () => {
    for (let i = msgsRef.current.length - 1; i >= 0; i--) {
      const id = msgsRef.current[i]!.jobId;
      if (id) return id;
    }
    return null;
  };

  const interval = () => {
    const now = Date.now();
    const id = latestJobId();
    const job = id ? jobsRef.current[id] : undefined;
    const last = msgsRef.current.at(-1);
    const awaitingReply = last?.role === "user" && now - lastSent.current < 120_000;
    if ((job && !isTerminal(job.status)) || awaitingReply || now - lastActivity.current < 30_000) return FAST;
    return SLOW;
  };

  const schedule = (ms: number) => {
    window.clearTimeout(timer.current);
    if (alive.current) timer.current = window.setTimeout(() => tickRef.current(), ms);
  };

  const tick = async () => {
    if (!alive.current) return;
    if (inFlight.current) {
      again.current = true;
      return;
    }
    if (document.hidden) return schedule(4000);
    inFlight.current = true;
    try {
      const full = Date.now() - lastFull.current >= RESYNC_MS;
      let after = full ? null : cursor.current;
      for (let page = 0; page < 20; page++) {
        const res = await api.listMessages(conversationId, after);
        if (!alive.current) return;
        merge(res.messages);
        after = res.cursor;
        if (res.messages.length < 100) break;
      }
      // A full read ends at the newest message, so the cursor never moves backwards.
      if (after && (!cursor.current || after > cursor.current)) cursor.current = after;
      if (full) lastFull.current = Date.now();
      const latest = latestJobId();
      const ids = [...new Set(msgsRef.current.map((m) => m.jobId).filter((x): x is string => !!x))];
      const toFetch = ids.filter((id) => !jobsRef.current[id] || (id === latest && !isTerminal(jobsRef.current[id]!.status)));
      const results = await Promise.allSettled(toFetch.slice(-6).map((id) => api.getJob(id, conversationId)));
      if (!alive.current) return;
      for (const r of results) if (r.status === "fulfilled") setJob(r.value);
      setOffline(false);
      setKeyRejected(false);
      setLoaded(true);
    } catch (err) {
      if (!alive.current) return;
      if (err instanceof ApiError && err.status === 404) setLoaded(true);
      else if (err instanceof ApiError && err.status === 401) setKeyRejected(true);
      else setOffline(true);
    } finally {
      inFlight.current = false;
    }
    if (again.current) {
      again.current = false;
      return void tickRef.current();
    }
    schedule(interval());
  };
  tickRef.current = () => void tick();

  useEffect(() => {
    alive.current = true;
    cursor.current = null;
    msgsRef.current = [];
    jobsRef.current = {};
    setMessages([]);
    setLocal([]);
    setJobs({});
    setLoaded(false);
    setOffline(false);
    setKeyRejected(false);
    setNotice(null);
    lastFull.current = 0;
    tickRef.current();
    const onVisible = () => {
      if (!document.hidden) tickRef.current();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive.current = false;
      window.clearTimeout(timer.current);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, conversationId]);

  const post = useCallback(
    async (tempId: string, text: string) => {
      try {
        const res = await api.postMessage(conversationId, text);
        lastSent.current = Date.now();
        setLastSentAt(lastSent.current);
        merge([{ sk: res.sk, role: "user", text, attachments: [], jobId: null, createdAt: res.sk.split("#")[0]! }]);
        setLocal((l) => l.filter((m) => m.tempId !== tempId));
        tickRef.current();
        window.setTimeout(() => tickRef.current(), 900);
      } catch (err) {
        const why = postFailure(err);
        if (why === "saved_not_started") {
          // Saved but not processed: it comes back through polling; don't resend.
          setLocal((l) => l.filter((m) => m.tempId !== tempId));
          setNotice(labels.savedNotStarted);
          tickRef.current();
          return;
        }
        // A refused key shows the same banner as a refused poll.
        if (why === "unauthorized") setKeyRejected(true);
        const reason = why === "rate_limited" ? ("rate_limited" as const) : undefined;
        setLocal((l) => l.map((m) => (m.tempId === tempId ? { ...m, status: "failed", reason } : m)));
      }
    },
    [api, conversationId, merge, labels.savedNotStarted],
  );

  const send = useCallback(
    async (text: string) => {
      const tempId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      lastSent.current = Date.now();
      setLocal((l) => [...l, { tempId, text, at: new Date().toISOString(), status: "sending" }]);
      await post(tempId, text);
    },
    [post],
  );

  const retry = useCallback(
    (tempId: string) => {
      const m = local.find((x) => x.tempId === tempId);
      if (!m) return;
      setLocal((l) => l.map((x) => (x.tempId === tempId ? { ...x, status: "sending", reason: undefined } : x)));
      void post(tempId, m.text);
    },
    [local, post],
  );

  const dismiss = useCallback((tempId: string) => setLocal((l) => l.filter((m) => m.tempId !== tempId)), []);

  /** Screenshot links expire after an hour: fetch the whole chat again for fresh ones. */
  const refreshMedia = useCallback(() => {
    if (Date.now() - lastMediaRefresh.current < 30_000) return;
    lastMediaRefresh.current = Date.now();
    void (async () => {
      try {
        let after: string | null = null;
        for (let page = 0; page < 20; page++) {
          const res = await api.listMessages(conversationId, after);
          merge(res.messages, true);
          after = res.cursor;
          if (res.messages.length < 100) break;
        }
        const ids = Object.keys(jobsRef.current);
        const results = await Promise.allSettled(ids.map((id) => api.getJob(id, conversationId)));
        for (const r of results) if (r.status === "fulfilled") {
          jobsRef.current = { ...jobsRef.current, [r.value.jobId]: r.value };
        }
        setJobs(jobsRef.current);
      } catch {
        /* next refresh will try again */
      }
    })();
  }, [api, conversationId, merge]);

  const latestId = (() => {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.jobId) return messages[i]!.jobId;
    return null;
  })();

  return {
    messages,
    local,
    jobs,
    latestJob: latestId ? (jobs[latestId] ?? null) : null,
    loaded,
    offline,
    keyRejected,
    notice,
    lastSentAt,
    send,
    retry,
    dismiss,
    refreshMedia,
    clearNotice: () => setNotice(null),
  };
}

export function useJobEvents(api: Api, jobId: string | null, live: boolean, conversationId?: string) {
  const [events, setEvents] = useState<import("./types").ApiJobEvent[]>([]);
  const cursor = useRef<string | null>(null);

  useEffect(() => {
    cursor.current = null;
    setEvents([]);
    if (!jobId) return;
    let alive = true;
    let t: number | undefined;
    const run = async () => {
      try {
        for (let page = 0; page < 10; page++) {
          const res = await api.listJobEvents(jobId, cursor.current, conversationId);
          if (!alive) return;
          if (res.events.length) {
            setEvents((prev) => {
              const seen = new Set(prev.map((e) => e.sk));
              return [...prev, ...res.events.filter((e) => !seen.has(e.sk))];
            });
          }
          cursor.current = res.cursor;
          if (res.events.length < 500) break;
        }
      } catch {
        /* keep the log we have */
      }
      if (alive && live) t = window.setTimeout(run, document.hidden ? 5000 : 2000);
    };
    void run();
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [api, jobId, live, conversationId]);

  return events;
}
