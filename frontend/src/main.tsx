import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import "./styles/tokens.css";
import "./styles.css";
import "./styles/workbench.css";

window.addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  const key = "supplymind_chunk_reload_at";
  const now = Date.now();
  try {
    const lastReload = Number(sessionStorage.getItem(key) ?? 0);
    if (now - lastReload < 15_000) return;
    sessionStorage.setItem(key, String(now));
    window.location.reload();
  } catch {
    // Storage may be unavailable in a private or locked-down browser context.
    window.location.reload();
  }
});

createRoot(document.getElementById("root")!).render(<App />);
