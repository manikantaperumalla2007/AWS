import { MotionConfig } from "motion/react";
import { I18nProvider } from "./lib/i18n";
import { SessionProvider, useSession } from "./lib/session";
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
  const { access, user } = useSession();
  // A guest (the public version) opens straight at the counter: no connect screen and no
  // sign-up. Their user record is made when they hand over their first slip.
  if (!user && access !== "guest") return <Onboarding />;
  return <Workspace />;
}
