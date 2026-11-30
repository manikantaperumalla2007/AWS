// "My details": edit the profile used to fill forms. Values shown come from
// this browser (the API never returns them); saving sends only what changed,
// with null for removed fields.

import { motion } from "motion/react";
import { Check } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { AccountFields, PlaceFields, VaultNote, buildProfile, validateProfile, type ExtraField } from "./ProfileFields";
import { errorMessage } from "../lib/errors";
import { CORE_FIELDS, fieldLabel } from "../lib/fields";
import { useI18n } from "../lib/i18n";
import { useSession } from "../lib/session";
import type { Profile } from "../lib/types";
import { Field, Sheet, Spinner, TextInput } from "./ui";

export function ProfileSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, lang } = useI18n();
  const { api, access, user, setUser, setProfile } = useSession();
  const [p, setP] = useState<Profile>({});
  const [extras, setExtras] = useState<ExtraField[]>([]);
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !user) return;
    const core: Profile = {};
    const ex: ExtraField[] = [];
    for (const [k, v] of Object.entries(user.profile)) {
      if ((CORE_FIELDS as readonly string[]).includes(k)) core[k] = v;
      else ex.push({ label: fieldLabel(k, "en"), value: v });
    }
    setP(core);
    setExtras(ex);
    setState("idle");
    setError(null);
  }, [open, user]);

  const errors = useMemo(() => validateProfile(p, extras, t), [p, extras, t]);
  const set = (k: string, v: string) => {
    setP((x) => ({ ...x, [k]: v }));
    setState("idle");
  };
  const err = (k: string) => (p[k] ? (errors[k] ?? null) : null);

  async function save() {
    if (!api || Object.keys(errors).length) return;
    const next = buildProfile(p, extras);
    if (!user) {
      // A guest who has not handed over a slip yet has no record on the server: make it now.
      if (!Object.keys(next).length) return setState("saved");
      setState("saving");
      setError(null);
      try {
        const { userId } = await api.createUser(next);
        setUser({ userId, profile: next });
        setState("saved");
      } catch (e) {
        setError(errorMessage(e, access, t));
        setState("idle");
      }
      return;
    }
    const patch: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(next)) if (user.profile[k] !== v) patch[k] = v;
    for (const k of Object.keys(user.profile)) if (!(k in next)) patch[k] = null;
    if (!Object.keys(patch).length) {
      setState("saved");
      return;
    }
    setState("saving");
    setError(null);
    try {
      await api.updateProfile(user.userId, patch);
      setProfile(next);
      setState("saved");
    } catch (e) {
      setError(errorMessage(e, access, t));
      setState("idle");
    }
  }

  return (
    <Sheet open={open} onClose={onClose} title={t("pf_title")} subtitle={t("pf_sub")} closeLabel={t("close")} wide>
      <form
        className="stack profile-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="grid-2">
          <div className="span-2">
            <Field label={fieldLabel("full_name", lang)}>{(id) => <TextInput id={id} value={p.full_name ?? ""} onChange={(e) => set("full_name", e.target.value)} />}</Field>
          </div>
          <Field label={t("ob_mobile")} error={err("mobile")}>
            {(id) => (
              <div className="input-prefix">
                <span>+91</span>
                <TextInput id={id} value={p.mobile ?? ""} onChange={(e) => set("mobile", e.target.value)} inputMode="tel" />
              </div>
            )}
          </Field>
          <Field label={t("ob_email")}>{(id) => <TextInput id={id} type="email" value={p.email ?? ""} onChange={(e) => set("email", e.target.value)} />}</Field>
        </div>
        <PlaceFields p={p} set={set} err={err} />
        <AccountFields
          p={p}
          set={set}
          err={err}
          extras={extras}
          setExtras={(fn) => {
            setExtras(fn);
            setState("idle");
          }}
          errors={errors}
        />
        <VaultNote />
        <p className="fine-print">{t("pf_local_note")}</p>
        {error && <p className="form-error">{error}</p>}
        <div className="sheet-actions">
          <motion.button className={`btn btn-primary btn-lg${state === "saved" ? " is-saved" : ""}`} disabled={state === "saving" || Object.keys(errors).length > 0} layout>
            {state === "saving" ? <Spinner /> : state === "saved" ? <Check size={18} /> : null}
            {state === "saving" ? t("pf_saving") : state === "saved" ? t("pf_saved") : t("pf_save")}
          </motion.button>
        </div>
      </form>
    </Sheet>
  );
}
