// Profile form pieces shared by "My details" and the in-chat details form,
// plus the checks that keep ID numbers out (the backend enforces them too).

import { AnimatePresence, motion } from "motion/react";
import { Plus, ShieldCheck, Trash } from "lucide-react";
import { STATES, cleanProfile, idFieldKind, looksLikeIdValue, toFieldName } from "../lib/fields";
import { useI18n, type I18n } from "../lib/i18n";
import type { Profile } from "../lib/types";
import { Field, TextInput } from "./ui";

export interface ExtraField {
  label: string;
  value: string;
}

export function validateProfile(p: Profile, extras: ExtraField[], t: I18n["t"]): Record<string, string> {
  const errors: Record<string, string> = {};
  const mobile = (p.mobile ?? "").replace(/[\s-]/g, "").replace(/^(\+91|0)/, "");
  if (p.mobile?.trim() && !/^[6-9]\d{9}$/.test(mobile)) errors.mobile = t("mobile_invalid");
  if (p.pincode?.trim() && !/^\d{6}$/.test(p.pincode.trim())) errors.pincode = t("pin_invalid");
  for (const [k, v] of Object.entries(p)) {
    const kind = idFieldKind(k);
    if (kind && v) errors[k] = t("id_field", { what: kind });
    else if (v && looksLikeIdValue(v)) errors[k] = t("id_value");
  }
  extras.forEach((x, i) => {
    const kind = idFieldKind(x.label);
    if (kind) errors[`extra-${i}`] = t("id_field", { what: kind });
    else if (x.value && looksLikeIdValue(x.value)) errors[`extra-${i}`] = t("id_value");
  });
  return errors;
}

export function buildProfile(p: Profile, extras: ExtraField[]): Profile {
  const out = cleanProfile(p);
  for (const x of extras) {
    const name = toFieldName(x.label);
    if (name && x.value.trim()) out[name] = x.value.trim();
  }
  return out;
}

export function StateSelect({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  const { t } = useI18n();
  return (
    <div className="select-wrap">
      <select id={id} className="input" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t("ob_state_ph")}</option>
        {STATES.map((st) => (
          <option key={st}>{st}</option>
        ))}
      </select>
    </div>
  );
}

export function PlaceFields({ p, set, err }: { p: Profile; set: (k: string, v: string) => void; err: (k: string) => string | null }) {
  const { t } = useI18n();
  return (
    <div className="grid-2">
      <Field label={t("ob_state")}>{(fid) => <StateSelect id={fid} value={p.state ?? ""} onChange={(v) => set("state", v)} />}</Field>
      <Field label={t("ob_district")}>{(fid) => <TextInput id={fid} value={p.district ?? ""} onChange={(e) => set("district", e.target.value)} />}</Field>
      <Field label={t("ob_city")}>{(fid) => <TextInput id={fid} value={p.city ?? ""} onChange={(e) => set("city", e.target.value)} autoComplete="address-level2" />}</Field>
      <Field label={t("ob_pincode")} error={err("pincode")}>
        {(fid) => <TextInput id={fid} value={p.pincode ?? ""} onChange={(e) => set("pincode", e.target.value)} inputMode="numeric" maxLength={6} autoComplete="postal-code" />}
      </Field>
      <div className="span-2">
        <Field label={t("ob_address")} error={err("address")}>
          {(fid) => <TextInput id={fid} value={p.address ?? ""} onChange={(e) => set("address", e.target.value)} autoComplete="street-address" />}
        </Field>
      </div>
    </div>
  );
}

export function AccountFields({
  p,
  set,
  err,
  extras,
  setExtras,
  errors,
}: {
  p: Profile;
  set: (k: string, v: string) => void;
  err: (k: string) => string | null;
  extras: ExtraField[];
  setExtras: (fn: (x: ExtraField[]) => ExtraField[]) => void;
  errors: Record<string, string>;
}) {
  const { t } = useI18n();
  return (
    <div className="stack">
      <Field label={t("ob_consumer")} error={err("consumer_number")}>
        {(fid) => <TextInput id={fid} value={p.consumer_number ?? ""} onChange={(e) => set("consumer_number", e.target.value)} inputMode="numeric" />}
      </Field>
      <AnimatePresence initial={false}>
        {extras.map((x, i) => (
          <motion.div key={i} className="extra-row" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} exit={{ opacity: 0, height: 0 }}>
            <div className="grid-2">
              <Field label={t("ob_field_name")}>
                {(fid) => (
                  <TextInput id={fid} value={x.label} placeholder={t("ob_field_name_ph")} onChange={(e) => setExtras((l) => l.map((y, j) => (j === i ? { ...y, label: e.target.value } : y)))} />
                )}
              </Field>
              <Field label={t("ob_field_value")} error={errors[`extra-${i}`] ?? null}>
                {(fid) => (
                  <div className="input-with-action">
                    <TextInput id={fid} value={x.value} onChange={(e) => setExtras((l) => l.map((y, j) => (j === i ? { ...y, value: e.target.value } : y)))} />
                    <button type="button" className="icon-btn" aria-label={t("pf_remove")} onClick={() => setExtras((l) => l.filter((_, j) => j !== i))}>
                      <Trash size={16} />
                    </button>
                  </div>
                )}
              </Field>
            </div>
          </motion.div>
        ))}
      </AnimatePresence>
      <button type="button" className="btn btn-dashed" onClick={() => setExtras((l) => [...l, { label: "", value: "" }])}>
        <Plus size={16} /> {t("ob_add_field")}
      </button>
    </div>
  );
}

export function VaultNote() {
  const { t } = useI18n();
  return (
    <div className="vault-note">
      <span className="vault-icon">
        <ShieldCheck size={20} />
      </span>
      <div>
        <strong>{t("ob_vault_title")}</strong>
        <p>{t("ob_vault_sub")}</p>
      </div>
    </div>
  );
}
