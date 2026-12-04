declare const __ORGOPS_UI_BUILD_ID__: string | undefined;

const RELOAD_GUARD_KEY = "orgops.admin-ui.lastAutoReloadAt";
const MIN_RELOAD_INTERVAL_MS = 15_000;
const POLL_INTERVAL_MS = 60_000;

function canReloadNow(): boolean {
  try {
    const raw = window.sessionStorage.getItem(RELOAD_GUARD_KEY);
    const last = raw ? Number(raw) : 0;
    if (Number.isFinite(last) && Date.now() - last < MIN_RELOAD_INTERVAL_MS) {
      return false;
    }
    window.sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
    return true;
  } catch {
    return true;
  }
}

function hasActiveTextEntry(): boolean {
  const active = document.activeElement;
  if (!active) return false;
  if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) {
    return active.value.trim().length > 0;
  }
  return false;
}

export function startVersionMonitor() {
  if (typeof window === "undefined" || import.meta.env.DEV) return;
  const currentBuildId =
    typeof __ORGOPS_UI_BUILD_ID__ === "string" ? __ORGOPS_UI_BUILD_ID__ : "";
  if (!currentBuildId) return;

  window.addEventListener("vite:preloadError", (event) => {
    event.preventDefault();
    if (canReloadNow()) {
      window.location.reload();
    }
  });

  const base = (import.meta.env.BASE_URL || "/").replace(/\/?$/, "/");
  let pendingReload = false;

  const triggerReloadIfSafe = () => {
    if (!pendingReload) return;
    if (hasActiveTextEntry()) return;
    if (canReloadNow()) {
      window.location.reload();
    }
  };

  const checkVersion = async () => {
    try {
      const response = await fetch(`${base}version.json?t=${Date.now()}`, {
        cache: "no-store",
        headers: { "Cache-Control": "no-cache" },
      });
      if (!response.ok) return;
      const data = (await response.json()) as { buildId?: unknown };
      if (typeof data.buildId === "string" && data.buildId && data.buildId !== currentBuildId) {
        pendingReload = true;
        window.dispatchEvent(new CustomEvent("orgops:ui-update-available", { detail: data.buildId }));
        triggerReloadIfSafe();
      }
    } catch {
      // Ignore transient offline/network errors.
    }
  };

  const timer = window.setInterval(() => {
    if (document.visibilityState === "visible") {
      void checkVersion();
    }
  }, POLL_INTERVAL_MS);

  const onVisible = () => {
    if (document.visibilityState === "visible") {
      void checkVersion();
    }
  };
  const onFocus = () => {
    if (pendingReload) triggerReloadIfSafe();
    else void checkVersion();
  };

  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onFocus);

  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onFocus);
  };
}
