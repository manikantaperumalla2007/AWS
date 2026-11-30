// Task status as a small mark that doesn't rely on colour alone: each state
// has its own shape or icon, and a text label for screen readers.

import { Check, Hourglass, Square, X } from "lucide-react";
import { useI18n } from "../lib/i18n";
import type { JobStatus } from "../lib/types";

export function StatusMark({ status }: { status: JobStatus | null }) {
  const { t } = useI18n();
  if (!status) return <span className="mark mark-none" aria-hidden="true" />;
  const label = t(`j_status_${status}` as "j_status_DONE");
  const kind = status === "DONE" ? "done" : status === "FAILED" ? "fail" : status === "ABORTED" ? "stop" : status === "WAITING_USER" ? "you" : status === "QUEUED" ? "wait" : "live";
  return (
    <span className={`mark mark-${kind}`} role="img" aria-label={label} title={label}>
      {kind === "done" && <Check size={11} strokeWidth={3.5} />}
      {kind === "fail" && <X size={11} strokeWidth={3.5} />}
      {kind === "stop" && <Square size={8} strokeWidth={4} />}
      {kind === "wait" && <Hourglass size={10} strokeWidth={3} />}
      {kind === "you" && <b>!</b>}
    </span>
  );
}
