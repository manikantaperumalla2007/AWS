// Where a task stands, worked out from its plan and what it has reported so
// far: the ordered steps ("stations") for the token ticket, and whether the
// site it is using is an official government address.

import type { StringKey } from "./i18n";
import type { JobResponse } from "./types";

export interface Station {
  id: string;
  label: StringKey;
  reached: boolean;
}

export function stationsFor(job: JobResponse): Station[] {
  const flow = job.plan.flow;
  const st = new Set(job.stagesSent);
  const after = (s: JobResponse["status"][]) => s.includes(job.status);
  const running = after(["RUNNING", "WAITING_USER", "VERIFYING", "DONE", "FAILED", "ABORTED"]);
  const list: Station[] = [
    { id: "understood", label: "j_understood", reached: true },
    { id: "opening", label: "j_opening", reached: st.has("started") || after(["SENT"]) || running },
  ];
  if (flow.some((f) => f.startsWith("LOGIN"))) list.push({ id: "login", label: "j_login", reached: st.has("logging_in") || st.has("filling") || st.has("submitting") });
  if (flow.includes("FILL") || flow.includes("UPLOAD")) list.push({ id: "filling", label: "j_filling", reached: st.has("filling") || st.has("submitting") });
  else list.push({ id: "searching", label: "j_searching", reached: running });
  if (flow.includes("SUBMIT")) list.push({ id: "submitting", label: "j_submitting", reached: st.has("submitting") });
  list.push({ id: "checking", label: "j_checking", reached: after(["VERIFYING", "DONE"]) });
  list.push({ id: "done", label: "j_done", reached: job.status === "DONE" });
  // A later station implies the earlier ones.
  let seen = false;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]!.reached) seen = true;
    else if (seen) list[i]!.reached = true;
  }
  return list;
}

/** The steps drawn as dots on the token ticket (the final "Done" station is the receipt, not a dot) and which one the task is at. */
export function stepOf(job: JobResponse): { dots: Station[]; current: number } {
  const stations = stationsFor(job);
  const dots = stations.slice(0, -1);
  const reached = stations.reduce((acc, s, i) => (s.reached ? i : acc), 0);
  return { dots, current: Math.min(reached, dots.length - 1) };
}

/** The host of an official .gov.in / .nic.in address, if the plan has one. */
export function officialHost(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && /\.(gov|nic)\.in$/i.test(u.hostname) ? u.hostname.replace(/^www\./, "") : null;
  } catch {
    return null;
  }
}
