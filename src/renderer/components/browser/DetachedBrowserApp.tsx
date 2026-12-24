import { useEffect } from "react";
import { useI18n } from "@/i18n";
import { BrowserDock } from "./BrowserDock";

function applyStoredTheme(): void {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem("pi-theme");
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  const dark =
    stored === "dark" || (stored !== "light" && (window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false));
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
}

export function DetachedBrowserApp() {
  const { t } = useI18n();

  useEffect(() => {
    document.title = t("browserDetachedWindowTitle", "Pi Browser");
  }, [t]);

  useEffect(() => {
    applyStoredTheme();
    const onStorage = (event: StorageEvent) => {
      if (event.key === "pi-theme" || event.key === null) applyStoredTheme();
    };
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    const onMediaChange = () => applyStoredTheme();
    window.addEventListener("storage", onStorage);
    media?.addEventListener?.("change", onMediaChange);
    return () => {
      window.removeEventListener("storage", onStorage);
      media?.removeEventListener?.("change", onMediaChange);
    };
  }, []);

  return (
    <div style={{ width: "100vw", height: "100vh", overflow: "hidden", display: "flex", flexDirection: "column" }}>
      <BrowserDock visible ownerSessionId={null} host="window" />
    </div>
  );
}
