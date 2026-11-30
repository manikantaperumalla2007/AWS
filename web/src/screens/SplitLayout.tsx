import type { ReactNode } from "react";
import { Logo, Wordmark } from "../components/art";
import { Segmented } from "../components/ui";
import { useI18n, type Lang } from "../lib/i18n";
import { useSession } from "../lib/session";

/** Welcome screens: illustration on the left, the task on the right. */
export function SplitLayout({ art, children, hideLanguage }: { art: ReactNode; children: ReactNode; hideLanguage?: boolean }) {
  const { t, s } = useI18n();
  const { lang, setLang } = useSession();
  return (
    <div className="split">
      <aside className="split-art">
        <div className="split-brand">
          <Logo size={40} />
          <Wordmark name={s.brand} />
        </div>
        <div className="split-illus">{art}</div>
        <p className="split-tag">{t("tagline")}</p>
      </aside>
      <main className="split-main">
        <div className="split-top">
          <div className="split-brand mobile-only">
            <Logo size={32} />
            <Wordmark name={s.brand} />
          </div>
          {!hideLanguage && (
            <Segmented<Lang>
              label={t("set_language")}
              value={lang}
              onChange={setLang}
              options={[
                { value: "en", label: "English" },
                { value: "hi", label: "हिंदी" },
                { value: "hinglish", label: "Hinglish" },
              ]}
            />
          )}
        </div>
        <div className="split-content">{children}</div>
      </main>
    </div>
  );
}
