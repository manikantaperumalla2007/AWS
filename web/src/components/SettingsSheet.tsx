// Settings: language, theme, text size, alerts, connection and sign-out.
// Sign-out lives here, behind a confirmation, because it clears this browser's
// chats and receipts.
// Connection: the app opens as the public version (no key). The owner pastes
// the key under "Owner access"; it is checked first and kept in this browser
// only. "Use the public version" drops it again; the offline demo stays one tap away.

import { FlaskConical, Globe, KeyRound, LogOut, Monitor, Moon, Radio, Sun } from "lucide-react";
import { useState, type FormEvent } from "react";
import { askNotificationPermission, chime, notificationState } from "../lib/alerts";
import { HttpApi } from "../lib/api";
import { DEFAULT_API_URL } from "../lib/connection";
import { useI18n } from "../lib/i18n";
import { useSession, type TextSize, type Theme } from "../lib/session";
import { ApiError } from "../lib/types";
import { LANGUAGES } from "../screens/Onboarding";
import { ConfirmDialog, Field, Segmented, Sheet, Spinner, TextInput, Toggle } from "./ui";

const ENV_URL = (import.meta.env.VITE_GOVAGENT_API_URL as string | undefined)?.trim();

export function SettingsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const { lang, setLang, theme, setTheme, prefs, setPrefs, access, connectOwner, connectPublic, connectDemo, signOut } = useSession();
  const [confirm, setConfirm] = useState(false);
  const [perm, setPerm] = useState(notificationState);
  const [key, setKey] = useState("");
  const [checking, setChecking] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);

  async function submitKey(e: FormEvent) {
    e.preventDefault();
    const k = key.trim();
    if (!k || checking) return;
    setChecking(true);
    setKeyError(null);
    try {
      // The same check as before: a wrong key is a 401, never quietly treated as a guest.
      await new HttpApi(ENV_URL || DEFAULT_API_URL, k).ping();
      connectOwner(k);
      setKey("");
    } catch (err) {
      setKeyError(err instanceof ApiError && err.status === 401 ? t("connect_bad_key") : t("connect_network"));
    } finally {
      setChecking(false);
    }
  }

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

          <section className="conn">
            <h3>{t("set_connection")}</h3>
            <div className="conn-row">
              <span className={`mode-badge mode-${access === "demo" ? "demo" : "live"}`}>
                {access === "demo" ? <FlaskConical size={12} /> : access === "guest" ? <Globe size={12} /> : <Radio size={12} />}
                {access === "demo" ? t("mode_demo") : access === "guest" ? t("mode_public") : t("mode_live")}
              </span>
              <p>{access === "demo" ? t("conn_demo") : access === "guest" ? t("conn_public") : t("conn_owner")}</p>
            </div>

            <form className="conn-owner" onSubmit={(e) => void submitKey(e)}>
              <h4>{t("own_title")}</h4>
              <Field label={t("connect_key")} hint={t("own_sub")} error={keyError}>
                {(id) => (
                  <div className="input-icon">
                    <KeyRound size={16} />
                    <TextInput id={id} type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" />
                  </div>
                )}
              </Field>
              <button type="submit" className="btn btn-primary" disabled={checking || !key.trim()}>
                {checking && <Spinner />}
                {checking ? t("connect_checking") : t("own_use")}
              </button>
            </form>

            {access !== "guest" && (
              <button type="button" className="btn btn-ghost" onClick={connectPublic}>
                <Globe size={16} /> {t("use_public")}
              </button>
            )}
            {access !== "demo" && (
              <button type="button" className="btn btn-ghost" onClick={connectDemo} title={t("connect_demo_sub")}>
                <FlaskConical size={16} /> {t("connect_demo")}
              </button>
            )}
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
