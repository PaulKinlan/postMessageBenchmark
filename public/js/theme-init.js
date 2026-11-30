(function () {
  try {
    var stored = localStorage.getItem("color-scheme");
    if (stored === "light" || stored === "dark") {
      var meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.setAttribute("content", stored);
      document.documentElement.dataset.theme = stored;
    }
  } catch {
    // Ignore storage access errors in restricted frames
  }
})();
