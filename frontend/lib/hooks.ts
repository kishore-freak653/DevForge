"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { getErrorMessage } from "./errors";

interface FetchState<T> {
  key: string | null;
  data: T | undefined;
  error: string | null;
}

/**
 * Minimal data-fetching hook. `key` identifies the request; pass null to skip.
 * `loading` is derived: true until data for the current key has arrived.
 */
export function useFetch<T>(key: string | null, fetcher: () => Promise<T>) {
  const [state, setState] = useState<FetchState<T>>({ key: null, data: undefined, error: null });
  const [nonce, setNonce] = useState(0);
  const fetcherRef = useRef(fetcher);

  useEffect(() => {
    fetcherRef.current = fetcher;
  });

  useEffect(() => {
    if (key === null) return;
    let active = true;
    fetcherRef
      .current()
      .then((data) => {
        if (active) setState({ key, data, error: null });
      })
      .catch((err: unknown) => {
        if (active) setState((s) => ({ key, data: s.key === key ? s.data : undefined, error: getErrorMessage(err) }));
      });
    return () => {
      active = false;
    };
  }, [key, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  const mutate = useCallback(
    (updater: (prev: T | undefined) => T | undefined) =>
      setState((s) => ({ ...s, data: updater(s.data) })),
    [],
  );

  const fresh = state.key === key;
  return {
    data: fresh ? state.data : undefined,
    error: fresh ? state.error : null,
    loading: key !== null && !fresh,
    reload,
    mutate,
  };
}

// ---- Theme (stored on <html class="dark">, persisted in localStorage) ----

type Theme = "dark" | "light";
const themeListeners = new Set<() => void>();

function subscribeTheme(cb: () => void) {
  themeListeners.add(cb);
  return () => themeListeners.delete(cb);
}

function getTheme(): Theme {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

export function setTheme(theme: Theme) {
  document.documentElement.classList.toggle("dark", theme === "dark");
  try {
    localStorage.setItem("theme", theme);
  } catch {
    /* storage unavailable */
  }
  themeListeners.forEach((l) => l());
}

export function useTheme() {
  const theme = useSyncExternalStore<Theme>(subscribeTheme, getTheme, () => "dark");
  const toggle = useCallback(() => setTheme(getTheme() === "dark" ? "light" : "dark"), []);
  return { theme, toggle };
}
