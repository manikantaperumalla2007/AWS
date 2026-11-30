// App-wide state: connection (live server or offline demo), the person using
// this browser, their chats, and interface preferences. Ids and the profile
// the person typed are kept in localStorage, because the API has no "list my
// chats" or "read my profile" endpoints (by design: values never come back).

import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { DEFAULT_API_URL, HttpApi } from "./api";
import { DemoApi } from "./demo-api";
import type { Lang } from "./i18n";
import { load, removeByPrefix, save } from "./storage";
import type { Api, JobStatus, Profile } from "./types";

export type Theme = "light" | "dark" | "system";

export interface Connection {
  mode: "live" | "demo";
  apiUrl: string;
  apiKey: string;
}

export interface UserRecord {
  userId: string;
  profile: Profile;
}

export interface ChatMeta {
  conversationId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  lastJobId: string | null;
  lastStatus: JobStatus | null;
  /** Reference number of the latest finished task, shown under the title. */
  lastRef?: string | null;
  /** What the latest task is waiting on the person for, if anything. */
  lastPending?: string | null;
  /** Who wrote the newest message: decides which desk tray a file sits in. */
  lastRole?: "user" | "assistant";
}

/** A finished task, kept so its reference number can always be found again. */
export interface ReceiptMeta {
  jobId: string;
  conversationId: string;
  goal: string;
  authority: string;
  status: JobStatus;
  ref: string | null;
  payment: boolean;
  at: string;
  text: string;
}

export type TextSize = "normal" | "large" | "xl";
export interface Prefs {
  textSize: TextSize;
  sound: boolean;
  notify: boolean;
  /** The "want a ping?" card was answered; don't show it again. */
  notifyAsked: boolean;
  /** The task the "want a ping?" tear-off was offered on. It is not offered on any other. */
  notifyShownFor: string | null;
}
const DEFAULT_PREFS: Prefs = { textSize: "normal", sound: true, notify: false, notifyAsked: false, notifyShownFor: null };
const TEXT_SCALE: Record<TextSize, string> = { normal: "1", large: "1.14", xl: "1.3" };

interface SessionValue {
  connection: Connection | null;
  api: Api | null;
  user: UserRecord | null;
  chats: ChatMeta[];
  receipts: ReceiptMeta[];
  activeChatId: string | null;
  lang: Lang;
  theme: Theme;
  prefs: Prefs;
  envConfigured: boolean;
  connect(c: Connection): void;
  /** Back to the connect screen; everything saved in this browser is kept. */
  disconnect(): void;
  /** Forget this browser's details, chats and receipts. */
  signOut(): void;
  saveReceipt(r: ReceiptMeta): void;
  setPrefs(patch: Partial<Prefs>): void;
  setUser(u: UserRecord): void;
  setProfile(p: Profile): void;
  addChat(c: ChatMeta): void;
  updateChat(id: string, patch: Partial<ChatMeta>): void;
  selectChat(id: string | null): void;
  setLang(l: Lang): void;
  setTheme(t: Theme): void;
}

const Ctx = createContext<SessionValue | null>(null);

const ENV_URL = (import.meta.env.VITE_GOVAGENT_API_URL as string | undefined)?.trim();
const ENV_KEY = (import.meta.env.VITE_GOVAGENT_API_KEY as string | undefined)?.trim();

function initialConnection(): Connection | null {
  const saved = load<Connection | null>("saathi.connection", null);
  // A key in web/.env.local is the default: the app opens straight into Live mode.
  // It also replaces a key saved earlier in this browser, so a changed key needs no
  // reconnecting. Only a deliberate choice of the offline demo is left alone.
  const fromEnv: Connection | null = ENV_KEY ? { mode: "live", apiUrl: ENV_URL || DEFAULT_API_URL, apiKey: ENV_KEY } : null;
  if (saved?.mode === "demo") return saved;
  return fromEnv ?? saved;
}

