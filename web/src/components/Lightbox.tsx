import { AnimatePresence, motion } from "motion/react";
import { ChevronLeft, ChevronRight, ExternalLink, X, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useState } from "react";
import { useI18n } from "../lib/i18n";
import type { Attachment } from "../lib/types";

export function Lightbox({ state, onClose, onIndex }: { state: { images: Attachment[]; index: number } | null; onClose: () => void; onIndex: (i: number) => void }) {
  const { t } = useI18n();
  const [zoom, setZoom] = useState(false);
  const n = state?.images.length ?? 0;
  const i = state?.index ?? 0;
  const img = state?.images[i];

  useEffect(() => setZoom(false), [i, state]);

  useEffect(() => {
    if (!state) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowRight" && n > 1) onIndex((i + 1) % n);
      if (e.key === "ArrowLeft" && n > 1) onIndex((i - 1 + n) % n);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [state, i, n, onClose, onIndex]);

  return (
    <AnimatePresence>
      {state && img && (
        <motion.div className="lightbox" role="dialog" aria-modal="true" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose}>
          <div className="lb-bar" onClick={(e) => e.stopPropagation()}>
            <span className="lb-count">{n > 1 ? `${i + 1} / ${n}` : ""}</span>
            <button className="icon-btn" onClick={() => setZoom((z) => !z)} aria-label={t("lb_zoom")}>
              {zoom ? <ZoomOut size={18} /> : <ZoomIn size={18} />}
            </button>
            {!img.url.startsWith("data:") && (
              <a className="icon-btn" href={img.url} target="_blank" rel="noopener noreferrer" aria-label={t("lb_open")}>
                <ExternalLink size={18} />
              </a>
            )}
            <button className="icon-btn" onClick={onClose} aria-label={t("lb_close")}>
              <X size={20} />
            </button>
          </div>
          <div className={`lb-stage${zoom ? " zoomed" : ""}`} onClick={(e) => e.stopPropagation()}>
            <AnimatePresence mode="wait">
              <motion.img
                key={img.key}
                src={img.url}
                alt=""
                onClick={() => setZoom((z) => !z)}
                initial={{ opacity: 0, scale: 0.94 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.97 }}
                transition={{ type: "spring", stiffness: 340, damping: 30 }}
              />
            </AnimatePresence>
          </div>
          {n > 1 && (
            <>
              <button className="lb-nav prev" onClick={(e) => (e.stopPropagation(), onIndex((i - 1 + n) % n))} aria-label="Previous">
                <ChevronLeft size={24} />
              </button>
              <button className="lb-nav next" onClick={(e) => (e.stopPropagation(), onIndex((i + 1) % n))} aria-label="Next">
                <ChevronRight size={24} />
              </button>
            </>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
