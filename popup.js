const { $, t, h, icon, tile, ago, toast, showMenu } = UI;

let marks = [];
let settings = SM.cleanSettings(null);
let tabId = null;
let pageKey = null;
let autoEntry = null;
let query = "";
let renamingId = null;
const expanded = new Set();

async function loadMarks() {
  const stored = await browser.storage.local.get({ scrollmarks: [] });
  marks = Array.isArray(stored.scrollmarks) ? stored.scrollmarks : [];
}

async function loadAuto() {
  autoEntry = null;
  if (!pageKey || !settings.autoResume) return;
  const key = "ap:" + pageKey;
  autoEntry = (await browser.storage.local.get(key))[key] || null;
}

const openTab = (hash = "") => browser.tabs.create({ url: browser.runtime.getURL("library.html" + hash) }).then(() => window.close());

// ---- Actions ----

async function open(mark, onThisPage) {
  if (onThisPage && tabId != null) {
    try {
      await browser.tabs.sendMessage(tabId, { type: "RESTORE_POSITION", record: mark });
      return window.close();
    } catch (_) { /* fall through to a normal open */ }
  }
  await browser.runtime.sendMessage({ type: "OPEN_MARK", record: mark, source: "popup", tabId });
  window.close();
}

async function saveHere() {
  if (tabId == null) return toast(t("statusCannotSave"), { error: true });
  const result = await browser.runtime.sendMessage({ type: "SAVE_ACTIVE", tabId });
  if (!result?.ok) return toast(t("statusCannotSave"), { error: true });
  toast(t(result.updated ? "statusUpdated" : "statusSaved"), {
    action: t("btnUndo"),
    onAction: () => browser.runtime.sendMessage({ type: "UNDO_SAVE", id: result.mark.id, previous: result.updated ? result.previous : null })
  });
}

async function commitRename(mark, value) {
  renamingId = null;
  await browser.runtime.sendMessage({ type: "UPDATE_MARK", id: mark.id, patch: { label: value } });
}

async function copyLink(mark) {
  const ok = await UI.copyText(SM.textFragmentUrl(mark));
  toast(t(ok ? "copiedLink" : "copyFailed"), { ms: 2500, error: !ok });
}

const remove = (ids) => UI.deleteWithUndo(ids);

// ---- Rendering ----

function card(mark, onThisPage) {
  const name = SM.displayName(mark);
  const body = h("div", { class: "body" });
  if (renamingId === mark.id) {
    const input = h("input", { class: "field rename", value: SM.displayName(mark), "aria-label": t("btnRename") });
    input.value = mark.label || "";
    input.placeholder = mark.title;
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") commitRename(mark, input.value);
      if (e.key === "Escape") { e.stopPropagation(); renamingId = null; render(); }
    });
    input.addEventListener("blur", () => { if (renamingId === mark.id) commitRename(mark, input.value); });
    body.append(input);
    queueMicrotask(() => { input.focus(); input.select(); });
  } else {
    const openBtn = h("button", {
      class: "open", type: "button", "data-nav": "", title: mark.url,
      "aria-label": t("openAria", [name]), text: name, onclick: () => open(mark, onThisPage),
      onkeydown: (e) => { if (e.key === "Delete") { e.preventDefault(); remove([mark.id]); } }
    });
    body.append(openBtn);
  }
  const snippet = UI.snippetOf(mark);
  if (snippet) body.append(h("p", { class: "snippet", text: snippet }));
  const pct = SM.percent(mark);
  body.append(h("div", { class: "bar" },
    h("div", { class: "progress" }, h("i", { style: { width: pct + "%" } })),
    h("span", { text: pct + "%" })));
  const meta = h("div", { class: "meta" }, h("span", { text: ago(mark.savedAt) }));
  if (mark.mediaTime) meta.append(h("span", { class: "chip", text: "▶ " + SM.formatMedia(mark.mediaTime) }));
  for (const tag of mark.tags || []) meta.append(h("span", { class: "chip", text: tag }));
  body.append(meta);

  const more = h("button", {
    class: "icon-btn more", type: "button", "aria-label": t("moreActions"), "aria-haspopup": "menu", "aria-expanded": "false",
    onclick: (e) => showMenu(e.currentTarget, [
      { label: t("btnRename"), icon: "edit", onSelect: () => { renamingId = mark.id; render(); } },
      { label: t("editInLibrary"), icon: "grid", onSelect: () => openTab("#mark=" + encodeURIComponent(mark.id)) },
      { label: t("copyLinkToText"), icon: "link", onSelect: () => copyLink(mark) },
      { label: t("btnDelete"), icon: "trash", danger: true, onSelect: () => remove([mark.id]) }
    ])
  }, icon("more"));
  return h("div", { class: "card" }, tile(), body, more);
}

