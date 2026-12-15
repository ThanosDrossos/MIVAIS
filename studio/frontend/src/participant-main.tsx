import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./participant/App";
import { chosenLang, IntlProvider } from "./lib/i18n";
import "./styles/base.css";
import "./styles/participant.css";

// A language chosen by the link (?lang=) is the page's language for screen readers; without one the
// participant pages are in English, as index.html says.
const lang = chosenLang();
if (lang) document.documentElement.lang = lang;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <IntlProvider>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </IntlProvider>
  </StrictMode>,
);
