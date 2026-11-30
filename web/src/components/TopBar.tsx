// Navigation: four buttons that float on the wall, top right (counter,
// receipts, settings, details), with the small Live / Demo mark beside them.
// On phones they are a bottom tab bar. There is no bar and no logo.

import { FlaskConical, Globe, House, Radio, ReceiptText, Settings } from "lucide-react";
import { useI18n } from "../lib/i18n";
import { REC } from "../lib/rec";
import { useSession } from "../lib/session";

export function TopBar({
  onDesk,
  atDesk,
  onOpenReceipts,
  onOpenProfile,
  onOpenSettings,
}: {
  onDesk: () => void;
  atDesk: boolean;
  onOpenReceipts: () => void;
  onOpenProfile: () => void;
  onOpenSettings: () => void;
}) {
  const { t } = useI18n();
  const { user, receipts, connection, access } = useSession();
  const name = user?.profile.full_name?.trim() || "";
  const initials =
    name
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase())
      .join("") || "•";
  const demo = connection?.mode === "demo";

  return (
    <header className={`topbar${atDesk ? " at-desk" : ""}`}>
      {/* Recording mode (?rec=1) leaves the "Demo" pill out. */}
      {!(demo && REC) && (
        <span className={`mode-badge mode-${connection.mode}`} title={demo ? t("mode_demo_hint") : access === "guest" ? t("guest_hint") : undefined}>
          {demo ? <FlaskConical size={12} /> : access === "guest" ? <Globe size={12} /> : <Radio size={12} />}
          {demo ? t("mode_demo") : access === "guest" ? t("mode_public") : t("mode_live")}
        </span>
      )}
      <nav className="topnav" aria-label={t("menu")}>
        <button className={`topnav-btn${atDesk ? " on" : ""}`} onClick={onDesk} aria-current={atDesk ? "page" : undefined} title={t("nav_desk")}>
          <House size={18} />
          <span>{t("nav_desk")}</span>
        </button>
        <button className="topnav-btn" onClick={onOpenReceipts} title={t("receipts")}>
          <ReceiptText size={18} />
          <span>{t("receipts")}</span>
          {receipts.length > 0 && <i className="count-pill">{receipts.length}</i>}
        </button>
        <button className="topnav-btn" onClick={onOpenSettings} title={t("settings")}>
          <Settings size={18} />
          <span>{t("settings")}</span>
        </button>
        <button className="topnav-btn topnav-me" onClick={onOpenProfile} title={t("my_details")}>
          <b className="avatar">{initials}</b>
          <span>{t("my_details")}</span>
        </button>
      </nav>
    </header>
  );
}
