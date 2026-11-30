// Defense-in-depth HTML/SVG insertion using native Sanitizer API when supported,
// falling back gracefully where Element.prototype.setHTML is unavailable.

let cachedSanitizer = null;

const ALLOWED_SAFE_ATTRS = [
  "id",
  "class",
  "tabindex",
  "scope",
  "role",
  "aria-label",
  "aria-hidden",
  "data-metric-index",
  "data-run-id",
  "href",
  "viewBox",
  "preserveAspectRatio",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "d",
  "rx",
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-dasharray",
  "text-anchor",
  "font-size",
];

function getSanitizer() {
  if (cachedSanitizer) return cachedSanitizer;
  if (typeof globalThis.Sanitizer !== "function") return null;

  try {
    const s = new globalThis.Sanitizer();
    if (typeof s.allowAttribute === "function") {
      for (const attr of ALLOWED_SAFE_ATTRS) {
        s.allowAttribute(attr);
      }
      if (typeof s.setDataAttributes === "function") {
        s.setDataAttributes(true);
      }
      cachedSanitizer = s;
      return cachedSanitizer;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Safely insert already-escaped HTML/SVG markup into an Element.
 */
export function safeSetHTML(el, html) {
  if (!el) return;
  if (Object.hasOwn(Element.prototype, "setHTML")) {
    const sanitizer = getSanitizer();
    if (sanitizer) {
      try {
        el.setHTML(html, { sanitizer });
        return;
      } catch {
        // Fall through if engine sanitizer rejects SVG/table fragment options
      }
    }
  }
  el.innerHTML = html;
}
