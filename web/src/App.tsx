import { MotionConfig } from "motion/react";
import { I18nProvider } from "./lib/i18n";
import { SessionProvider, useSession } from "./lib/session";
import { ConnectScreen } from "./screens/ConnectScreen";
import { Onboarding } from "./screens/Onboarding";
import { Workspace } from "./screens/Workspace";

export function App() {
  return (
    <SessionProvider>
      <MotionConfig reducedMotion="user">
        <Localized />
      </MotionConfig>
    </SessionProvider>
  );
}

function Localized() {
  const { lang } = useSession();
  return (
    <I18nProvider lang={lang}>
      <Screens />
    </I18nProvider>
  );
}

function Screens() {
  const { connection, user } = useSession();
  if (!connection) return <ConnectScreen />;
  if (!user) return <Onboarding />;
  return <Workspace />;
}
