"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
} from "react";

type Theme = "light" | "dark" | "system";
type ResolvedTheme = "light" | "dark";

interface ThemeContextValue {
  theme: Theme;
  resolvedTheme: ResolvedTheme;
  setTheme: (theme: Theme) => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: "system",
  resolvedTheme: "light",
  setTheme: () => {},
});

export function useTheme() {
  return useContext(ThemeContext);
}

/**
 * The choice made on any Bulwark site (the bw_theme cookie on
 * bulwarkmail.org), then this site's own, then "system". The pre-paint
 * script in layout.tsx reads them in the same order.
 */
function storedTheme(): Theme {
  const cookie = /(?:^|;\s*)bw_theme=(light|dark)(?:;|$)/.exec(document.cookie)?.[1] as Theme | undefined;
  if (cookie) return cookie;
  try {
    const local = localStorage.getItem("theme");
    return local === "light" || local === "dark" ? local : "system";
  } catch {
    return "system";
  }
}

/** Shares the choice with the other Bulwark sites. */
function writeThemeCookie(theme: ResolvedTheme) {
  const host = location.hostname;
  const shared = host === "bulwarkmail.org" || host.endsWith(".bulwarkmail.org");
  document.cookie = `bw_theme=${theme}; Path=/; Max-Age=31536000; SameSite=Lax${shared ? "; Domain=bulwarkmail.org; Secure" : ""}`;
}

function getSystemTheme(): ResolvedTheme {
  if (typeof window === "undefined") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(() => {
    if (typeof window === "undefined") return "system";
    return storedTheme();
  });
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(() => {
    if (typeof window === "undefined") return "light";
    const stored = storedTheme();
    return stored === "system" ? getSystemTheme() : stored;
  });

  const resolvedTheme: ResolvedTheme = theme === "system" ? systemTheme : theme;

  useEffect(() => {
    document.documentElement.classList.toggle("dark", resolvedTheme === "dark");
  }, [resolvedTheme]);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = (e: MediaQueryListEvent) => setSystemTheme(e.matches ? "dark" : "light");
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  const setTheme = (t: Theme) => {
    setThemeState(t);
    localStorage.setItem("theme", t);
    if (t === "system") setSystemTheme(getSystemTheme());
    else writeThemeCookie(t);
  };

  return (
    <ThemeContext.Provider value={{ theme, resolvedTheme, setTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}
