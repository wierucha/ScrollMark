// Shared helpers for the background script, the content script and the extension pages.
// Plain script, no browser APIs: everything lives on the SM global.
var SM = globalThis.SM ?? (globalThis.SM = (() => {
  const num = (v, fallback = 0) => (Number.isFinite(v) ? v : fallback);
  const str = (v) => (typeof v === "string" ? v : undefined);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  const FORMAT = "scrollmark-export";
  const SCHEMA = 2;

  const DEFAULT_SETTINGS = {
    highlight: true,
    highlightColor: "#F8D018",
    highlightMs: 2200,
    markers: false,
    autoResume: false,
    autoMode: "prompt",      // "prompt" | "silent"
    autoMinPercent: 10,
    excluded: [],
    retentionDays: 30,
    maxPages: 200,
    openIn: "tab",           // "tab" | "current"
    theme: "system"          // "system" | "light" | "dark"
  };

  function cleanSettings(raw) {
    const s = { ...DEFAULT_SETTINGS };
    if (!raw || typeof raw !== "object") return s;
    if (typeof raw.highlight === "boolean") s.highlight = raw.highlight;
    if (/^#[0-9a-f]{6}$/i.test(raw.highlightColor || "")) s.highlightColor = raw.highlightColor;
    if (Number.isFinite(raw.highlightMs)) s.highlightMs = clamp(Math.round(raw.highlightMs), 500, 10000);
    if (typeof raw.markers === "boolean") s.markers = raw.markers;
    if (typeof raw.autoResume === "boolean") s.autoResume = raw.autoResume;
    if (raw.autoMode === "prompt" || raw.autoMode === "silent") s.autoMode = raw.autoMode;
    if (Number.isFinite(raw.autoMinPercent)) s.autoMinPercent = clamp(Math.round(raw.autoMinPercent), 0, 90);
    if (Array.isArray(raw.excluded)) {
      s.excluded = [...new Set(raw.excluded.map((d) => String(d).trim().toLowerCase()).filter(Boolean))].slice(0, 500);
    }
    if (Number.isFinite(raw.retentionDays)) s.retentionDays = clamp(Math.round(raw.retentionDays), 1, 3650);
    if (Number.isFinite(raw.maxPages)) s.maxPages = clamp(Math.round(raw.maxPages), 10, 5000);
    if (raw.openIn === "tab" || raw.openIn === "current") s.openIn = raw.openIn;
    if (["system", "light", "dark"].includes(raw.theme)) s.theme = raw.theme;
    return s;
  }

  // ---- URLs ----

  const TRACKING = /^(utm_[a-z]+|fbclid|gclid)$/i;

  // The page identity: no tracking parameters, no trailing slash, no #fragment
  // (except hash-routes such as #/page or #!/page, which are different pages).
  function pageKey(url) {
    try {
      const u = new URL(url);
      for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
      if (u.pathname.length > 1 && u.pathname.endsWith("/")) u.pathname = u.pathname.replace(/\/+$/, "") || "/";
      if (!/^#!?\//.test(u.hash)) u.hash = "";
      return u.href;
    } catch (_) {
      return url;
    }
  }

  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ""); } catch (_) { return ""; }
  }

  function isExcluded(url, list) {
    const host = hostOf(url);
    if (!host) return false;
    return (list || []).some((d) => host === d || host.endsWith("." + d));
  }

  // ---- Records ----

  function cleanTags(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const t of raw) {
      const tag = String(t).trim().replace(/^#+/, "").replace(/\s+/g, "-").toLowerCase().slice(0, 40);
      if (tag && !out.includes(tag)) out.push(tag);
    }
    return out.slice(0, 20);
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
    const mark = {
      id: str(raw.id) || crypto.randomUUID(),
      url: url.href,
      title: (str(raw.title) || url.hostname).slice(0, 300),
      label: str(raw.label)?.slice(0, 200),
      note: str(raw.note)?.slice(0, 5000),
      tags: cleanTags(raw.tags),
      savedAt: num(raw.savedAt, Date.now()),
      updatedAt: num(raw.updatedAt, num(raw.savedAt, Date.now())),
      scrollY: Math.max(0, num(raw.scrollY)),
      frac: clamp(num(raw.frac, 0), 0, 1),
      docH: Math.max(0, num(raw.docH)),
      selector: str(raw.selector)?.slice(0, 2000),
      text: str(raw.text)?.slice(0, 300),
      quote: str(raw.quote)?.slice(0, 400),
      before: str(raw.before)?.slice(0, 80),
      offsetInElement: num(raw.offsetInElement),
      viewportY: num(raw.viewportY)
    };
    if (Number.isFinite(raw.mediaTime) && raw.mediaTime > 0) mark.mediaTime = raw.mediaTime;
    return mark;
  }

  // Two saves count as the same spot when they are on the same page and close together.
  function sameSpot(a, b) {
    if (pageKey(a.url) !== pageKey(b.url)) return false;
    if (Math.abs(num(a.scrollY) - num(b.scrollY)) < 80) return true;
    return Boolean(a.selector) && a.selector === b.selector &&
      Math.abs(num(a.offsetInElement) - num(b.offsetInElement)) < 80;
  }

  const displayName = (m) => m.label || m.title || hostOf(m.url) || m.url;
  const percent = (m) => Math.round(clamp(num(m.frac), 0, 1) * 100);

  // ---- Text-fragment links (#:~:text=) ----

  function encodeFragment(s) {
    return encodeURIComponent(s).replace(/-/g, "%2D").replace(/'/g, "%27").replace(/\(/g, "%28").replace(/\)/g, "%29");
  }

  // Link that makes the browser highlight and scroll to the saved text.
  // Returns the plain page URL when the record has no usable text.
  function textFragmentUrl(m) {
    const quote = (m.quote || m.text || "").replace(/\s+/g, " ").trim();
    const base = (() => {
      try {
        const u = new URL(m.url);
        const hash = u.hash.replace(/:~:.*$/, "");
        u.hash = hash === "#" ? "" : hash;
        return u.href;
      } catch (_) {
        return m.url;
      }
    })();
    if (quote.length < 3) return base;
    let target;
    if (quote.length <= 80) {
      target = encodeFragment(quote);
    } else {
      const startWords = quote.slice(0, 40).replace(/\s+\S*$/, "") || quote.slice(0, 40);
      const endWords = quote.slice(-40).replace(/^\S*\s+/, "") || quote.slice(-40);
      target = `${encodeFragment(startWords)},${encodeFragment(endWords)}`;
    }
    const prefix = m.before && m.quote && m.before.trim().length >= 3
      ? encodeFragment(m.before.replace(/\s+/g, " ").trim().split(" ").slice(-3).join(" ")) + "-,"
      : "";
    const directive = `:~:text=${prefix}${target}`;
    const hasHash = /#/.test(base);
    return base + (hasHash ? "" : "#") + directive;
  }

  // ---- Search, sorting, grouping ----

  // "#tag" tokens match tags exactly; other words must all appear somewhere in the record.
  function matches(m, query) {
    const q = (query || "").trim().toLowerCase();
    if (!q) return true;
    const hay = [m.label, m.title, m.url, m.note, m.text, m.quote, (m.tags || []).join(" ")]
      .filter(Boolean).join("\n").toLowerCase();
    for (const token of q.split(/\s+/)) {
      if (token.startsWith("#")) {
        const tag = token.slice(1);
        if (tag && !(m.tags || []).some((t) => t.startsWith(tag))) return false;
      } else if (!hay.includes(token)) {
        return false;
      }
    }
    return true;
  }

  const SORTS = {
    newest: (a, b) => b.savedAt - a.savedAt,
    oldest: (a, b) => a.savedAt - b.savedAt,
    title: (a, b) => displayName(a).localeCompare(displayName(b)),
    site: (a, b) => hostOf(a.url).localeCompare(hostOf(b.url)) || b.savedAt - a.savedAt
  };
  const sortMarks = (list, how) => [...list].sort(SORTS[how] || SORTS.newest);

  function allTags(marks) {
    const counts = new Map();
    for (const m of marks) for (const t of m.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }

  function allSites(marks) {
    const counts = new Map();
    for (const m of marks) {
      const h = hostOf(m.url);
      if (h) counts.set(h, (counts.get(h) || 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }

  // ---- Exports ----

  const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function toJSON(marks, now = new Date()) {
    return JSON.stringify({ format: FORMAT, version: SCHEMA, exportedAt: now.toISOString(), scrollmarks: marks }, null, 2);
  }

  function toMarkdown(marks, now = new Date()) {
    const lines = ["# ScrollMark export", "", `Exported ${now.toISOString().slice(0, 10)} · ${marks.length} positions`, ""];
    const bySite = new Map();
    for (const m of marks) {
      const h = hostOf(m.url) || "other";
      if (!bySite.has(h)) bySite.set(h, []);
      bySite.get(h).push(m);
    }
    for (const [host, list] of bySite) {
      lines.push(`## ${host}`, "");
      for (const m of list) {
        const name = displayName(m).replace(/[\[\]]/g, "");
        lines.push(`- [${name}](${textFragmentUrl(m).replace(/\)/g, "%29")}) — ${percent(m)}%`);
        if (m.tags?.length) lines.push(`  - Tags: ${m.tags.map((t) => "#" + t).join(" ")}`);
        const snippet = (m.quote || m.text || "").replace(/\s+/g, " ").trim();
        if (snippet) lines.push(`  - > ${snippet.slice(0, 200)}`);
        if (m.note) lines.push(`  - Note: ${m.note.replace(/\s+/g, " ").trim()}`);
      }
      lines.push("");
    }
    return lines.join("\n");
  }

  // Netscape bookmarks file: Firefox, Chrome and others can import it.
  function toNetscape(marks) {
    const out = [
      "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
      '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
      "<TITLE>ScrollMark</TITLE>",
      "<H1>ScrollMark</H1>",
      "<DL><p>"
    ];
    for (const m of marks) {
      const tags = (m.tags || []).join(",");
      out.push(`  <DT><A HREF="${escapeHtml(textFragmentUrl(m))}" ADD_DATE="${Math.floor(m.savedAt / 1000)}"${tags ? ` TAGS="${escapeHtml(tags)}"` : ""}>${escapeHtml(displayName(m))}</A>`);
      if (m.note) out.push(`  <DD>${escapeHtml(m.note)}`);
    }
    out.push("</DL><p>");
    return out.join("\n");
  }

  // Accepts a v2 export, a v1 export, or a bare array. Returns the raw list or null.
  function parseImport(text) {
    let data;
    try { data = JSON.parse(text); } catch (_) { return { error: "json" }; }
    const list = Array.isArray(data) ? data : data?.scrollmarks;
    if (!Array.isArray(list)) return { error: "format" };
    return { list };
  }

  // ---- Misc ----

  function timeAgoBucket(ts, now = Date.now()) {
    const days = (now - ts) / 86400000;
    if (days < 7) return "week";
    return "older";
  }

  function formatMedia(sec) {
    const s = Math.floor(num(sec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const pad = (n) => String(n).padStart(2, "0");
    return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
  }

  return {
    FORMAT, SCHEMA, DEFAULT_SETTINGS, cleanSettings,
    pageKey, hostOf, isExcluded,
    cleanTags, sanitize, sameSpot, displayName, percent,
    textFragmentUrl, matches, sortMarks, allTags, allSites,
    toJSON, toMarkdown, toNetscape, parseImport, escapeHtml,
    timeAgoBucket, formatMedia
  };
})());
