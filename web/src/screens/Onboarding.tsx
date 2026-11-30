// First run, kept to two screens: pick a language, then name and state.
// Everything else (mobile, address, account numbers) is asked for in chat only
// when a task needs it, or added later under "My details".

import { AnimatePresence, motion } from "motion/react";
import { ArrowLeft, ArrowRight, Check, Sparkles } from "lucide-react";
import { useMemo, useState } from "react";
import { HeroScene } from "../components/art";
import { StateSelect, validateProfile } from "../components/ProfileFields";
import { Field, Spinner, TextInput } from "../components/ui";
import { errorMessage } from "../lib/errors";
import { cleanProfile } from "../lib/fields";
import { useI18n, type Lang } from "../lib/i18n";
import { useSession } from "../lib/session";
import type { Profile } from "../lib/types";
import { SplitLayout } from "./SplitLayout";

export const LANGUAGES: { code: Lang; name: string; hello: string }[] = [
  { code: "en", name: "English", hello: "Hello" },
  { code: "hi", name: "हिंदी", hello: "नमस्ते" },
  { code: "hinglish", name: "Hinglish", hello: "Namaste" },
];

export function Onboarding() {
  const { t, s, ui } = useI18n();
  const { api, access, setUser, setLang } = useSession();
  const [step, setStep] = useState<0 | 1>(0);
  const [p, setP] = useState<Profile>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errors = useMemo(() => validateProfile(p, [], t), [p, t]);
  const set = (k: string, v: string) => setP((x) => ({ ...x, [k]: v }));

  async function finish(profile: Profile) {
    if (!api || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { userId } = await api.createUser(profile);
      setUser({ userId, profile });
    } catch (err) {
      setError(errorMessage(err, access, t));
      setBusy(false);
    }
  }

  return (
    <SplitLayout art={<HeroScene />} hideLanguage>
      <div className="onboard">
        <div className="progress" aria-hidden="true">
          {[0, 1].map((i) => (
            <span key={i}>
              <motion.i initial={false} animate={{ scaleX: i <= step ? 1 : 0 }} transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }} />
            </span>
          ))}
        </div>
        <AnimatePresence mode="wait" initial={false}>
          {step === 0 ? (
            <motion.form
              key="welcome"
              className="onboard-step"
              initial={{ opacity: 0, x: -40 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -40 }}
              transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
              onSubmit={(e) => {
                e.preventDefault();
                setStep(1);
              }}
            >
              <span className="eyebrow">
                <Sparkles size={14} /> {s.brand}
              </span>
              <h1 className="display display-xl">{t("ob_welcome_title")}</h1>
              <p className="lede">{t("ob_welcome_sub")}</p>
              <div className="lang-cards" role="radiogroup" aria-label={t("ob_pick_lang")}>
                {LANGUAGES.map((l) => (
                  <button type="button" key={l.code} role="radio" aria-checked={ui === l.code} className={`lang-card${ui === l.code ? " on" : ""}`} onClick={() => setLang(l.code)}>
                    <span className="lang-hello">{l.hello}</span>
                    <span className="lang-name">{l.name}</span>
                    {ui === l.code && (
                      <motion.span layoutId="lang-check" className="lang-check">
                        <Check size={14} />
                      </motion.span>
                    )}
                  </button>
                ))}
              </div>
              <div className="onboard-actions">
                <span className="grow" />
                <button type="submit" className="btn btn-primary btn-lg">
                  {t("ob_start")} <ArrowRight size={18} />
                </button>
              </div>
            </motion.form>
          ) : (
            <motion.form
              key="basics"
              className="onboard-step"
              initial={{ opacity: 0, x: 40 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: 40 }}
              transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
              onSubmit={(e) => {
                e.preventDefault();
                if (!Object.keys(errors).length) void finish(cleanProfile(p));
              }}
            >
              <h1 className="display">{t("ob_basic_title")}</h1>
              <p className="lede">{t("ob_basic_sub")}</p>
              <Field label={t("ob_name_ph")} error={errors.full_name ?? null}>
                {(id) => <TextInput id={id} className="input input-xl" value={p.full_name ?? ""} onChange={(e) => set("full_name", e.target.value)} autoFocus autoComplete="name" />}
              </Field>
              <Field label={t("ob_state")}>{(id) => <StateSelect id={id} value={p.state ?? ""} onChange={(v) => set("state", v)} />}</Field>
              <p className="fine-print">{t("ob_later")}</p>
              {error && <p className="form-error">{error}</p>}
              <div className="onboard-actions">
                <button type="button" className="btn btn-ghost" onClick={() => setStep(0)} disabled={busy}>
                  <ArrowLeft size={18} /> {t("ob_back")}
                </button>
                <span className="grow" />
                <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => void finish({})}>
                  {t("ob_skip")}
                </button>
                <button type="submit" className="btn btn-primary btn-lg" disabled={busy}>
                  {busy && <Spinner />}
                  {busy ? t("ob_creating") : t("ob_create")}
                  {!busy && <ArrowRight size={18} />}
                </button>
              </div>
            </motion.form>
          )}
        </AnimatePresence>
      </div>
    </SplitLayout>
  );
}
