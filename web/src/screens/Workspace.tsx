// Main app. Two places: the counter (write a request, see your tokens) and an
// open request (one window, one paper, from slip to stamp). The live "behind
// the counter" log opens beside a request, from its "Full record".

import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChatPane } from "../components/ChatPane";
import { Counter } from "../components/Counter";
import { ProfileSheet } from "../components/ProfileSheet";
import { ReceiptsSheet } from "../components/ReceiptsSheet";
import { SettingsSheet } from "../components/SettingsSheet";
import { TopBar } from "../components/TopBar";
import { problemKey } from "../lib/errors";
import { shorten } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { useSession } from "../lib/session";
import { ApiError } from "../lib/types";

export function Workspace() {
  const { t } = useI18n();
  const { api, access, user, chats, activeChatId, addChat, selectChat, setUser } = useSession();
  const [profileOpen, setProfileOpen] = useState(false);
  const [receiptsOpen, setReceiptsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // The live log is opened from a request's "Full record". It is never remembered,
  // so it never opens by itself: not after a reload, and not on another request.
  const [backstage, setBackstage] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [first, setFirst] = useState<{ id: string; text: string } | null>(null);
  const busy = useRef(false);

  const toggleBackstage = useCallback(() => setBackstage((b) => !b), []);
  useEffect(() => setBackstage(false), [activeChatId]);

  /** A slip handed over at the window: open a new request; it is sent as the first message once opened. */
  const openFile = useCallback(
    async (text: string) => {
      if (!api || busy.current) return null;
      if (!user && access !== "guest") return null;
      busy.current = true;
      setCreating(true);
      setError(null);
      try {
        let me = user;
        if (!me) {
          // A guest is registered only now, with no details: lookups need none, and a
          // visitor who only looks around leaves no record on the server.
          const { userId } = await api.createUser({});
          me = { userId, profile: {} };
          setUser(me);
        }
        let conversationId: string;
        try {
          ({ conversationId } = await api.createConversation(me.userId));
        } catch (err) {
          // "User not found": the server's records were reset, or this is a different server.
          // Register again with the details saved here, once, and carry on.
          if (!(err instanceof ApiError && err.status === 404)) throw err;
          const { userId } = await api.createUser(me.profile);
          setUser({ userId, profile: me.profile });
          ({ conversationId } = await api.createConversation(userId));
        }
        const now = new Date().toISOString();
        addChat({ conversationId, title: shorten(text, 64), createdAt: now, updatedAt: now, lastJobId: null, lastStatus: null, lastRole: "user" });
        setFirst({ id: conversationId, text });
        return conversationId;
      } catch (err) {
        setError(t(problemKey(err, access) ?? "error_generic"));
        return null;
      } finally {
        busy.current = false;
        setCreating(false);
      }
    },
    [api, access, user, addChat, setUser, t],
  );

  const active = chats.find((c) => c.conversationId === activeChatId) ?? null;
  const toDesk = useCallback(() => selectChat(null), [selectChat]);

  return (
    <div className={`app${active ? " in-file" : " at-desk"}${backstage && active ? " with-backstage" : ""}`}>
      <TopBar onDesk={toDesk} atDesk={!active} onOpenReceipts={() => setReceiptsOpen(true)} onOpenProfile={() => setProfileOpen(true)} onOpenSettings={() => setSettingsOpen(true)} />
      <AnimatePresence mode="wait" initial={false}>
        {api && active ? (
          <motion.div key={active.conversationId} className="file-view" initial={{ opacity: 0, y: 24, scale: 0.985 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 12 }} transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}>
            <ChatPane
              api={api}
              chat={active}
              onBack={toDesk}
              firstMessage={first?.id === active.conversationId ? first.text : null}
              onFirstSent={() => setFirst(null)}
              backstageOpen={backstage}
              onToggleBackstage={toggleBackstage}
            />
          </motion.div>
        ) : (
          <motion.div key="desk" className="desk-view" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }}>
            <Counter onSubmit={openFile} creating={creating} error={error} onOpen={selectChat} onOpenReceipts={() => setReceiptsOpen(true)} />
          </motion.div>
        )}
      </AnimatePresence>
      <ProfileSheet open={profileOpen} onClose={() => setProfileOpen(false)} />
      <ReceiptsSheet open={receiptsOpen} onClose={() => setReceiptsOpen(false)} onOpenChat={selectChat} />
      <SettingsSheet open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}