function render() {
  const list = $("list");
  const keepScroll = list.scrollTop;
  list.replaceChildren();
  const visible = marks.filter((m) => SM.matches(m, query));
  const here = pageKey ? visible.filter((m) => SM.pageKey(m.url) === pageKey) : [];
  const others = visible.filter((m) => !here.includes(m));

  if (!marks.length) {
    list.append(h("div", { class: "empty", text: t("emptyNone") }));
    return;
  }
  if (!visible.length) {
    list.append(h("div", { class: "empty", text: t("emptyNoMatches") }));
    return;
  }

  if (here.length) {
    list.append(h("div", { class: "group-head" },
      h("span", { class: "eyebrow", text: t("groupThisPage") }),
      h("span", { class: "right" },
        here.length > 1 ? h("button", { class: "remove-all", type: "button", text: t("removeAllHere"), onclick: () => remove(here.map((m) => m.id)) }) : null,
        h("span", { class: "count", text: String(here.length) }))));
    for (const m of here) list.append(card(m, true));
  }

  if (others.length) {
    if (here.length) list.append(h("div", { class: "eyebrow other-title", text: t("groupOther") }));
    const sites = new Map();
    for (const m of others) {
      const host = SM.hostOf(m.url) || m.url;
      if (!sites.has(host)) sites.set(host, []);
      sites.get(host).push(m);
    }
    for (const [host, items] of sites) {
      const open = Boolean(query.trim()) || expanded.has(host);
      const head = h("button", {
        class: "site-head", type: "button", "aria-expanded": String(open), "data-nav": "",
        "aria-label": t("showSite", [host]),
        onclick: () => { expanded.has(host) ? expanded.delete(host) : expanded.add(host); render(); }
      },
        h("span", { class: "letter", text: host.replace(/^www\./, "")[0] || "?" }),
        h("span", { class: "name", text: host }),
        h("span", { class: "n", text: t("nPositions", [String(items.length)]) }),
        icon("chevron"));
      list.append(head);
      if (open) list.append(h("div", { class: "site-cards" }, items.map((m) => card(m, false))));
    }
  }
  list.scrollTop = keepScroll;
}

function renderResume() {
  const show = Boolean(autoEntry) && SM.percent(autoEntry) > 0;
  $("resume").hidden = !show;
  if (show) $("resume-sub").textContent = t("resumeSub", [String(SM.percent(autoEntry)), ago(autoEntry.at || Date.now())]);
}

// ---- Wiring ----

function navigable() {
  return [$("q"), ...document.querySelectorAll("#list [data-nav]")];
}

document.addEventListener("keydown", (e) => {
  const typing = ["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName);
  if (e.key === "/" && !typing) { e.preventDefault(); $("q").focus(); return; }
  if (e.key === "Escape" && document.activeElement === $("q") && $("q").value) { $("q").value = ""; query = ""; render(); return; }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  if (document.activeElement?.closest(".menu")) return;
  const items = navigable();
  const i = items.indexOf(document.activeElement);
  if (i < 0 && !(e.key === "ArrowDown" && document.activeElement === document.body)) return;
  e.preventDefault();
  const next = e.key === "ArrowDown" ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1);
  items[next].focus();
});

async function init() {
  settings = await UI.loadSettings();
  const info = await UI.activeTabInfo();
  tabId = info.tabId;
  pageKey = info.key;
  await Promise.all([loadMarks(), loadAuto()]);

  $("btn-library").append(icon("grid"));
  $("btn-sidebar").append(icon("sidebar"));
  $("btn-settings").append(icon("sliders"));
  $("save").prepend(icon("bookmark"));
  $("local").append(icon("lock"), document.createTextNode(t("footerLocal")));
  $("shortcut").textContent = await UI.shortcutFor("save-position");

  $("btn-library").addEventListener("click", () => openTab());
  $("btn-settings").addEventListener("click", () => openTab("#settings"));
  $("btn-export").addEventListener("click", () => openTab("#export"));
  $("btn-sidebar").addEventListener("click", async () => {
    try { await browser.sidebarAction.toggle(); } catch (_) {}
    window.close();
  });
  $("save").addEventListener("click", saveHere);
  $("resume-go").addEventListener("click", async () => {
    try { await browser.tabs.sendMessage(tabId, { type: "RESTORE_POSITION", record: autoEntry }); } catch (_) {}
    window.close();
  });
  $("q").addEventListener("input", (e) => { query = e.target.value; render(); });

  renderResume();
  render();
}

browser.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local") return;
  if (changes.settings) { settings = SM.cleanSettings(changes.settings.newValue); await loadAuto(); renderResume(); }
  if (changes.scrollmarks) {
    marks = Array.isArray(changes.scrollmarks.newValue) ? changes.scrollmarks.newValue : [];
    if (renamingId == null) render();
  }
});

init();
