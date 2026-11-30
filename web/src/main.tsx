import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/fraunces/full.css";
import "@fontsource-variable/plus-jakarta-sans";
import "@fontsource-variable/noto-sans-devanagari";
import "@fontsource-variable/noto-serif-devanagari";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource/kalam/400.css";
import "@fontsource/kalam/700.css";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/desk.css";
import "./styles/khidki.css";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
