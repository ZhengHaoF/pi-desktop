import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./globals.css";
import { ensureRpc } from "./lib/api-client";

const isDetachedBrowser = new URLSearchParams(window.location?.search ?? "").get("window") === "browser";
const DetachedBrowserApp = lazy(() =>
  import("./components/browser/DetachedBrowserApp").then((module) => ({ default: module.DetachedBrowserApp })),
);

// Boot RPC early so the first UI interactions are ready in the main window.
if (!isDetachedBrowser) {
  void ensureRpc().catch((err) => {
    console.error("[pi-desktop] failed to connect to agent host:", err);
  });
}

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");

createRoot(root).render(
  <StrictMode>
    {isDetachedBrowser ? (
      <Suspense fallback={null}>
        <DetachedBrowserApp />
      </Suspense>
    ) : (
      <App />
    )}
  </StrictMode>,
);
