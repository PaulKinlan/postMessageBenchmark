// Progressive UI enhancements: two-state theme toggle, dialog light-dismiss fallback,
// and lightweight native-popover fallback without external dependencies.

const THEME_STORAGE_KEY = "color-scheme";
let enhancementsInitialized = false;

function readStoredTheme() {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    return raw === "light" || raw === "dark" ? raw : null;
  } catch {
    return null;
  }
}

function writeStoredTheme(value) {
  try {
    if (value === "light" || value === "dark") {
      localStorage.setItem(THEME_STORAGE_KEY, value);
    } else {
      localStorage.removeItem(THEME_STORAGE_KEY);
    }
  } catch {
    // ignore storage restriction
  }
}

function applyThemeState(stored, systemDark, toggleBtn) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (stored === "light" || stored === "dark") {
    if (meta) meta.setAttribute("content", stored);
    document.documentElement.dataset.theme = stored;
  } else {
    if (meta) meta.setAttribute("content", "light dark");
    delete document.documentElement.dataset.theme;
  }

  if (!toggleBtn) return;
  if (stored) {
    toggleBtn.textContent = "System theme";
    toggleBtn.setAttribute("aria-pressed", "true");
    toggleBtn.title = `Pinned ${stored} theme — click to follow system preference`;
  } else {
    toggleBtn.textContent = systemDark ? "Light theme" : "Dark theme";
    toggleBtn.setAttribute("aria-pressed", "false");
    toggleBtn.title = `Following system (${systemDark ? "dark" : "light"}) — click to override`;
  }
}

export function initThemeToggle() {
  const toggleBtn = document.getElementById("btn-theme-toggle");
  const media =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : { matches: false, addEventListener: null };

  let stored = readStoredTheme();
  applyThemeState(stored, Boolean(media.matches), toggleBtn);

  media.addEventListener?.("change", () => {
    stored = readStoredTheme();
    applyThemeState(stored, Boolean(media.matches), toggleBtn);
  });

  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      stored = readStoredTheme();
      if (stored) {
        stored = null;
      } else {
        stored = media.matches ? "light" : "dark";
      }
      writeStoredTheme(stored);
      applyThemeState(stored, Boolean(media.matches), toggleBtn);
    });
  }
}

export function initDialogLightDismissFallback() {
  if ("closedBy" in HTMLDialogElement.prototype) return;

  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    dialog.addEventListener("click", (event) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const insideContent =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!insideContent) {
        dialog.close();
      }
    });
  }
}

export function initPopoverFallback() {
  if ("popover" in HTMLElement.prototype) return;

  const popovers = [...document.querySelectorAll("[popover]")];
  if (popovers.length === 0) return;

  const closeAll = (except = null) => {
    for (const pop of popovers) {
      if (pop !== except) pop.classList.remove("is-popover-open");
    }
  };

  for (const trigger of document.querySelectorAll("[popovertarget]")) {
    trigger.addEventListener("click", (ev) => {
      const targetId = trigger.getAttribute("popovertarget");
      const target = targetId ? document.getElementById(targetId) : null;
      if (!target) return;
      ev.stopPropagation();
      const willOpen = !target.classList.contains("is-popover-open");
      closeAll(target);
      target.classList.toggle("is-popover-open", willOpen);
    });
  }

  document.addEventListener("click", (ev) => {
    const t = ev.target;
    if (t instanceof Element && (t.closest("[popover]") || t.closest("[popovertarget]"))) {
      return;
    }
    closeAll();
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") closeAll();
  });
}

export function initUiEnhancements() {
  if (enhancementsInitialized) return;
  enhancementsInitialized = true;
  initThemeToggle();
  initDialogLightDismissFallback();
  initPopoverFallback();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initUiEnhancements, { once: true });
} else {
  initUiEnhancements();
}
