// Settings: language, theme, text size, alerts, connection and sign-out.
// Sign-out lives here, behind a confirmation, because it clears this browser's
// chats and receipts.

import { FlaskConical, LogOut, Monitor, Moon, Radio, Sun } from "lucide-react";
import { useState } from "react";
import { askNotificationPermission, chime, notificationState } from "../lib/alerts";
import { useI18n } from "../lib/i18n";
import { useSession, type TextSize, type Theme } from "../lib/session";
import { LANGUAGES } from "../screens/Onboarding";
import { ConfirmDialog, Segmented, Sheet, Toggle } from "./ui";

export function SettingsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const { lang, setLang, theme, setTheme, prefs, setPrefs, connection, disconnect, signOut } = useSession();
  const [confirm, setConfirm] = useState(false);
  const [perm, setPerm] = useState(notificationState);

  async function toggleNotify(on: boolean) {
    if (!on) return setPrefs({ notify: false });
    const ok = await askNotificationPermission();
    setPerm(notificationState());
    setPrefs({ notify: ok, notifyAsked: true });
  }

  return (
    <>
      <Sheet open={open} onClose={onClose} title={t("settings")} closeLabel={t("close")}>
        <div className="settings">
          <section>
            <h3>{t("set_language")}</h3>
            <div className="choice-row" role="radiogroup" aria-label={t("set_language")}>
              {LANGUAGES.map((l) => (
                <button key={l.code} role="radio" aria-checked={lang === l.code} className={`choice${lang === l.code ? " on" : ""}`} onClick={() => setLang(l.code)}>
                  <strong>{l.hello}</strong>
                  <small>{l.name}</small>
                </button>
              ))}
            </div>
          </section>

          <section>
            <h3>{t("set_text")}</h3>
            <div className="choice-row" role="radiogroup" aria-label={t("set_text")}>
              {(
                [
                  ["normal", t("text_normal"), 15],
                  ["large", t("text_large"), 18],
                  ["xl", t("text_xl"), 21],
                ] as [TextSize, string, number][]
              ).map(([value, label, px]) => (
                <button key={value} role="radio" aria-checked={prefs.textSize === value} className={`choice${prefs.textSize === value ? " on" : ""}`} onClick={() => setPrefs({ textSize: value })}>
                  <strong style={{ fontSize: px }}>Aa</strong>
                  <small>{label}</small>
                </button>
              ))}
            </div>
          </section>

          <section>
            <h3>{t("set_theme")}</h3>
            <Segmented<Theme>
              label={t("set_theme")}
              value={theme}
              onChange={setTheme}
              options={[
                { value: "light", label: <><Sun size={14} /> {t("theme_light")}</> },
                { value: "system", label: <><Monitor size={14} /> {t("theme_system")}</> },
                { value: "dark", label: <><Moon size={14} /> {t("theme_dark")}</> },
              ]}
            />
          </section>

          <section>
            <h3>{t("set_alerts")}</h3>
            <Toggle
              label={t("alerts_sound")}
              checked={prefs.sound}
              onChange={(v) => {
                setPrefs({ sound: v });
                if (v) chime("need");
              }}
            />
            <Toggle
              label={t("alerts_notify")}
              hint={perm === "denied" ? t("alerts_blocked") : t("alerts_notify_hint")}
              checked={prefs.notify && perm === "granted"}
              disabled={perm === "denied" || perm === "unsupported"}
              onChange={(v) => void toggleNotify(v)}
            />
          </section>

          <section>
            <h3>{t("set_connection")}</h3>
            <div className="conn-row">
              <span className={`mode-badge mode-${connection?.mode}`}>
                {connection?.mode === "demo" ? <FlaskConical size={12} /> : <Radio size={12} />}
                {connection?.mode === "demo" ? t("mode_demo") : t("mode_live")}
              </span>
              <p>{connection?.mode === "demo" ? t("conn_demo") : t("conn_live")}</p>
            </div>
            <button className="btn btn-ghost" onClick={disconnect}>
              {t("conn_change")}
            </button>
          </section>

          <section className="settings-danger">
            <button className="btn btn-danger-quiet" onClick={() => setConfirm(true)}>
              <LogOut size={16} /> {t("set_signout")}
            </button>
          </section>
        </div>
      </Sheet>
      <ConfirmDialog
        open={confirm}
        title={t("signout_title")}
        body={t("signout_body")}
        confirmLabel={t("signout_confirm")}
        cancelLabel={t("cancel")}
        danger
        onCancel={() => setConfirm(false)}
        onConfirm={() => {
          setConfirm(false);
          onClose();
          signOut();
        }}
      />
    </>
  );
}
