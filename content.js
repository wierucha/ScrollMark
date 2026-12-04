(() => {
  if (window.__scrollmarkInstalled) return;
  window.__scrollmarkInstalled = true;

  let lastContextPoint = null;
  document.addEventListener("contextmenu", (event) => {
    lastContextPoint = {
      x: event.clientX,
      y: event.clientY,
      target: event.target
    };
  }, true);

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function cssPath(el) {
    if (!(el instanceof Element)) return null;
    const parts = [];
    let node = el;
    while (node && node.nodeType === Node.ELEMENT_NODE) {
      let part = node.localName;
      if (node.id && document.querySelectorAll("#" + CSS.escape(node.id)).length === 1) {
        parts.unshift(part + "#" + CSS.escape(node.id));
        break;
      }
      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter(x => x.localName === node.localName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(" > ");
  }

  function normalize(el) {
    return (el?.innerText || el?.textContent || "").replace(/\s+/g, " ").trim();
  }

  // Fixed and sticky elements (headers, cookie banners) stay on screen while the page
  // scrolls, so they can't tell us where in the page we are.
  function isPinned(el) {
    for (let node = el; node && node.nodeType === Node.ELEMENT_NODE; node = node.parentElement) {
      const position = getComputedStyle(node).position;
      if (position === "fixed" || position === "sticky") return true;
    }
    return false;
  }

  function pickElement(x, y, preferred) {
    if (preferred instanceof Element && !isPinned(preferred)) return preferred;
    const stack = document.elementsFromPoint(x, y);
    return stack.find((el) => !isPinned(el)) || preferred || stack[0] || null;
  }

  function getAnchor(source) {
    let point;
    let preferred = null;
    if (source === "context" && lastContextPoint) {
      point = lastContextPoint;
      const target = lastContextPoint.target;
      preferred = target instanceof Element ? target : target?.parentElement;
    } else {
      const x = Math.min(Math.max(8, window.innerWidth / 3), window.innerWidth - 8);
      const y = Math.min(100, Math.max(8, window.innerHeight / 3));
      point = { x, y };
    }
    const el = pickElement(point.x, point.y, preferred);
    if (!el) return {};
    const rect = el.getBoundingClientRect();
    return {
      selector: cssPath(el),
      text: normalize(el).slice(0, 240),
      offsetInElement: Math.max(0, point.y - rect.top),
      viewportY: point.y
    };
  }

  function findByText(text) {
    let best = null;
    let bestLength = Infinity;
    const candidates = document.querySelectorAll("p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, td, figcaption, article, section, div, span");
    for (const el of candidates) {
      // Cheap length check first: reading innerText forces layout.
      if (el.textContent.length * 2 < text.length) continue;
      const t = normalize(el);
      // The smallest element containing the text is the original anchor, not a wrapper around it.
      if (t.length < bestLength && t.includes(text)) {
        best = el;
        bestLength = t.length;
      }
    }
    return best;
  }

  // Briefly outline the restored spot so it's obvious where you landed.
  function highlight(el) {
    if (el === document.body || el === document.documentElement) return;
    if (el.getBoundingClientRect().height > window.innerHeight * 0.9) return;
    el.animate([
      { outline: "3px solid rgba(255, 190, 0, .95)", outlineOffset: "3px", backgroundColor: "rgba(255, 210, 0, .28)" },
      { outline: "3px solid rgba(255, 190, 0, 0)", outlineOffset: "3px", backgroundColor: "rgba(255, 210, 0, 0)" }
    ], { duration: 2200, easing: "ease-out" });
  }

  function targetTop(el, record) {
    const rect = el.getBoundingClientRect();
    const offset = Math.min(record.offsetInElement || 0, Math.max(0, rect.height - 1));
    return Math.max(0, rect.top + window.scrollY + offset - (record.viewportY || 100));
  }

  // Images and lazy content can keep shifting the layout after the first scroll, so keep
  // nudging back to the target for a few seconds, unless the user takes over.
  function holdPosition(compute, duration = 3000) {
    const events = ["wheel", "touchstart", "keydown", "mousedown"];
    let active = true;
    const stop = () => {
      active = false;
      for (const name of events) window.removeEventListener(name, stop, true);
    };
    for (const name of events) window.addEventListener(name, stop, { capture: true, passive: true });
    const started = Date.now();
    (function tick() {
      if (!active) return;
      if (Date.now() - started > duration) return stop();
      const target = compute();
      if (Math.abs(window.scrollY - target) > 2) window.scrollTo({ top: target, behavior: "instant" });
      setTimeout(tick, 100);
    })();
  }

  async function restore(record) {
    const started = Date.now();
    const prefix = (record.text || "").slice(0, 80);
    let found = null;
    let weak = null;

    // Allow client-rendered content to appear before locating the anchor.
    for (let i = 0; Date.now() - started < 9000; i++) {
      let el = null;
      try { el = record.selector ? document.querySelector(record.selector) : null; } catch (_) {}
      if (el) {
        // A selector can match a different element after the page changes; check the text.
        if (!prefix || normalize(el).includes(prefix)) { found = el; break; }
        weak = el;
      }
      if (record.text && i % 4 === 0) {
        const byText = findByText(record.text);
        if (byText) { found = byText; break; }
      }
      if (weak && Date.now() - started > 3000) break;
      await sleep(250);
    }
    found = found || weak;

    if (found) {
      const compute = () => (found.isConnected ? targetTop(found, record) : record.scrollY || 0);
      window.scrollTo({ top: compute(), behavior: "instant" });
      highlight(found);
      holdPosition(compute);
    } else {
      const compute = () => record.scrollY || 0;
      window.scrollTo({ top: compute(), behavior: "instant" });
      holdPosition(compute);
    }
  }

  browser.runtime.onMessage.addListener((message) => {
    if (message?.type === "PING") return Promise.resolve({ ok: true });
    if (message?.type === "BUILD_RECORD") {
      return Promise.resolve({
        record: {
          url: location.href,
          title: document.title || location.hostname,
          scrollY: window.scrollY,
          ...getAnchor(message.source)
        }
      });
    }
    // Jump to a saved position on the page that is already open.
    if (message?.type === "RESTORE_POSITION") {
      restore(message.record);
      return Promise.resolve({ ok: true });
    }
  });

  // If this tab was opened from the ScrollMark list, the background script has a position waiting.
  browser.runtime.sendMessage({ type: "GET_PENDING_RESTORE" }).then((record) => {
    if (record) restore(record);
  }).catch(() => {});
})();
