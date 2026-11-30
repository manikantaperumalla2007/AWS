// "Full record": everything that is kept off the open request's one screen.
// The facts of the request, the register of everything said and done (with
// every earlier receipt in full), and the way to the live log.

import { BadgeCheck, ScanEye } from "lucide-react";
import { useEffect, useRef, type ComponentProps } from "react";
import { fieldLabel } from "../lib/fields";
import { useI18n } from "../lib/i18n";
import { officialHost } from "../lib/journey";
import type { JobResponse } from "../lib/types";
import { Register } from "./Register";
import { Sheet } from "./ui";

export function RecordSheet({
  open,
  onClose,
  token,
  title,
  openedAt,
  job,
  onBackstage,
  ...register
}: {
  open: boolean;
  onClose: () => void;
  token: string;
  /** The request in the person's words, used until a task has a goal. */
  title: string;
  openedAt: string;
  /** The latest task, if there is one. */
  job: JobResponse | null;
  /** Leaves the record and opens the live log. */
  onBackstage: () => void;
} & ComponentProps<typeof Register>) {
  const { t, lang } = useI18n();
  return (
    <Sheet open={open} onClose={onClose} title={t("record_title", { token })} subtitle={t("record_sub")} closeLabel={t("close")} wide>
      <RecordBody title={title} openedAt={openedAt} job={job} lang={lang} onBackstage={onBackstage} register={register} />
    </Sheet>
  );
}

function RecordBody({ title, openedAt, job, lang, onBackstage, register }: { title: string; openedAt: string; job: JobResponse | null; lang: "en" | "hi"; onBackstage: () => void; register: ComponentProps<typeof Register> }) {
  const { t } = useI18n();
  const end = useRef<HTMLDivElement>(null);
  const host = officialHost(job?.plan.start_url ?? null);
  const opened = new Date(openedAt).toLocaleDateString(lang === "hi" ? "hi-IN" : "en-IN", { day: "numeric", month: "short", year: "numeric" });

  // Open at the newest entry. The sheet's own scroller is moved (not scrollIntoView,
  // which would also try to scroll the page while the sheet is still sliding in).
  useEffect(() => {
    const scroller = end.current?.closest(".sheet-body");
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  }, [register.loaded]);

  return (
    <div className="k1-record">
      <dl className="k1-facts">
        <div>
          <dt>{t("file_subject")}</dt>
          <dd>{job?.plan.goal ?? title}</dd>
        </div>
        <div>
          <dt>{t("file_office")}</dt>
          <dd>{job?.plan.authority ?? t("file_office_pending")}</dd>
        </div>
        <div>
          <dt>{t("file_opened")}</dt>
          <dd>{opened}</dd>
        </div>
        {host && (
          <div>
            <dt>{t("j_official")}</dt>
            <dd className="is-official">
              <BadgeCheck size={15} /> {host}
            </dd>
          </div>
        )}
        {job && job.plan.fields_needed.length > 0 && (
          <div>
            <dt>{t("j_details")}</dt>
            <dd className="k1-chips">
              {job.plan.fields_needed.map((f) => (
                <span key={f} className="field-chip">
                  {fieldLabel(f, lang)}
                </span>
              ))}
            </dd>
          </div>
        )}
      </dl>

      <Register {...register} />

      <button type="button" className="btn btn-ghost k1-backstage" onClick={onBackstage}>
        <ScanEye size={17} /> {t("bs_open")}
      </button>
      <div ref={end} />
    </div>
  );
}
