import { motion } from "motion/react";
import { ArrowRight, FlaskConical, KeyRound, Link2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { HeroScene } from "../components/art";
import { Field, TextInput, Spinner } from "../components/ui";
import { DEFAULT_API_URL, HttpApi } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { useSession } from "../lib/session";
import { ApiError } from "../lib/types";
import { SplitLayout } from "./SplitLayout";

export function ConnectScreen() {
  const { t } = useI18n();
  const { connect } = useSession();
  const [url, setUrl] = useState(DEFAULT_API_URL);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!key.trim() || !url.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await new HttpApi(url.trim(), key.trim()).ping();
      connect({ mode: "live", apiUrl: url.trim(), apiKey: key.trim() });
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? t("connect_bad_key") : t("connect_network"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SplitLayout art={<HeroScene />}>
      <motion.div className="card connect-card" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }}>
        <h1 className="display">{t("connect_title")}</h1>
        <p className="lede">{t("connect_sub")}</p>
        <form onSubmit={submit} className="stack">
          <Field label={t("connect_url")}>
            {(id) => (
              <div className="input-icon">
                <Link2 size={16} />
                <TextInput id={id} value={url} onChange={(e) => setUrl(e.target.value)} inputMode="url" />
              </div>
            )}
          </Field>
          <Field label={t("connect_key")} hint={t("connect_key_hint")} error={error}>
            {(id) => (
              <div className="input-icon">
                <KeyRound size={16} />
                <TextInput id={id} type="password" value={key} onChange={(e) => setKey(e.target.value)} autoFocus />
              </div>
            )}
          </Field>
          <button className="btn btn-primary btn-lg" disabled={busy || !key.trim()}>
            {busy ? <Spinner /> : null}
            {busy ? t("connect_checking") : t("connect_btn")}
            {!busy && <ArrowRight size={18} />}
          </button>
        </form>
        <div className="or">
          <span>{t("connect_or")}</span>
        </div>
        <button className="demo-tile" onClick={() => connect({ mode: "demo", apiUrl: "", apiKey: "" })}>
          <span className="demo-tile-icon">
            <FlaskConical size={20} />
          </span>
          <span>
            <strong>{t("connect_demo")}</strong>
            <small>{t("connect_demo_sub")}</small>
          </span>
          <ArrowRight size={18} className="demo-tile-arrow" />
        </button>
      </motion.div>
    </SplitLayout>
  );
}
