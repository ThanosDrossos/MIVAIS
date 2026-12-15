import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

type Dict = Record<string, string>;
type Vars = Record<string, string | number>;
type Translate = (key: string, vars?: Vars) => string;

interface IntlContextValue {
  lang: string;
  t: Translate;
}

/** Puts each `{name}` of `text` that `vars` has a value for in its place. */
function fill(text: string, vars?: Vars): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}

const IntlContext = createContext<IntlContextValue>({
  lang: "en",
  t: (key, vars) => fill(key, vars),
});

const LANG_KEY = "mivais.lang";

/**
 * The language a link chose with `?lang=`. It is kept in the tab's sessionStorage, so that a
 * reload or a page loaded later in the tab (whose URL no longer carries it) stays in it. Null when
 * no link in this tab chose one.
 */
export function chosenLang(): string | null {
  if (typeof window === "undefined") return null;
  const fromQuery = new URLSearchParams(window.location.search).get("lang")?.toLowerCase() || null;
  try {
    if (fromQuery) window.sessionStorage.setItem(LANG_KEY, fromQuery);
    return fromQuery ?? window.sessionStorage.getItem(LANG_KEY);
  } catch {
    // storage blocked — the query alone decides
    return fromQuery;
  }
}

function resolveLang(): string {
  if (typeof window === "undefined") return "en";
  const chosen = chosenLang();
  if (chosen) return chosen;
  const nav = window.navigator?.language;
  if (nav) return nav.split("-")[0].toLowerCase();
  return "en";
}


export function IntlProvider({ children }: { children: ReactNode }) {
  const [lang] = useState(resolveLang);
  const [dict, setDict] = useState<Dict>({});

  useEffect(() => {
    if (lang === "en") return;
    let cancelled = false;
    fetch(`/api/i18n/${lang}.json`)
      .then((r) => (r.ok ? r.json() : {}))
      .then((d: Dict) => {
        if (!cancelled) setDict(d);
      })
      .catch(() => {
        // missing/failed locale — fall back to source strings
      });
    return () => {
      cancelled = true;
    };
  }, [lang]);

  const value = useMemo<IntlContextValue>(
    () => ({
      lang,
      t: (key, vars) => fill(dict[key] ?? key, vars),
    }),
    [dict, lang],
  );
  return <IntlContext.Provider value={value}>{children}</IntlContext.Provider>;
}

export function useT(): Translate {
  return useContext(IntlContext).t;
}

export function useLang(): string {
  return useContext(IntlContext).lang;
}
