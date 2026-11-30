// "My receipts": every finished request with its reference number, searchable,
// so a complaint number can be found again weeks later. Kept in this browser
// (the API has no list endpoint).

import { AnimatePresence, motion } from "motion/react";
import { ArrowRight, Check, Copy, ReceiptText, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { useI18n } from "../lib/i18n";
import { useSession, type ReceiptMeta } from "../lib/session";
import { StatusMark } from "./StatusMark";
import { Sheet } from "./ui";

export function ReceiptsSheet({ open, onClose, onOpenChat }: { open: boolean; onClose: () => void; onOpenChat: (conversationId: string) => void }) {
  const { t, lang } = useI18n();
  const { receipts } = useSession();
  const [q, setQ] = useState("");
  const [copied, setCopied] = useState<string | null>(null);

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return receipts;
    return receipts.filter((r) => [r.ref ?? "", r.goal, r.authority, r.text, r.jobId].some((x) => x.toLowerCase().includes(needle)));
  }, [receipts, q]);

  async function copy(r: ReceiptMeta) {
    if (!r.ref) return;
    try {
      await navigator.clipboard.writeText(r.ref);
      setCopied(r.jobId);
      window.setTimeout(() => setCopied(null), 1500);
    } catch {
      /* clipboard blocked */
    }
  }

  return (
    <Sheet open={open} onClose={onClose} title={t("receipts")} subtitle={t("rc_sub")} closeLabel={t("close")} wide>
      {receipts.length === 0 ? (
        <div className="rc-empty">
          <span>
            <ReceiptText size={26} />
          </span>
          <p>{t("rc_empty")}</p>
        </div>
      ) : (
        <>
          <div className="input-icon rc-search">
            <Search size={16} />
            <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("rc_search")} aria-label={t("rc_search")} />
          </div>
          <ul className="rc-list">
            <AnimatePresence initial={false}>
              {list.map((r) => (
                <motion.li key={r.jobId} layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className={`rc-item rc-${r.status.toLowerCase()}`}>
                  <div className="rc-top">
                    <StatusMark status={r.status} />
                    <div className="rc-title">
                      <strong>{r.goal}</strong>
                      <small>
                        {r.authority} · {new Date(r.at).toLocaleDateString(lang === "hi" ? "hi-IN" : "en-IN", { day: "numeric", month: "short", year: "numeric" })}
                      </small>
                    </div>
                  </div>
                  {r.ref && (
                    <button className="ref-value rc-ref" onClick={() => void copy(r)} title={t("copy")}>
                      <code>{r.ref}</code>
                      {copied === r.jobId ? <Check size={15} /> : <Copy size={15} />}
                    </button>
                  )}
                  <p className="rc-text">{r.text}</p>
                  <button
                    className="link-btn rc-open"
                    onClick={() => {
                      onOpenChat(r.conversationId);
                      onClose();
                    }}
                  >
                    {t("rc_open")} <ArrowRight size={14} />
                  </button>
                </motion.li>
              ))}
            </AnimatePresence>
          </ul>
          {list.length === 0 && <p className="muted-box">{t("rc_none")}</p>}
        </>
      )}
    </Sheet>
  );
}
