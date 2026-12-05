import { createRoot } from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import "./index.css";
import "./clinic/clinic.css";

console.log("[Aura AI] Build loaded: 2026-12-05 v3 (Eager Leads + diagnostic chunk logger)");

// Auto-reload & diagnose when Vite fails to fetch a stale chunk after a new deployment
window.addEventListener("vite:preloadError", async (event) => {
  const errMsg = event?.payload?.message || String(event?.payload || "");
  const urlMatch = errMsg.match(/https?:\/\/[^\s'"]+/);
  const failedUrl = urlMatch ? urlMatch[0] : null;
  console.error("[Vite PreloadError]", {
    message: errMsg,
    failedUrl,
    currentUrl: window.location.href,
    time: new Date().toISOString(),
  });
  if (failedUrl) {
    try {
      const probe = await fetch(failedUrl, { cache: "no-store" });
      console.log("[Vite PreloadError Probe]", {
        url: failedUrl,
        status: probe.status,
        vercelCache: probe.headers.get("x-vercel-cache"),
        vercelId: probe.headers.get("x-vercel-id"),
      });
    } catch (probeErr) {
      console.error("[Vite PreloadError Probe Failed]", probeErr);
    }
  }
  const lastReload = sessionStorage.getItem("vite_preload_error_reload");
  const now = Date.now();
  if (!lastReload || now - parseInt(lastReload, 10) > 10000) {
    sessionStorage.setItem("vite_preload_error_reload", String(now));
    const u = new URL(window.location.href);
    u.searchParams.set("_cb", String(now));
    window.location.replace(u.toString());
  }
});

createRoot(document.getElementById("root")).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);
