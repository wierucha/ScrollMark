// Shared helpers for the background script and the extension pages (popup, options).
// Loaded as a plain script, so everything lives on the SM global.
const SM = (() => {
  const num = (v, fallback = 0) => (Number.isFinite(v) ? v : fallback);
  const str = (v) => (typeof v === "string" ? v : undefined);

  // The page without its #fragment, so positions on the same page compare equal.
  function pageKey(url) {
    try {
      const u = new URL(url);
      u.hash = "";
      return u.href;
    } catch (_) {
      return url;
    }
  }

  // Keep only known fields with the right types; reject anything that isn't a web page.
  function sanitize(raw) {
    if (!raw || typeof raw !== "object") return null;
    let url;
    try {
      url = new URL(raw.url);
    } catch (_) {
      return null;
    }
    if (!["http:", "https:", "file:"].includes(url.protocol)) return null;
    return {
      id: str(raw.id) || crypto.randomUUID(),
      url: url.href,
      title: str(raw.title) || url.hostname,
      label: str(raw.label),
      savedAt: num(raw.savedAt, Date.now()),
      scrollY: num(raw.scrollY),
      selector: str(raw.selector),
      text: str(raw.text),
      offsetInElement: num(raw.offsetInElement),
      viewportY: num(raw.viewportY)
    };
  }

  // Two saves count as the same spot when they are on the same page and close together.
  function sameSpot(a, b) {
    if (pageKey(a.url) !== pageKey(b.url)) return false;
    if (Math.abs(num(a.scrollY) - num(b.scrollY)) < 80) return true;
    return Boolean(a.selector) && a.selector === b.selector &&
      Math.abs(num(a.offsetInElement) - num(b.offsetInElement)) < 80;
  }

  return { pageKey, sanitize, sameSpot };
})();
