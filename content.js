(() => {
  if (globalThis.__scrollmarkInstalled) return;
  globalThis.__scrollmarkInstalled = true;

  const t = (key, subs) => browser.i18n.getMessage(key, subs);
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const collapse = (s) => String(s || "").replace(/\s+/g, " ");

  // ---- State ----

  let settings = SM.cleanSettings(null);
  let allMarks = [];
  let pageMarks = [];
  let trackedKey = SM.pageKey(location.href);
  let dead = false;
  let lastContextPoint = null;
  let restoreToken = 0;
  let holdActive = false;
  let stopHoldFn = null;
  let scrollDirty = false;
  let autoTimer = null;
  let lastCount = -1;

  const isPrivate = () => {
    try { return Boolean(browser.extension.inIncognitoContext); } catch (_) { return false; }
  };

  async function send(message) {
    if (dead) return null;
    try {
      return await browser.runtime.sendMessage(message);
    } catch (e) {
      // The extension was updated or disabled while this page stayed open.
      if (/context invalidated|Receiving end does not exist/i.test(String(e?.message))) shutdown();
      return null;
    }
  }

  document.addEventListener("contextmenu", (event) => {
    lastContextPoint = { x: event.clientX, y: event.clientY, target: event.composedPath()[0] || event.target };
  }, true);

  // ---- DOM helpers (open shadow roots included) ----

  const SKIP = new Set(["script", "style", "noscript", "template", "textarea", "svg"]);

  function collectTextNodes(root, out = []) {
    for (let c = root.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) {
        out.push(c);
      } else if (c.nodeType === 1 && !SKIP.has(c.localName)) {
        if (c.shadowRoot) collectTextNodes(c.shadowRoot, out);
        else collectTextNodes(c, out);
      }
    }
    return out;
  }

  const normalize = (el) => collapse(el?.innerText || el?.textContent || "").trim();

  function pathInRoot(el) {
    const root = el.getRootNode();
    const parts = [];
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      let part = node.localName;
      if (node.id && root.querySelectorAll("#" + CSS.escape(node.id)).length === 1) {
        parts.unshift(part + "#" + CSS.escape(node.id));
        break;
      }
      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter((x) => x.localName === node.localName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
    }
    return parts.join(" > ");
  }

  // Selector chain through open shadow roots: "host > div >>> p:nth-of-type(2)".
  function cssPath(el) {
    if (!(el instanceof Element)) return null;
    const segments = [];
    for (let node = el; node;) {
      segments.unshift(pathInRoot(node));
      const root = node.getRootNode();
      node = root instanceof ShadowRoot ? root.host : null;
    }
    return segments.join(" >>> ");
  }

  function resolveSelector(selector) {
    if (!selector) return null;
    let scope = document;
    let found = null;
    const parts = selector.split(" >>> ");
    for (let i = 0; i < parts.length; i++) {
      try { found = scope.querySelector(parts[i]); } catch (_) { return null; }
      if (!found) return null;
      if (i < parts.length - 1) {
        scope = found.shadowRoot;
        if (!scope) return null;
      }
    }
    return found;
  }

  // Fixed and sticky elements (headers, cookie banners) stay on screen while the page
  // scrolls, so they can't tell us where in the page we are.
  function isPinned(el) {
    for (let node = el; node && node.nodeType === 1; node = node.parentElement || node.getRootNode()?.host) {
      const position = getComputedStyle(node).position;
      if (position === "fixed" || position === "sticky") return true;
    }
    return false;
  }

  // Elements under a point, deepest first, looking into open shadow roots.
  function deepStack(x, y) {
    const levels = [];
    let root = document;
    for (let depth = 0; depth < 8; depth++) {
      const list = root.elementsFromPoint(x, y);
      levels.push(list);
      const host = list.find((el) => el.shadowRoot);
      if (!host) break;
      root = host.shadowRoot;
    }
    return levels.reverse().flat();
  }

  function pickElement(x, y, preferred) {
    if (preferred instanceof Element && !isPinned(preferred)) return preferred;
    const stack = deepStack(x, y).filter((el) => el.id !== "scrollmark-ui");
    return stack.find((el) => !isPinned(el)) || preferred || stack[0] || null;
  }

  const docHeight = () => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
  const fractionAt = (scrollY) => clamp(scrollY / Math.max(1, docHeight() - window.innerHeight), 0, 1);

  // ---- Text quotes ----

  function blockOf(node) {
    let el = node.parentElement;
    while (el && el !== document.body && getComputedStyle(el).display.startsWith("inline")) el = el.parentElement;
    return el || document.body;
  }

  function rangeRawText(range) {
    const root = range.commonAncestorContainer;
    const nodes = root.nodeType === 3 ? [root] : collectTextNodes(root);
    let out = "";
    for (const n of nodes) {
      if (!range.intersectsNode(n)) continue;
      let s = 0;
      let e = n.data.length;
      if (n === range.startContainer) s = range.startOffset;
      if (n === range.endContainer) e = range.endOffset;
      out += n.data.slice(s, e);
    }
    return out;
  }

  // Text of the same block before the point, for telling repeated sentences apart.
  function beforeInBlock(node, offset) {
    const nodes = collectTextNodes(blockOf(node));
    let raw = "";
    for (const n of nodes) {
      if (n === node) { raw += n.data.slice(0, offset); break; }
      raw += n.data;
    }
    return collapse(raw).slice(-80);
  }

  function afterInBlock(node, offset, length) {
    const nodes = collectTextNodes(blockOf(node));
    let raw = "";
    let started = false;
    for (const n of nodes) {
      if (n === node) { raw += n.data.slice(offset); started = true; } else if (started) raw += n.data;
      if (raw.length >= length * 2) break;
    }
    return collapse(raw).replace(/^ /, "").slice(0, length);
  }

  function caretAt(x, y) {
    try {
      if (document.caretPositionFromPoint) {
        const pos = document.caretPositionFromPoint(x, y);
        if (pos?.offsetNode) return { node: pos.offsetNode, offset: pos.offset };
      }
      if (document.caretRangeFromPoint) {
        const r = document.caretRangeFromPoint(x, y);
        if (r) return { node: r.startContainer, offset: r.startOffset };
      }
    } catch (_) {}
    return null;
  }

  function charRect(node, offset) {
    const r = document.createRange();
    r.setStart(node, offset);
    r.setEnd(node, Math.min(node.data.length, offset + 1));
    let rect = r.getBoundingClientRect();
    if (!rect.width && !rect.height) rect = r.getClientRects()[0] || rect;
    return rect;
  }

  // A readable quote starting at the text under (x, y); null if there is no real text there.
  function quoteAtPoint(x, y) {
    const c = caretAt(x, y);
    if (!c || c.node.nodeType !== 3 || !c.node.parentElement) return null;
    if (isPinned(c.node.parentElement)) return null;
    // Start at the beginning of the word, not in the middle of it.
    let offset = c.offset;
    const data = c.node.data;
    while (offset > 0 && c.offset - offset < 24 && !/\s/.test(data[offset - 1])) offset--;
    const rect = charRect(c.node, Math.min(offset, Math.max(0, data.length - 1)));
    if (!rect.height) return null;
    if (Math.abs((rect.top + rect.bottom) / 2 - y) > Math.max(40, rect.height)) return null;
    const quote = afterInBlock(c.node, offset, 160);
    if (quote.length < 12) return null;
    return { quote, before: beforeInBlock(c.node, offset), lineTop: rect.top, element: c.node.parentElement };
  }

  function selectionInfo() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const text = collapse(rangeRawText(range)).trim();
    if (text.length < 3) return null;
    let rect = range.getClientRects()[0] || range.getBoundingClientRect();
    return { range, text, rect };
  }

  // ---- Page text index, for finding quotes after the page changed ----

  function buildIndex() {
    const nodes = collectTextNodes(document.body || document.documentElement);
    const segs = [];
    const parts = [];
    let length = 0;
    let lastSpace = true;
    for (const node of nodes) {
      let out = node.data.replace(/\s+/g, " ");
      let lead = false;
      if (out.startsWith(" ") && lastSpace) { out = out.slice(1); lead = true; }
      if (!out) continue;
      segs.push({ node, start: length, end: length + out.length, lead });
      parts.push(out);
      length += out.length;
      lastSpace = out.endsWith(" ");
    }
    return { text: parts.join(""), segs };
  }

  // Index of the raw character that produced collapsed character k of this segment.
  function rawIndexOf(seg, k) {
    const raw = seg.node.data;
    const target = seg.lead ? k + 1 : k;
    let ci = 0;
    let prevWs = false;
    for (let i = 0; i < raw.length; i++) {
      const ws = /\s/.test(raw[i]);
      if (ws) {
        if (!prevWs) { if (ci === target) return i; ci++; prevWs = true; }
      } else {
        if (ci === target) return i;
        ci++;
        prevWs = false;
      }
    }
    return raw.length;
  }

  function segAt(index, pos) {
    const segs = index.segs;
    let lo = 0;
    let hi = segs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (pos < segs[mid].start) hi = mid - 1;
      else if (pos >= segs[mid].end) lo = mid + 1;
      else return segs[mid];
    }
    return null;
  }

  function rangeFromIndex(index, from, to) {
    const a = segAt(index, from);
    const b = segAt(index, Math.max(from, to - 1));
    if (!a || !b) return null;
    const range = document.createRange();
    try {
      range.setStart(a.node, rawIndexOf(a, from - a.start));
      range.setEnd(b.node, rawIndexOf(b, to - 1 - b.start) + 1);
    } catch (_) {
      return null;
    }
    return range;
  }

  const rangeVisible = (range) => {
    const r = range.getClientRects()[0];
    return Boolean(r && r.width > 0 && r.height > 0);
  };

  // Finds the saved quote. When it appears more than once, the text before it, then the saved
  // element, then the saved position decide which copy is meant.
  function findQuoteRange(index, quote, before, hint) {
    const q = collapse(quote).trim();
    if (q.length < 12) return null;
    const prior = collapse(before).trimEnd().slice(-20);
    const span = Math.min(q.length, 200);
    for (const key of [q.slice(0, 60), q.slice(0, 30)]) {
      let hits = [];
      for (let from = 0, n = 0; n < 3000; n++) {
        const i = index.text.indexOf(key, from);
        if (i < 0) break;
        hits.push(i);
        from = i + 1;
      }
      if (!hits.length) continue;
      const withBefore = prior ? hits.filter((i) => index.text.slice(Math.max(0, i - prior.length - 2), i).trimEnd().endsWith(prior)) : hits;
      if (withBefore.length) hits = withBefore;
      if (hint?.el && hits.length > 1) {
        let lo = Infinity;
        let hi = -1;
        for (const seg of index.segs) {
          if (!hint.el.contains(seg.node)) continue;
          lo = Math.min(lo, seg.start);
          hi = Math.max(hi, seg.end);
        }
        const inside = hits.filter((i) => i >= lo && i < hi);
        if (inside.length) hits = inside;
      }
      const ranked = [];
      for (const i of hits.slice(0, 400)) {
        const range = rangeFromIndex(index, i, i + span);
        if (!range || !rangeVisible(range)) continue;
        const score = hint ? Math.abs(range.getClientRects()[0].top + window.scrollY - hint.docY) : 0;
        ranked.push({ range, score });
        if (!hint) break;
      }
      if (ranked.length) return ranked.reduce((best, r) => (r.score < best.score ? r : best)).range;
    }
    return null;
  }

  // ---- Building a record ----

  function nearestHeading(el) {
    const headings = [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")];
    for (let i = headings.length - 1; i >= 0; i--) {
      const h = headings[i];
      if (h === el || h.contains(el) || h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) {
        const text = normalize(h);
        if (text) return text;
      }
    }
    return "";
  }

  function mediaTime() {
    const list = [...document.querySelectorAll("video, audio")].filter((m) => m.currentTime > 1 && m.duration > 20);
    if (!list.length) return undefined;
    const pick = list.find((m) => !m.paused) || list[0];
    return Math.floor(pick.currentTime);
  }

  function anchorAtPoint(point, preferred) {
    const hit = quoteAtPoint(point.x, point.y);
    if (hit) return { point, hit, element: hit.element };
    return { point, element: pickElement(point.x, point.y, preferred) };
  }

  function buildRecord(source) {
    const scrollY = window.scrollY;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const record = {
      url: location.href,
      title: document.title || location.hostname,
      scrollY,
      frac: fractionAt(scrollY),
      docH: docHeight()
    };

    let anchor = null;
    let labelText = "";

    const sel = selectionInfo();
    if (sel && sel.rect.top >= 0 && sel.rect.top < vh) {
      const range = sel.range;
      const start = range.startContainer;
      anchor = {
        point: { x: sel.rect.left, y: sel.rect.top },
        element: start.nodeType === 3 ? start.parentElement : start,
        hit: {
          quote: sel.text.slice(0, 400),
          before: start.nodeType === 3 ? beforeInBlock(start, range.startOffset) : "",
          lineTop: sel.rect.top
        }
      };
    }
    if (sel) labelText = sel.text;

    if (!anchor && source === "context" && lastContextPoint) {
      const target = lastContextPoint.target;
      const preferred = target instanceof Element ? target : target?.parentElement;
      anchor = anchorAtPoint({ x: lastContextPoint.x, y: lastContextPoint.y }, preferred);
    }

    if (!anchor) {
      // Look for real text near the top of the view; the first line is often a pinned header.
      const xs = [vw / 3, vw / 2];
      for (let y = Math.min(100, Math.max(8, vh / 3)); y < vh * 0.65 && !anchor; y += 36) {
        for (const x of xs) {
          const hit = quoteAtPoint(clamp(x, 8, vw - 8), y);
          if (hit) { anchor = { point: { x: clamp(x, 8, vw - 8), y }, element: hit.element, hit }; break; }
        }
      }
      if (!anchor) {
        const point = { x: clamp(vw / 3, 8, vw - 8), y: Math.min(100, Math.max(8, vh / 3)) };
        anchor = anchorAtPoint(point, null);
      }
    }

    const el = anchor.element || pickElement(anchor.point.x, anchor.point.y, null);
    if (el) {
      const rect = el.getBoundingClientRect();
      const lineTop = anchor.hit ? anchor.hit.lineTop : anchor.point.y;
      record.selector = cssPath(el);
      record.text = normalize(el).slice(0, 240);
      record.offsetInElement = Math.max(0, lineTop - rect.top);
      record.viewportY = lineTop;
    } else {
      record.viewportY = anchor.point.y;
    }
    if (anchor.hit) {
      record.quote = anchor.hit.quote;
      record.before = anchor.hit.before;
    }

    if (labelText) {
      record.label = labelText.slice(0, 80);
    } else if (source !== "auto" && el) {
      const heading = nearestHeading(el);
      if (heading && heading !== record.title) record.label = heading.slice(0, 80);
    }
    const media = mediaTime();
    if (media) record.mediaTime = media;
    return record;
  }

  // ---- Finding a saved position on the page ----

  const hex = (h, a) => {
    const n = parseInt(h.slice(1), 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  };

  function topFromRange(range, record) {
    const r = range.getClientRects()[0];
    return Math.max(0, r.top + window.scrollY - (record.viewportY ?? 100));
  }

  function topFromElement(el, record) {
    const rect = el.getBoundingClientRect();
    const offset = Math.min(record.offsetInElement || 0, Math.max(0, rect.height - 1));
    return Math.max(0, rect.top + window.scrollY + offset - (record.viewportY ?? 100));
  }

  // Layout changed a lot: the relative position is a better guess than the pixel position.
  function fallbackTop(record) {
    const now = docHeight();
    if (record.docH > 0 && Math.abs(now - record.docH) / record.docH > 0.05 && record.frac != null) {
      return Math.round(record.frac * Math.max(0, now - window.innerHeight));
    }
    return record.scrollY || 0;
  }

  function locate(record, index, allowText) {
    if (record.quote) {
      const hint = {
        docY: ((record.scrollY || 0) + (record.viewportY || 0)) * (record.docH > 0 ? docHeight() / record.docH : 1),
        el: resolveSelector(record.selector)
      };
      const range = findQuoteRange(index || buildIndex(), record.quote, record.before, hint);
      if (range) return { kind: "range", range, top: topFromRange(range, record), docY: range.getClientRects()[0].top + window.scrollY };
    }
    const prefix = (record.text || "").slice(0, 80);
    const el = resolveSelector(record.selector);
    if (el && (!prefix || normalize(el).includes(prefix))) {
      return { kind: "element", el, top: topFromElement(el, record), docY: el.getBoundingClientRect().top + window.scrollY + (record.offsetInElement || 0) };
    }
    if (allowText && record.text) {
      const byText = findByText(record.text);
      if (byText) return { kind: "element", el: byText, top: topFromElement(byText, record), docY: byText.getBoundingClientRect().top + window.scrollY };
    }
    if (el) return { kind: "weak", el, top: topFromElement(el, record), docY: el.getBoundingClientRect().top + window.scrollY };
    return null;
  }

  function findByText(text) {
    let best = null;
    let bestLength = Infinity;
    const candidates = document.querySelectorAll("p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, td, figcaption, article, section, div, span");
    for (const el of candidates) {
      // Cheap length check first: reading innerText forces layout.
      if (el.textContent.length * 2 < text.length) continue;
      const n = normalize(el);
      // The smallest element containing the text is the original anchor, not a wrapper around it.
      if (n.length < bestLength && n.includes(text)) {
        best = el;
        bestLength = n.length;
      }
    }
    return best;
  }

  // ---- In-page UI: a shadow-DOM host, styled only through CSSOM so page CSP can't block it ----

  let host = null;
  let layers = null;
  const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const isDark = () => settings.theme === "dark" || (settings.theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
  const palette = () => (isDark()
    ? { bg: "#172134", text: "#EAF0FA", muted: "#A9B7CE", accent: "#7DB2F5", border: "rgba(234,240,250,.16)", chip: "#1F3253" }
    : { bg: "#FFFFFF", text: "#14233A", muted: "#4F5F76", accent: "#2563C9", border: "rgba(20,35,58,.14)", chip: "#E8EFFB" });

  function mk(tag, style, text) {
    const node = document.createElement(tag);
    if (style) for (const [k, v] of Object.entries(style)) {
      if (k.startsWith("-") || k.startsWith("--")) node.style.setProperty(k, v);
      else node.style[k] = v;
    }
    if (text != null) node.textContent = text;
    return node;
  }

  function ensureUI() {
    if (host && host.isConnected) return layers;
    host = document.createElement("div");
    host.id = "scrollmark-ui";
    host.style.all = "initial";
    Object.assign(host.style, { position: "fixed", inset: "0", zIndex: "2147483647", pointerEvents: "none" });
    const root = host.attachShadow({ mode: "closed" });
    const layer = () => {
      const l = mk("div", { position: "absolute", inset: "0", pointerEvents: "none", fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif" });
      root.append(l);
      return l;
    };
    layers = { hl: layer(), rail: layer(), top: layer(), bottom: layer() };
    document.documentElement.append(host);
    return layers;
  }

  function button(label, style, onClick) {
    const b = mk("button", {
      font: "600 13px system-ui, sans-serif", cursor: "pointer", border: "0", borderRadius: "8px",
      padding: "6px 12px", background: "transparent", pointerEvents: "auto", ...style
    }, label);
    b.type = "button";
    b.addEventListener("click", (e) => { e.stopPropagation(); onClick(); });
    return b;
  }

  let toastNode = null;
  let toastTimer = null;

  function hideToast() {
    clearTimeout(toastTimer);
    if (toastNode) { toastNode.remove(); toastNode = null; }
  }

  function showToast(message, { action, onAction, ms = 5000 } = {}) {
    const ui = ensureUI();
    hideToast();
    const node = mk("div", {
      position: "absolute", right: "28px", bottom: "24px", maxWidth: "min(420px, calc(100vw - 56px))",
      display: "flex", alignItems: "center", gap: "10px", padding: "10px 12px 10px 14px",
      background: "#14233A", color: "#EAF0FA", borderRadius: "12px", boxShadow: "0 8px 28px rgba(0,0,0,.35)",
      font: "500 13px/1.35 system-ui, sans-serif", pointerEvents: "auto"
    });
    const dot = mk("span", {
      flex: "none", width: "18px", height: "18px", borderRadius: "50%", background: "#F8D018", color: "#14233A",
      display: "flex", alignItems: "center", justifyContent: "center", font: "700 12px system-ui, sans-serif"
    }, "✓");
    const text = mk("span", { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: "0" }, message);
    node.append(dot, text);
    if (action) node.append(button(action, { color: "#F8D018", padding: "4px 8px" }, () => { hideToast(); onAction?.(); }));
    ui.bottom.append(node);
    toastNode = node;
    if (!reducedMotion()) {
      node.animate([{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "translateY(0)" }], { duration: 160, easing: "ease-out" });
    }
    const arm = () => { clearTimeout(toastTimer); toastTimer = setTimeout(hideToast, ms); };
    node.addEventListener("mouseenter", () => clearTimeout(toastTimer));
    node.addEventListener("mouseleave", arm);
    arm();
  }

  let bannerNode = null;

  function hideBanner() {
    if (bannerNode) { bannerNode.remove(); bannerNode = null; }
  }

  function showResumeBanner(entry) {
    const ui = ensureUI();
    hideBanner();
    const p = palette();
    const pct = SM.percent(entry);
    const card = mk("div", {
      position: "absolute", top: "16px", left: "50%", transform: "translateX(-50%)", width: "min(460px, calc(100vw - 32px))",
      background: p.bg, color: p.text, border: `1px solid ${p.border}`, borderRadius: "14px", padding: "12px 14px",
      boxShadow: "0 10px 32px rgba(0,0,0,.28)", font: "400 13px/1.4 system-ui, sans-serif", pointerEvents: "auto"
    });
    const title = mk("div", { font: "700 14px system-ui, sans-serif", marginBottom: "2px" }, t("bannerTitle"));
    const sub = mk("div", { color: p.muted, marginBottom: "10px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
      t("bannerSub", [String(pct)]) + (entry.quote ? " · " + entry.quote.slice(0, 70) : ""));
    const bar = mk("div", { height: "4px", borderRadius: "2px", background: p.chip, marginBottom: "10px", overflow: "hidden" });
    bar.append(mk("div", { height: "100%", width: pct + "%", background: p.accent }));
    const row = mk("div", { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" });
    const resume = button(t("bannerResume"), { background: p.accent, color: isDark() ? "#0E1522" : "#FFFFFF" }, () => { hideBanner(); restore(entry, { auto: true }); });
    const dismiss = button(t("bannerDismiss"), { color: p.text }, hideBanner);
    const never = button(t("bannerNever"), { color: p.muted, marginLeft: "auto", fontWeight: "500", fontSize: "12px" }, () => {
      hideBanner();
      send({ type: "EXCLUDE_SITE" });
    });
    row.append(resume, dismiss, never);
    card.append(title, sub, bar, row);
    ui.top.append(card);
    bannerNode = card;
    if (!reducedMotion()) card.animate([{ opacity: 0, transform: "translate(-50%, -10px)" }, { opacity: 1, transform: "translate(-50%, 0)" }], { duration: 180, easing: "ease-out" });
    setTimeout(() => { if (bannerNode === card) hideBanner(); }, 20000);
  }

  // Highlight for a text range: boxes follow the text for a moment, then fade out.
  function flashRange(range) {
    if (!settings.highlight) return;
    const ui = ensureUI();
    const boxes = [];
    const started = performance.now();
    const total = settings.highlightMs;
    const color = settings.highlightColor;
    const frame = (now) => {
      const elapsed = now - started;
      if (elapsed > total || dead) { for (const b of boxes) b.remove(); return; }
      const rects = [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1);
      while (boxes.length < rects.length) {
        const b = mk("div", { position: "absolute", borderRadius: "3px" });
        ui.hl.append(b);
        boxes.push(b);
      }
      boxes.forEach((b, i) => {
        const r = rects[i];
        b.style.display = r ? "block" : "none";
        if (!r) return;
        b.style.left = r.left - 2 + "px";
        b.style.top = r.top - 1 + "px";
        b.style.width = r.width + 4 + "px";
        b.style.height = r.height + 2 + "px";
        b.style.background = hex(color, 0.4);
        b.style.boxShadow = `0 0 0 2px ${hex(color, 0.9)}`;
        const fade = elapsed < total * 0.55 ? 1 : 1 - (elapsed - total * 0.55) / (total * 0.45);
        b.style.opacity = String(clamp(fade, 0, 1));
      });
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  // Briefly outline an element that is the anchor.
  function flashElement(el) {
    if (!settings.highlight || el === document.body || el === document.documentElement) return;
    if (el.getBoundingClientRect().height > window.innerHeight * 0.9) return;
    const c = settings.highlightColor;
    el.animate([
      { outline: `3px solid ${hex(c, 0.95)}`, outlineOffset: "3px", backgroundColor: hex(c, 0.28) },
      { outline: `3px solid ${hex(c, 0)}`, outlineOffset: "3px", backgroundColor: hex(c, 0) }
    ], { duration: settings.highlightMs, easing: "ease-out" });
  }

  function flashLocation(loc) {
    if (!loc) return;
    if (loc.kind === "range") flashRange(loc.range);
    else if (loc.el) flashElement(loc.el);
  }

  // ---- Restoring ----

  function stopHold() {
    if (stopHoldFn) stopHoldFn();
  }

  // Images and lazy content can keep shifting the layout after the first scroll, so keep
  // nudging back to the target for a few seconds, unless the user takes over.
  function holdPosition(compute, duration = 3000) {
    stopHold();
    const events = ["wheel", "touchstart", "keydown", "mousedown"];
    holdActive = true;
    const stop = () => {
      holdActive = false;
      stopHoldFn = null;
      for (const name of events) window.removeEventListener(name, stop, true);
    };
    stopHoldFn = stop;
    for (const name of events) window.addEventListener(name, stop, { capture: true, passive: true });
    const started = Date.now();
    (function tick() {
      if (!holdActive || stopHoldFn !== stop) return;
      if (Date.now() - started > duration) return stop();
      const target = compute();
      if (Math.abs(window.scrollY - target) > 2) window.scrollTo({ top: target, behavior: "instant" });
      setTimeout(tick, 100);
    })();
  }

  function seekMedia(time) {
    if (!(time > 0)) return;
    const el = [...document.querySelectorAll("video, audio")].find((m) => !(m.duration < time));
    if (!el) return;
    const seek = () => { try { el.currentTime = time; } catch (_) {} };
    if (el.readyState >= 1) seek();
    else el.addEventListener("loadedmetadata", seek, { once: true });
  }

  async function restore(record, { auto = false } = {}) {
    const token = ++restoreToken;
    const started = Date.now();
    let loc = null;
    let weak = null;
    let index = null;

    // Allow client-rendered content to appear before locating the anchor.
    for (let i = 0; Date.now() - started < 9000; i++) {
      if (token !== restoreToken || dead) return;
      if (record.quote && (i < 3 || i % 4 === 0)) index = buildIndex();
      const found = locate(record, index, i % 4 === 0);
      if (found && found.kind !== "weak") { loc = found; break; }
      if (found) weak = found;
      if (weak && Date.now() - started > 3000) break;
      await sleep(250);
    }
    loc = loc || weak;
    if (token !== restoreToken) return;

    let compute;
    if (loc && loc.kind === "range") {
      let last = loc.top;
      compute = () => {
        const r = loc.range.startContainer.isConnected ? loc.range.getClientRects()[0] : null;
        if (r) last = Math.max(0, r.top + window.scrollY - (record.viewportY ?? 100));
        return last;
      };
    } else if (loc) {
      compute = () => (loc.el.isConnected ? topFromElement(loc.el, record) : fallbackTop(record));
    } else {
      compute = () => fallbackTop(record);
    }
    window.scrollTo({ top: compute(), behavior: "instant" });
    if (loc && loc.kind !== "weak") flashLocation(loc);
    holdPosition(compute);
    seekMedia(record.mediaTime);
    if (auto) scrollDirty = false;
  }

  function goToMark(mark, smooth) {
    const loc = locate(mark, null, true);
    const top = loc ? loc.top : fallbackTop(mark);
    window.scrollTo({ top, behavior: smooth && !reducedMotion() ? "smooth" : "instant" });
    flashLocation(loc);
    seekMedia(mark.mediaTime);
  }

  // ---- Markers on this page ----

  let railTimer = null;
  let observer = null;

  function renderRail() {
    if (dead) return;
    const ui = settings.markers && pageMarks.length ? ensureUI() : layers;
    if (!ui) return;
    ui.rail.replaceChildren();
    if (!settings.markers || !pageMarks.length) return;
    const p = palette();
    const index = pageMarks.some((m) => m.quote) ? buildIndex() : null;
    const total = Math.max(1, docHeight());
    const vh = window.innerHeight;
    const items = pageMarks.map((m) => {
      const loc = locate(m, index, false);
      const y = loc ? loc.docY : (m.scrollY + (m.viewportY || 0)) * (m.docH ? total / m.docH : 1);
      return { m, y };
    }).sort((a, b) => a.y - b.y);
    let lastTop = -100;
    items.forEach(({ m, y }, i) => {
      let top = clamp((y / total) * vh, 8, vh - 28);
      if (top - lastTop < 22) top = lastTop + 22;
      lastTop = top;
      const pill = mk("div", {
        position: "absolute", right: "3px", top: top + "px", width: "20px", height: "20px", borderRadius: "10px",
        background: "#F8D018", color: "#14233A", font: "700 11px/20px system-ui, sans-serif", textAlign: "center",
        boxShadow: "0 1px 4px rgba(0,0,0,.35)", cursor: "pointer", pointerEvents: "auto"
      }, String(i + 1));
      let tip = null;
      pill.addEventListener("mouseenter", () => {
        tip = mk("div", {
          position: "absolute", right: "30px", top: Math.max(8, top - 6) + "px", width: "200px", padding: "8px 10px",
          background: p.bg, color: p.text, border: `1px solid ${p.border}`, borderRadius: "10px",
          boxShadow: "0 8px 24px rgba(0,0,0,.28)", font: "400 12px/1.35 system-ui, sans-serif", pointerEvents: "none"
        });
        tip.append(
          mk("div", { fontWeight: "700", marginBottom: "2px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, SM.displayName(m)),
          mk("div", { color: p.muted }, (m.quote || m.text || "").slice(0, 90) + (SM.percent(m) ? ` · ${SM.percent(m)}%` : ""))
        );
        ui.rail.append(tip);
      });
      pill.addEventListener("mouseleave", () => { tip?.remove(); tip = null; });
      pill.addEventListener("click", () => goToMark(m, true));
      ui.rail.append(pill);
    });
  }

  function scheduleRail(delay = 250) {
    clearTimeout(railTimer);
    railTimer = setTimeout(renderRail, delay);
  }

  function syncObserver() {
    const wanted = settings.markers && pageMarks.length > 0;
    if (wanted && !observer && typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => scheduleRail(500));
      observer.observe(document.documentElement);
    } else if (!wanted && observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function jumpMarker(dir) {
    if (!pageMarks.length) {
      showToast(t("toastNoMarkers"), { ms: 2500 });
      return;
    }
    const index = pageMarks.some((m) => m.quote) ? buildIndex() : null;
    const list = pageMarks.map((m) => {
      const loc = locate(m, index, false);
      return { m, top: loc ? loc.top : fallbackTop(m) };
    }).sort((a, b) => a.top - b.top);
    const y = window.scrollY;
    let target = dir > 0 ? list.find((x) => x.top > y + 8) : [...list].reverse().find((x) => x.top < y - 8);
    if (!target) target = dir > 0 ? list[0] : list[list.length - 1];
    goToMark(target.m, true);
    showToast(t("toastMarker", [String(list.indexOf(target) + 1), String(list.length), SM.displayName(target.m)]), { ms: 2500 });
  }

  // ---- Page state: marks on this page, the toolbar badge ----

  // The count is re-sent whenever the saved positions change, because the background
  // script may have been unloaded in between and forgotten it.
  function refreshPage(force = false) {
    trackedKey = SM.pageKey(location.href);
    pageMarks = allMarks.filter((m) => SM.pageKey(m.url) === trackedKey);
    if (force || pageMarks.length !== lastCount) {
      lastCount = pageMarks.length;
      send({ type: "PAGE_COUNT", count: lastCount });
    }
    syncObserver();
    scheduleRail();
  }

  // ---- Reading memory ----

  const autoAllowed = () =>
    settings.autoResume && !isPrivate() && !/^file:/.test(location.protocol) && !SM.isExcluded(location.href, settings.excluded);

  const navType = () => performance.getEntriesByType?.("navigation")?.[0]?.type;

  async function maybeAutoResume() {
    if (!autoAllowed() || navType() !== "navigate" || location.hash || window.scrollY > 50) return;
    const key = "ap:" + SM.pageKey(location.href);
    let entry;
    try { entry = (await browser.storage.local.get(key))[key]; } catch (_) { return; }
    if (!entry || SM.percent(entry) < settings.autoMinPercent) return;
    if (settings.autoMode === "silent") {
      restore(entry, { auto: true });
      showToast(t("toastResumed", [String(SM.percent(entry))]), { action: t("toastStartOver"), onAction: () => { stopHold(); window.scrollTo({ top: 0, behavior: "instant" }); }, ms: 6000 });
    } else {
      showResumeBanner(entry);
    }
  }

  function flushAuto() {
    clearTimeout(autoTimer);
    autoTimer = null;
    if (!scrollDirty || dead || holdActive || !autoAllowed()) return;
    if (SM.pageKey(location.href) !== trackedKey) return;
    scrollDirty = false;
    const tall = docHeight() > window.innerHeight * 2;
    if (window.scrollY < 100 || !tall) send({ type: "AUTO_CLEAR", url: location.href });
    else send({ type: "AUTO_SAVE", record: buildRecord("auto") });
  }

  function onScroll() {
    if (!autoAllowed()) return;
    if (bannerNode && window.scrollY > 50 && !holdActive) hideBanner();
    if (holdActive) return;
    scrollDirty = true;
    clearTimeout(autoTimer);
    autoTimer = setTimeout(flushAuto, 1200);
  }

  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("pagehide", flushAuto);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushAuto(); });
  window.addEventListener("resize", () => scheduleRail(300));

  // ---- Single-page apps: the address changes without a page load ----

  function onNavigate() {
    const key = SM.pageKey(location.href);
    if (key === trackedKey) return;
    clearTimeout(autoTimer);
    autoTimer = null;
    scrollDirty = false;
    restoreToken++;
    stopHold();
    hideBanner();
    refreshPage();
  }

  window.addEventListener("popstate", onNavigate);
  window.addEventListener("hashchange", onNavigate);
  const navPoll = setInterval(onNavigate, 500);

  // ---- Messages and storage ----

  const onMessage = (message) => {
    switch (message?.type) {
      case "PING":
        return Promise.resolve({ ok: true });
      case "GET_PAGE_KEY":
        return Promise.resolve({ key: SM.pageKey(location.href) });
      case "BUILD_RECORD":
        return Promise.resolve({ record: buildRecord(message.source) });
      case "RESTORE_POSITION":
        restore(message.record);
        return Promise.resolve({ ok: true });
      case "JUMP_MARKER":
        jumpMarker(message.dir > 0 ? 1 : -1);
        return Promise.resolve({ ok: true });
      case "SHOW_SAVED": {
        const { mark, previous, updated } = message;
        if (!mark) return Promise.resolve({ ok: false });
        showToast(t(updated ? "toastUpdated" : "toastSaved", [String(SM.percent(mark))]), {
          action: t("btnUndo"),
          onAction: () => send({ type: "UNDO_SAVE", id: mark.id, previous: updated ? previous : null }),
          ms: 5000
        });
        return Promise.resolve({ ok: true });
      }
      default:
        return undefined;
    }
  };
  browser.runtime.onMessage.addListener(onMessage);

  const onStorage = (changes, area) => {
    if (area !== "local" || dead) return;
    if (changes.settings) {
      settings = SM.cleanSettings(changes.settings.newValue);
      if (!settings.markers && layers) layers.rail.replaceChildren();
    }
    if (changes.scrollmarks) allMarks = Array.isArray(changes.scrollmarks.newValue) ? changes.scrollmarks.newValue : [];
    if (changes.settings || changes.scrollmarks) refreshPage(Boolean(changes.scrollmarks));
  };
  browser.storage.onChanged.addListener(onStorage);

  function shutdown() {
    if (dead) return;
    dead = true;
    clearInterval(navPoll);
    clearTimeout(autoTimer);
    clearTimeout(railTimer);
    observer?.disconnect();
    host?.remove();
    try {
      browser.runtime.onMessage.removeListener(onMessage);
      browser.storage.onChanged.removeListener(onStorage);
    } catch (_) {}
  }

  async function init() {
    try {
      const stored = await browser.storage.local.get({ settings: null, scrollmarks: [] });
      settings = SM.cleanSettings(stored.settings);
      allMarks = Array.isArray(stored.scrollmarks) ? stored.scrollmarks : [];
    } catch (_) {
      return;
    }
    refreshPage();
    setTimeout(() => scheduleRail(0), 1500);
    setTimeout(() => scheduleRail(0), 5000);
    // If this tab was opened from the ScrollMark list, the background script has a position waiting.
    const pending = await send({ type: "GET_PENDING_RESTORE" });
    if (pending) restore(pending);
    else await maybeAutoResume();
  }

  if (globalThis.__SCROLLMARK_TEST__) {
    globalThis.__scrollmarkApi = {
      buildRecord, restore, locate, buildIndex, findQuoteRange, cssPath, resolveSelector,
      jumpMarker, goToMark, renderRail, refreshPage, onNavigate, flushAuto, showResumeBanner,
      get layers() { return layers; },
      get state() { return { settings, pageMarks, trackedKey, allMarks }; },
      set state(v) { if (v.settings) settings = SM.cleanSettings(v.settings); if (v.allMarks) allMarks = v.allMarks; }
    };
  }

  init();
})();