function initialLang(): Lang {
  const saved = load<Lang | null>("saathi.lang", null);
  if (saved === "en" || saved === "hi" || saved === "hinglish") return saved;
  return typeof navigator !== "undefined" && navigator.language?.startsWith("hi") ? "hi" : "en";
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [connection, setConnection] = useState<Connection | null>(initialConnection);
  const prefix = connection ? `saathi.${connection.mode}.` : "";
  const [user, setUserState] = useState<UserRecord | null>(() => (connection ? load(`${prefix}user`, null) : null));
  const [chats, setChats] = useState<ChatMeta[]>(() => (connection ? load(`${prefix}chats`, []) : []));
  const [activeChatId, setActive] = useState<string | null>(() => (connection ? load(`${prefix}active`, null) : null));
  const [lang, setLangState] = useState<Lang>(initialLang);
  const [theme, setThemeState] = useState<Theme>(() => load<Theme>("saathi.theme", "system"));
  const [receipts, setReceipts] = useState<ReceiptMeta[]>(() => (connection ? load(`${prefix}receipts`, []) : []));
  const [prefs, setPrefsState] = useState<Prefs>(() => ({ ...DEFAULT_PREFS, ...load<Partial<Prefs>>("saathi.prefs", {}) }));

  const api = useMemo<Api | null>(() => {
    if (!connection) return null;
    return connection.mode === "demo" ? new DemoApi() : new HttpApi(connection.apiUrl, connection.apiKey);
  }, [connection]);

  // Reload per-mode records when the connection changes.
  useEffect(() => {
    if (!connection) return;
    const p = `saathi.${connection.mode}.`;
    setUserState(load(`${p}user`, null));
    setChats(load(`${p}chats`, []));
    setReceipts(load(`${p}receipts`, []));
    setActive(load(`${p}active`, null));
  }, [connection]);

  useEffect(() => {
    document.documentElement.style.setProperty("--fs", TEXT_SCALE[prefs.textSize]);
    document.documentElement.dataset.text = prefs.textSize;
    save("saathi.prefs", prefs);
  }, [prefs]);

  const setPrefs = useCallback((patch: Partial<Prefs>) => setPrefsState((p) => ({ ...p, ...patch })), []);

  const disconnect = useCallback(() => {
    save("saathi.connection", null);
    setConnection(null);
  }, []);

  useEffect(() => {
    document.documentElement.lang = lang === "hi" ? "hi" : "en";
    document.documentElement.dataset.lang = lang;
    save("saathi.lang", lang);
  }, [lang]);

  useEffect(() => {
    const el = document.documentElement;
    if (theme === "system") el.removeAttribute("data-theme");
    else el.setAttribute("data-theme", theme);
    save("saathi.theme", theme);
  }, [theme]);

  const connect = useCallback((c: Connection) => {
    save("saathi.connection", c);
    setConnection(c);
  }, []);

  const signOut = useCallback(() => {
    if (connection) removeByPrefix(`saathi.${connection.mode}.`);
    if (connection?.mode === "demo") DemoApi.reset();
    save("saathi.connection", null);
    setUserState(null);
    setChats([]);
    setReceipts([]);
    setActive(null);
    setConnection(null);
  }, [connection]);

  const saveReceipt = useCallback(
    (r: ReceiptMeta) => {
      setReceipts((list) => {
        const prev = list.find((x) => x.jobId === r.jobId);
        if (prev && prev.status === r.status && prev.ref === r.ref && prev.text === r.text) return list;
        const next = [r, ...list.filter((x) => x.jobId !== r.jobId)].sort((a, b) => b.at.localeCompare(a.at));
        save(`${prefix}receipts`, next);
        return next;
      });
    },
    [prefix],
  );

  const setUser = useCallback(
    (u: UserRecord) => {
      save(`${prefix}user`, u);
      setUserState(u);
    },
    [prefix],
  );

  const setProfile = useCallback(
    (profile: Profile) => {
      setUserState((u) => {
        if (!u) return u;
        const next = { ...u, profile };
        save(`${prefix}user`, next);
        return next;
      });
    },
    [prefix],
  );

  const addChat = useCallback(
    (c: ChatMeta) => {
      setChats((list) => {
        const next = [c, ...list.filter((x) => x.conversationId !== c.conversationId)];
        save(`${prefix}chats`, next);
        return next;
      });
    },
    [prefix],
  );

  const updateChat = useCallback(
    (id: string, patch: Partial<ChatMeta>) => {
      setChats((list) => {
        let changed = false;
        const next = list.map((c) => {
          if (c.conversationId !== id) return c;
          const merged = { ...c, ...patch };
          if (Object.keys(patch).some((k) => merged[k as keyof ChatMeta] !== c[k as keyof ChatMeta])) changed = true;
          return merged;
        });
        if (!changed) return list;
        next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        save(`${prefix}chats`, next);
        return next;
      });
    },
    [prefix],
  );

  const selectChat = useCallback(
    (id: string | null) => {
      save(`${prefix}active`, id);
      setActive(id);
    },
    [prefix],
  );

  const value: SessionValue = {
    connection,
    api,
    user,
    chats,
    receipts,
    activeChatId,
    lang,
    theme,
    prefs,
    envConfigured: !!ENV_KEY,
    connect,
    disconnect,
    signOut,
    saveReceipt,
    setPrefs,
    setUser,
    setProfile,
    addChat,
    updateChat,
    selectChat,
    setLang: setLangState,
    setTheme: setThemeState,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useSession outside SessionProvider");
  return v;
}
