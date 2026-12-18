// Helpers shared by the popup, the library and the sidebar.
var UI = globalThis.UI ?? (globalThis.UI = (() => {
  const $ = (id) => document.getElementById(id);
  const t = (key, subs) => browser.i18n.getMessage(key, subs);
  const lang = browser.i18n.getUILanguage();

  // Small element builder. Text always goes in as text, never as HTML.
  function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k === "style") Object.assign(node.style, v);
      else if (k === "dataset") Object.assign(node.dataset, v);
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else if (v === true) node.setAttribute(k, "");
      else node.setAttribute(k, v);
    }
    for (const child of children.flat()) if (child != null && child !== false) node.append(child);
    return node;
  }

  const ICONS = {
    bookmark: '<path d="M6 3h12a1 1 0 011 1v17l-7-4-7 4V4a1 1 0 011-1z"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    sidebar: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
    sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
    more: '<circle cx="5" cy="12" r="1.7" fill="currentColor"/><circle cx="12" cy="12" r="1.7" fill="currentColor"/><circle cx="19" cy="12" r="1.7" fill="currentColor"/>',
    chevron: '<path d="M6 9l6 6 6-6"/>',
    lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 018 0v4"/>',
    link: '<path d="M10 13a5 5 0 007.07 0l3-3a5 5 0 00-7.07-7.07l-1.5 1.5M14 11a5 5 0 00-7.07 0l-3 3a5 5 0 007.07 7.07l1.5-1.5"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    edit: '<path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    back: '<path d="M15 6l-6 6 6 6"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>'
  };

  // Icons are tiny static shapes; they are built element by element, never from HTML.
  const SVG_NS = "http://www.w3.org/2000/svg";
  function icon(name, extra = "") {
    const svg = document.createElementNS(SVG_NS, "svg");
    for (const [k, v] of Object.entries({
      viewBox: "0 0 24 24", class: "icon " + extra, fill: "none", stroke: "currentColor", "stroke-width": "2",
      "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true"
    })) svg.setAttribute(k, v);
    for (const shape of (ICONS[name] || "").matchAll(/<(\w+)\s([^>]*?)\/>/g)) {
      const node = document.createElementNS(SVG_NS, shape[1]);
      for (const attr of shape[2].matchAll(/([\w-]+)="([^"]*)"/g)) node.setAttribute(attr[1], attr[2]);
      svg.append(node);
    }
    return svg;
  }

  function tile() {
    const box = h("div", { class: "tile" });
    const svg = icon("bookmark");
    svg.removeAttribute("stroke");
    box.append(svg);
    return box;
  }

  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: "auto" });
  function ago(ts, now = Date.now()) {
    const s = Math.max(0, (now - ts) / 1000);
    if (s < 3600) return rtf.format(-Math.max(1, Math.floor(s / 60)), "minute");
    if (s < 86400) return rtf.format(-Math.floor(s / 3600), "hour");
    const d = Math.floor(s / 86400);
    if (d < 7) return rtf.format(-d, "day");
    if (d < 30) return rtf.format(-Math.floor(d / 7), "week");
    if (d < 365) return rtf.format(-Math.floor(d / 30), "month");
    return rtf.format(-Math.floor(d / 365), "year");
  }

  function applyTheme(settings) {
    document.documentElement.dataset.theme = settings?.theme || "system";
  }

  async function loadSettings() {
    const { settings } = await browser.storage.local.get({ settings: null });
    return SM.cleanSettings(settings);
  }

  // Active tab of this window and the page key of what it shows (asked from the page itself).
  async function activeTabInfo() {
    try {
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!tab) return { tabId: null, key: null };
      let key = null;
      try {
        key = (await browser.tabs.sendMessage(tab.id, { type: "GET_PAGE_KEY" }))?.key || null;
      } catch (_) {}
      return { tabId: tab.id, key };
    } catch (_) {
      return { tabId: null, key: null };
    }
  }

  // One toast at a time, optionally with an action such as Undo.
  let toastNode = null;
  let toastTimer = null;
  function toast(message, { action, onAction, ms = 6000, error = false } = {}) {
    clearTimeout(toastTimer);
    toastNode?.remove();
    const node = h("div", { class: "toast" + (error ? " error" : ""), role: "status" }, h("span", { text: message }));
    if (action) node.append(h("button", { type: "button", text: action, onclick: () => { clear(); onAction?.(); } }));
    document.body.append(node);
    toastNode = node;
    const clear = () => { clearTimeout(toastTimer); node.remove(); if (toastNode === node) toastNode = null; };
    toastTimer = setTimeout(clear, ms);
    return clear;
  }

  // A small pop-up menu under a button. Items: [{ label, icon?, danger?, onSelect }].
  let openMenu = null;
  function closeMenu() {
    if (!openMenu) return;
    openMenu.node.remove();
    openMenu.anchor.setAttribute("aria-expanded", "false");
    openMenu.anchor.focus();
    openMenu = null;
  }
  function showMenu(anchor, items) {
    if (openMenu && openMenu.anchor === anchor) return closeMenu();
    closeMenu();
    const node = h("div", { class: "menu", role: "menu" }, items.map((item) =>
      h("button", {
        type: "button", role: "menuitem", class: item.danger ? "danger" : "",
        onclick: () => { closeMenu(); item.onSelect(); }
      }, item.icon ? icon(item.icon) : null, item.label)));
    document.body.append(node);
    const a = anchor.getBoundingClientRect();
    const width = node.offsetWidth;
    node.style.top = Math.min(a.bottom + 4 + window.scrollY, window.scrollY + window.innerHeight - node.offsetHeight - 8) + "px";
    node.style.left = Math.max(8, Math.min(a.right - width, window.innerWidth - width - 8)) + "px";
    anchor.setAttribute("aria-expanded", "true");
    openMenu = { node, anchor };
    node.querySelector("button")?.focus();
    node.addEventListener("keydown", (e) => {
      const buttons = [...node.querySelectorAll("button")];
      const i = buttons.indexOf(document.activeElement);
      if (e.key === "ArrowDown") { buttons[(i + 1) % buttons.length].focus(); e.preventDefault(); }
      else if (e.key === "ArrowUp") { buttons[(i - 1 + buttons.length) % buttons.length].focus(); e.preventDefault(); }
    });
  }
  document.addEventListener("pointerdown", (e) => {
    if (openMenu && !openMenu.node.contains(e.target) && !openMenu.anchor.contains(e.target)) {
      openMenu.node.remove();
      openMenu.anchor.setAttribute("aria-expanded", "false");
      openMenu = null;
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && openMenu) { e.stopPropagation(); closeMenu(); }
  }, true);

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      const area = h("textarea", { style: { position: "fixed", opacity: "0" } });
      area.value = text;
      document.body.append(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    }
  }

  function download(filename, text, type) {
    const link = h("a", { href: URL.createObjectURL(new Blob([text], { type })), download: filename });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }

  const snippetOf = (m) => (m.quote || m.text || "").trim();

  // Marks for the shared "delete with undo" flow.
  async function deleteWithUndo(ids, afterChange) {
    const removed = await browser.runtime.sendMessage({ type: "DELETE_MARKS", ids });
    if (!removed?.length) return;
    afterChange?.();
    toast(t("deletedNotice", [String(removed.length)]), {
      action: t("btnUndo"),
      onAction: async () => {
        await browser.runtime.sendMessage({ type: "INSERT_MARKS", marks: removed });
        afterChange?.();
      }
    });
  }

  async function shortcutFor(name) {
    try {
      const all = await browser.commands.getAll();
      return all.find((c) => c.name === name)?.shortcut || "";
    } catch (_) {
      return "";
    }
  }

  return { $, t, h, icon, tile, ago, applyTheme, loadSettings, activeTabInfo, toast, showMenu, closeMenu, copyText, download, snippetOf, deleteWithUndo, shortcutFor, lang };
})());

// Theme follows the saved setting and updates live.
UI.loadSettings().then(UI.applyTheme);
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.settings) UI.applyTheme(SM.cleanSettings(changes.settings.newValue));
});
