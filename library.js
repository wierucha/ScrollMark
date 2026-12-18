const { $, t, h, icon, ago, toast } = UI;

const params = new URLSearchParams(location.search);
const isSidebar = (() => {
  if (params.get("mode") === "sidebar") return true;
  try { return browser.extension.getViews({ type: "sidebar" }).includes(window); } catch (_) { return false; }
})();

let marks = [];
let autos = new Map();       // page key -> reading-memory entry
let settings = SM.cleanSettings(null);
let view = { type: "all" };
let query = "";
let sort = "newest";
let checked = new Set();
let activeId = null;
let tabId = null;
let pageKey = null;
let renderQueued = false;

document.body.classList.toggle("compact", isSidebar);
const narrowQuery = matchMedia("(max-width: 900px)");
const applyNarrow = () => document.body.classList.toggle("narrow", narrowQuery.matches && !isSidebar);
narrowQuery.addEventListener("change", applyNarrow);
applyNarrow();
const isCompactLayout = () => isSidebar || narrowQuery.matches;

// ---- Data ----

async function loadAll() {
  const all = await browser.storage.local.get(null);
  marks = Array.isArray(all.scrollmarks) ? all.scrollmarks : [];
  settings = SM.cleanSettings(all.settings);
  autos = new Map(Object.entries(all).filter(([k, v]) => k.startsWith("ap:") && v && typeof v === "object").map(([k, v]) => [k.slice(3), v]));
}

const send = (message) => browser.runtime.sendMessage(message);
const byId = (id) => marks.find((m) => m.id === id);

function inView(m) {
  switch (view.type) {
    case "week": return SM.timeAgoBucket(m.savedAt) === "week";
    case "untagged": return !(m.tags || []).length;
    case "tag": return (m.tags || []).includes(view.value);
    case "site": return SM.hostOf(m.url) === view.value;
    case "page": return pageKey != null && SM.pageKey(m.url) === pageKey;
    default: return true;
  }
}

const visibleMarks = () => SM.sortMarks(marks.filter((m) => inView(m) && SM.matches(m, query)), sort);

// ---- Views ----

const isMarkView = () => !["reading", "settings"].includes(view.type);

function viewTitle() {
  switch (view.type) {
    case "week": return t("viewWeek");
    case "untagged": return t("viewUntagged");
    case "tag": return "#" + view.value;
    case "site": return view.value;
    case "page": return t("viewPage");
    case "reading": return t("viewReading");
    case "settings": return t("viewSettings");
    default: return t("viewAll");
  }
}

function setView(next) {
  view = next;
  checked.clear();
  if (activeId && !visibleMarks().some((m) => m.id === activeId)) activeId = null;
  document.body.classList.remove("detail-open");
  renderAll();
}

function navItem(label, count, target, current) {
  return h("button", {
    class: "nav-item", type: "button", "aria-current": String(current),
    onclick: () => setView(target)
  }, h("span", { class: "name", text: label }), count == null ? null : h("span", { class: "n", text: String(count) }));
}

const sameView = (a, b) => a.type === b.type && a.value === b.value;

function renderNav() {
  const nav = $("nav");
  nav.replaceChildren();
  nav.append(h("div", { class: "brand" }, h("img", { src: "icons/icon-48.png", alt: "", width: 32, height: 32 }), "ScrollMark"));
  const items = [];
  if (isSidebar) items.push(["viewPage", marks.filter((m) => pageKey && SM.pageKey(m.url) === pageKey).length, { type: "page" }]);
  items.push(
    ["viewAll", marks.length, { type: "all" }],
    ["viewWeek", marks.filter((m) => SM.timeAgoBucket(m.savedAt) === "week").length, { type: "week" }],
    ["viewUntagged", marks.filter((m) => !(m.tags || []).length).length, { type: "untagged" }],
    ["viewReading", autos.size, { type: "reading" }]
  );
  for (const [key, count, target] of items) nav.append(navItem(t(key), count, target, sameView(view, target)));

  const tags = SM.allTags(marks);
  if (tags.length) {
    nav.append(h("div", { class: "eyebrow nav-head", text: t("navTags") }));
    for (const [name, count] of tags) nav.append(navItem("# " + name, count, { type: "tag", value: name }, sameView(view, { type: "tag", value: name })));
  }
  const sites = SM.allSites(marks);
  if (sites.length) {
    nav.append(h("div", { class: "eyebrow nav-head", text: t("navSites") }));
    for (const [name, count] of sites) nav.append(navItem(name, count, { type: "site", value: name }, sameView(view, { type: "site", value: name })));
  }
  nav.append(h("div", { class: "nav-spacer" }));
  nav.append(navItem(t("viewSettings"), null, { type: "settings" }, view.type === "settings"));
  nav.append(h("div", { class: "nav-foot" },
    h("button", { class: "btn", type: "button", text: t("btnExport"), onclick: () => openExport() }),
    h("button", { class: "btn", type: "button", text: t("btnImport"), onclick: () => $("file").click() })));
}

function renderViewSelect() {
  const select = $("view-select");
  select.replaceChildren();
  const add = (label, target) => {
    const o = h("option", { value: JSON.stringify(target), text: label });
    if (sameView(view, target)) o.selected = true;
    select.append(o);
  };
  if (isSidebar) add(t("viewPage"), { type: "page" });
  add(t("viewAll"), { type: "all" });
  add(t("viewWeek"), { type: "week" });
  add(t("viewUntagged"), { type: "untagged" });
  add(t("viewReading"), { type: "reading" });
  for (const [name] of SM.allTags(marks)) add("# " + name, { type: "tag", value: name });
  for (const [name] of SM.allSites(marks)) add(name, { type: "site", value: name });
  add(t("viewSettings"), { type: "settings" });
}

// ---- Rows ----

function rowFor(m) {
  const name = SM.displayName(m);
  const pct = SM.percent(m);
  const meta = h("div", { class: "meta" }, h("span", { text: `${SM.hostOf(m.url)} · ${ago(m.savedAt)}` }));
  if (m.mediaTime) meta.append(h("span", { class: "chip", text: "▶ " + SM.formatMedia(m.mediaTime) }));
  for (const tag of m.tags || []) meta.append(h("span", { class: "chip", text: tag }));
  const check = h("input", {
    type: "checkbox", "aria-label": t("selectAria", [name]),
    onclick: (e) => e.stopPropagation(),
    onchange: (e) => { e.target.checked ? checked.add(m.id) : checked.delete(m.id); renderBulk(); }
  });
  check.checked = checked.has(m.id);
  const li = h("li", {
    class: "row" + (m.id === activeId ? " active" : ""), tabindex: "0", "data-id": m.id,
    onclick: () => (isSidebar ? openMark(m) : select(m.id)),
    ondblclick: () => openMark(m),
    onkeydown: (e) => {
      if (e.target !== li) return;
      if (e.key === "Enter") { e.preventDefault(); openMark(m); }
      else if (e.key === " ") { e.preventDefault(); check.checked = !check.checked; check.dispatchEvent(new Event("change")); }
      else if (e.key === "Delete") { e.preventDefault(); deleteSelection(m.id); }
    }
  },
    check,
    h("div", { class: "body" },
      h("div", { class: "name", text: name }),
      UI.snippetOf(m) ? h("div", { class: "snippet", text: UI.snippetOf(m) }) : null,
      meta),
    h("div", { class: "pct" }, h("b", { text: pct + "%" }), h("div", { class: "progress" }, h("i", { style: { width: pct + "%" } }))),
    h("div", { class: "row-actions" },
      h("button", {
        class: "icon-btn", type: "button", "aria-label": t("editInLibrary"),
        onclick: (e) => { e.stopPropagation(); select(m.id); }
      }, icon("edit"))));
  return li;
}

function renderList() {
  const list = visibleMarks();
  const rows = $("rows");
  const keepScroll = rows.scrollTop;
  rows.replaceChildren(...list.map(rowFor));
  rows.scrollTop = keepScroll;
  const empty = $("empty");
  empty.hidden = list.length > 0;
  empty.textContent = marks.length ? t("emptyNoMatches") : t("emptyNone");
  const total = list.length;
  $("subtitle").textContent = t(query ? "subtitleMatches" : "subtitleSaved", [String(total)]);
  renderBulk();
}

function renderBulk() {
  const bar = $("bulk");
  bar.hidden = checked.size === 0;
  if (!checked.size) return;
  bar.replaceChildren(
    h("span", { class: "count", text: t("nSelected", [String(checked.size)]) }),
    h("button", { type: "button", text: t("btnAddTag"), onclick: () => bulkTag() }),
    h("button", { type: "button", text: t("btnExport"), onclick: () => openExport("selected") }),
    h("button", { type: "button", class: "danger", text: t("btnDelete"), onclick: () => deleteSelection() }),
    h("button", { type: "button", "aria-label": t("clearSelection"), onclick: () => { checked.clear(); renderList(); } }, icon("close")));
}

// ---- Detail panel ----

function select(id) {
  activeId = id;
  document.body.classList.toggle("detail-open", isCompactLayout());
  for (const li of $("rows").children) li.classList.toggle("active", li.dataset.id === id);
  renderDetail();
}

let detailShown = { id: null, updatedAt: null };

function renderDetail() {
  const box = $("detail");
  box.replaceChildren();
  const m = activeId ? byId(activeId) : null;
  detailShown = { id: m?.id ?? null, updatedAt: m?.updatedAt ?? null };
  if (!m) {
    box.append(h("div", { class: "empty", text: t("detailEmpty") }));
    return;
  }
  const save = (patch) => send({ type: "UPDATE_MARK", id: m.id, patch });
  const currentTags = () => byId(m.id)?.tags || [];

  const name = h("input", { id: "d-name", class: "field", style: { fontWeight: "600" }, placeholder: m.title });
  name.value = m.label || "";
  name.addEventListener("change", () => save({ label: name.value }));
  name.addEventListener("keydown", (e) => { if (e.key === "Enter") name.blur(); });

  const note = h("textarea", { id: "d-note", class: "field", rows: "3", placeholder: t("notePlaceholder") });
  note.value = m.note || "";
  note.addEventListener("change", () => save({ note: note.value }));

  const tagBox = h("div", { class: "tags" });
  for (const tag of m.tags || []) {
    tagBox.append(h("span", { class: "chip" }, tag,
      h("button", { type: "button", "aria-label": t("removeTag", [tag]), text: "×", onclick: () => save({ tags: currentTags().filter((x) => x !== tag) }) })));
  }
  tagBox.append(h("button", {
    class: "add", type: "button", text: t("addTagPlus"),
    onclick: async () => {
      const value = await askText(t("btnAddTag"), t("btnAddTag"));
      if (value) await save({ tags: [...currentTags(), value] });
    }
  }));

  const quote = UI.snippetOf(m);
  box.append(...[
    h("div", { class: "pair", style: { alignItems: "center" } },
      h("button", { class: "icon-btn detail-back", type: "button", "aria-label": t("btnBack"), onclick: () => document.body.classList.remove("detail-open") }, icon("back")),
      h("div", { class: "eyebrow", text: t("selectedPosition") })),
    h("div", {},
      h("label", { class: "label", for: "d-name", text: t("fieldName") }), name,
      h("div", { class: "muted small", style: { fontSize: "12px", marginTop: "6px" }, text: `${SM.hostOf(m.url)} · ${SM.percent(m)}% · ${t("savedAgo", [ago(m.savedAt)])}` })),
    quote ? h("div", {}, h("div", { class: "label", text: t("anchoredText") }), h("div", { class: "quote", text: "“" + quote + "”" })) : null,
    m.mediaTime ? h("div", { class: "muted", style: { fontSize: "13px" }, text: t("mediaAt", [SM.formatMedia(m.mediaTime)]) }) : null,
    h("div", {}, h("label", { class: "label", for: "d-note", text: t("fieldNote") }), note),
    h("div", {}, h("div", { class: "label", text: t("fieldTags") }), tagBox),
    h("div", { class: "spacer" }),
    h("button", { class: "btn primary big", type: "button", text: t("openAtPosition"), onclick: () => openMark(m) }),
    h("div", { class: "pair" },
      h("button", { class: "btn", type: "button", onclick: () => copyLink(m) }, icon("link"), t("copyLinkToText")),
      h("button", { class: "btn danger", type: "button", text: t("btnDelete"), onclick: () => deleteSelection(m.id) }))
  ].filter(Boolean));
}

// ---- Actions ----

async function openMark(m) {
  const source = isSidebar ? "sidebar" : "library";
  if (isSidebar && tabId != null && pageKey && SM.pageKey(m.url) === pageKey) {
    try {
      await browser.tabs.sendMessage(tabId, { type: "RESTORE_POSITION", record: m });
      return;
    } catch (_) {}
  }
  await send({ type: "OPEN_MARK", record: m, source, tabId });
}

async function copyLink(m) {
  const ok = await UI.copyText(SM.textFragmentUrl(m));
  toast(t(ok ? "copiedLink" : "copyFailed"), { ms: 2500, error: !ok });
}

function deleteSelection(fallbackId) {
  const ids = checked.size ? [...checked] : [fallbackId || activeId].filter(Boolean);
  if (!ids.length) return;
  checked.clear();
  if (ids.includes(activeId)) activeId = null;
  document.body.classList.remove("detail-open");
  UI.deleteWithUndo(ids);
}

async function bulkTag() {
  const value = await askText(t("btnAddTag"), t("btnAddTag"));
  if (!value) return;
  const n = await send({ type: "TAG_MANY", ids: [...checked], add: [value] });
  toast(t("taggedN", [String(n)]), { ms: 2500 });
}

// ---- Dialogs ----

function askText(title, okLabel) {
  return new Promise((resolve) => {
    const dialog = $("prompt-dialog");
    $("prompt-title").textContent = title;
    $("prompt-ok").textContent = okLabel;
    $("prompt-input").value = "";
    $("tag-list").replaceChildren(...SM.allTags(marks).map(([name]) => h("option", { value: name })));
    const done = () => {
      dialog.removeEventListener("close", done);
      resolve(dialog.returnValue === "ok" ? SM.cleanTags([$("prompt-input").value])[0] || null : null);
    };
    dialog.returnValue = "";
    dialog.addEventListener("close", done);
    dialog.showModal();
    $("prompt-input").focus();
  });
}
$("prompt-cancel").addEventListener("click", () => $("prompt-dialog").close("cancel"));

function confirmAction(title, text, okLabel) {
  return new Promise((resolve) => {
    const dialog = $("confirm-dialog");
    $("confirm-title").textContent = title;
    $("confirm-text").textContent = text;
    $("confirm-ok").textContent = okLabel;
    const done = () => { dialog.removeEventListener("close", done); resolve(dialog.returnValue === "ok"); };
    dialog.returnValue = "";
    dialog.addEventListener("close", done);
    dialog.showModal();
  });
}
$("confirm-cancel").addEventListener("click", () => $("confirm-dialog").close("cancel"));

const FORMATS = [
  { id: "json", label: "exportJson", hint: "exportJsonHint", ext: "json", type: "application/json" },
  { id: "md", label: "exportMarkdown", hint: "exportMarkdownHint", ext: "md", type: "text/markdown" },
  { id: "html", label: "exportHtml", hint: "exportHtmlHint", ext: "html", type: "text/html" }
];

function openExport(preferScope) {
  const formats = $("export-formats");
  formats.replaceChildren(...FORMATS.map((f, i) => {
    const input = h("input", { type: "radio", name: "format", value: f.id });
    if (i === 0) input.checked = true;
    return h("label", {}, input, h("span", {}, t(f.label), h("small", { text: t(f.hint) })));
  }));
  const scope = $("export-scope");
  scope.replaceChildren(h("option", { value: "all", text: t("scopeAll", [String(marks.length)]) }));
  const current = isMarkView() ? visibleMarks() : [];
  if (current.length && current.length !== marks.length) scope.append(h("option", { value: "view", text: t("scopeView", [String(current.length)]) }));
  if (checked.size) scope.append(h("option", { value: "selected", text: t("scopeSelected", [String(checked.size)]) }));
  if (preferScope && [...scope.options].some((o) => o.value === preferScope)) scope.value = preferScope;
  $("export-dialog").showModal();
}

$("export-cancel").addEventListener("click", () => $("export-dialog").close("cancel"));
$("export-dialog").addEventListener("close", () => {
  if ($("export-dialog").returnValue !== "ok") return;
  const format = FORMATS.find((f) => f.id === document.querySelector('input[name="format"]:checked')?.value) || FORMATS[0];
  const scope = $("export-scope").value;
  const list = scope === "selected" ? marks.filter((m) => checked.has(m.id)) : scope === "view" ? visibleMarks() : marks;
  const text = format.id === "json" ? SM.toJSON(list) : format.id === "md" ? SM.toMarkdown(list) : SM.toNetscape(list);
  UI.download(`scrollmark-${new Date().toISOString().slice(0, 10)}.${format.ext}`, text, format.type + ";charset=utf-8");
  toast(t("exportedStatus", [String(list.length)]), { ms: 3000 });
});

$("file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const parsed = SM.parseImport(await file.text());
  if (parsed.error) return toast(t(parsed.error === "json" ? "importBadJson" : "importBadFormat"), { error: true });
  const { added, skipped } = await send({ type: "INSERT_MARKS", marks: parsed.list });
  toast(t("importedStatus", [String(added), String(skipped)]), { error: added === 0 && skipped > 0 });
});

// ---- Reading memory view ----

function renderReading() {
  const box = $("reading-view");
  box.replaceChildren();
  const entries = [...autos].map(([key, e]) => ({ key, ...e }))
    .filter((e) => SM.matches({ ...e, tags: [] }, query))
    .sort((a, b) => (b.at || 0) - (a.at || 0));
  if (!settings.autoResume) {
    box.append(h("div", { class: "note-box" },
      t("readingOff"), " ",
      h("a", { href: "#settings", style: { color: "inherit", fontWeight: "700" }, text: t("openSettings") })));
  }
  box.append(h("div", { class: "pair", style: { marginBottom: "12px", alignItems: "center" } },
    h("p", { class: "muted", style: { margin: 0, flex: 1 }, text: t("readingHelp") }),
    autos.size ? h("button", {
      class: "btn danger", type: "button", style: { flex: "none" }, text: t("readingClearAll"),
      onclick: async () => {
        if (await confirmAction(t("readingClearAll"), t("readingClearConfirm", [String(autos.size)]), t("btnDelete"))) {
          await send({ type: "AUTO_CLEAR_ALL" });
        }
      }
    }) : null));
  if (!entries.length) box.append(h("p", { class: "empty", text: t("readingEmpty") }));
  for (const e of entries) {
    const name = e.title || SM.hostOf(e.url);
    box.append(h("div", { class: "reading-row" },
      h("div", { class: "body" },
        h("div", { class: "name", text: name }),
        h("div", { class: "muted", style: { fontSize: "12.5px" }, text: `${SM.hostOf(e.url)} · ${SM.percent(e)}% · ${ago(e.at || Date.now())}` }),
        h("div", { class: "progress", style: { marginTop: "8px", maxWidth: "260px" } }, h("i", { style: { width: SM.percent(e) + "%" } }))),
      h("div", { class: "actions" },
        h("button", { class: "btn primary", type: "button", text: t("btnOpen"), onclick: () => send({ type: "OPEN_MARK", record: e, source: isSidebar ? "sidebar" : "library", tabId }) }),
        h("button", { class: "btn", type: "button", text: t("readingSave"), onclick: async () => { await send({ type: "AUTO_PROMOTE", key: e.key }); toast(t("readingSaved"), { ms: 2500 }); } }),
        h("button", { class: "btn danger", type: "button", text: t("readingRemove"), onclick: () => send({ type: "AUTO_DELETE", key: e.key }) }))));
  }
}

// ---- Settings view ----

let savedTimer = null;
function flashSaved() {
  if (view.type !== "settings") return;
  $("subtitle").textContent = "✓ " + t("settingSaved");
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { if (view.type === "settings") $("subtitle").textContent = ""; }, 1600);
}
async function setSetting(patch) {
  settings = await send({ type: "SETTINGS_SET", patch });
  flashSaved();
}

function toggle(id, label, help, key) {
  const input = h("input", { type: "checkbox", id, onchange: (e) => setSetting({ [key]: e.target.checked }) });
  input.checked = Boolean(settings[key]);
  return h("div", { class: "setting" }, h("label", { class: "text", for: id }, h("b", { text: label }), help ? h("span", { text: help }) : null), input);
}

function numberField(id, label, help, key, min, max) {
  const input = h("input", { type: "number", id, class: "field", min: String(min), max: String(max), onchange: (e) => setSetting({ [key]: Number(e.target.value) }) });
  input.value = settings[key];
  return h("div", { class: "setting" }, h("label", { class: "text", for: id }, h("b", { text: label }), help ? h("span", { text: help }) : null), input);
}

function selectField(id, label, help, key, options) {
  const input = h("select", { id, class: "field", onchange: (e) => setSetting({ [key]: e.target.value }) },
    options.map(([value, text]) => h("option", { value, text })));
  input.value = settings[key];
  return h("div", { class: "setting" }, h("label", { class: "text", for: id }, h("b", { text: label }), help ? h("span", { text: help }) : null), input);
}

async function renderSettings() {
  const box = $("settings-view");
  box.replaceChildren();
  const color = h("input", { type: "color", id: "s-color", onchange: (e) => setSetting({ highlightColor: e.target.value }) });
  color.value = settings.highlightColor;
  const seconds = h("input", {
    type: "number", id: "s-ms", class: "field", min: "0.5", max: "10", step: "0.5",
    onchange: (e) => setSetting({ highlightMs: Math.round(Number(e.target.value) * 1000) })
  });
  seconds.value = settings.highlightMs / 1000;
  const sites = h("textarea", { id: "s-sites", class: "field sites", spellcheck: "false", "aria-label": t("setExcluded"), placeholder: "example.com" });
  sites.value = settings.excluded.join("\n");
  sites.addEventListener("change", () => setSetting({ excluded: sites.value.split(/[\s,]+/).map((s) => s.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "")).filter(Boolean) }));

  const commands = await (browser.commands?.getAll?.() ?? Promise.resolve([]));
  const names = { "save-position": "cmdSave", "marker-next": "cmdNext", "marker-prev": "cmdPrev", _execute_sidebar_action: "cmdSidebar" };
  const kbd = h("div", { class: "kbd-list" });
  for (const c of commands) if (names[c.name]) kbd.append(h("span", { text: t(names[c.name]) }), h("kbd", { text: c.shortcut || t("shortcutNone") }));

  box.append(
    h("div", { class: "section" }, h("h2", { text: t("setHighlight") }),
      toggle("s-hl", t("setHighlightOn"), t("setHighlightHelp"), "highlight"),
      h("div", { class: "setting" }, h("label", { class: "text", for: "s-color" }, h("b", { text: t("setHighlightColor" ) })), color),
      h("div", { class: "setting" }, h("label", { class: "text", for: "s-ms" }, h("b", { text: t("setHighlightSeconds") })), seconds)),
    h("div", { class: "section" }, h("h2", { text: t("setMarkers") }),
      toggle("s-markers", t("setMarkersOn"), t("setMarkersHelp"), "markers")),
    h("div", { class: "section" }, h("h2", { text: t("viewReading") }),
      toggle("s-auto", t("setAutoOn"), t("setAutoHelp"), "autoResume"),
      selectField("s-mode", t("setAutoMode"), null, "autoMode", [["prompt", t("modePrompt")], ["silent", t("modeSilent")]]),
      numberField("s-min", t("setAutoMin"), t("setAutoMinHelp"), "autoMinPercent", 0, 90),
      numberField("s-days", t("setRetention"), t("setRetentionHelp"), "retentionDays", 1, 3650),
      numberField("s-max", t("setMaxPages"), null, "maxPages", 10, 5000),
      h("div", { class: "setting", style: { display: "block" } },
        h("label", { class: "text", for: "s-sites" }, h("b", { text: t("setExcluded") }), h("span", { text: t("setExcludedHelp") })), sites),
      h("button", {
        class: "btn danger", type: "button", text: t("readingClearAll"),
        onclick: async () => {
          if (await confirmAction(t("readingClearAll"), t("readingClearConfirm", [String(autos.size)]), t("btnDelete"))) await send({ type: "AUTO_CLEAR_ALL" });
        }
      })),
    h("div", { class: "section" }, h("h2", { text: t("setOpening") }),
      selectField("s-open", t("setOpenIn"), t("setOpenInHelp"), "openIn", [["tab", t("openNewTab")], ["current", t("openCurrentTab")]])),
    h("div", { class: "section" }, h("h2", { text: t("setAppearance") }),
      selectField("s-theme", t("setTheme"), null, "theme", [["system", t("themeSystem")], ["light", t("themeLight")], ["dark", t("themeDark")]])),
    h("div", { class: "section" }, h("h2", { text: t("setShortcuts") }), kbd,
      browser.commands?.openShortcutSettings
        ? h("button", { class: "btn", type: "button", text: t("changeShortcuts"), onclick: () => browser.commands.openShortcutSettings() })
        : null),
    h("div", { class: "section about" }, h("h2", { text: t("setAbout") }),
      h("p", { class: "muted", style: { margin: "0 0 6px" }, text: t("aboutText", [browser.runtime.getManifest().version]) }),
      h("p", { style: { margin: 0 } },
        h("a", { href: "https://github.com/wierucha", target: "_blank", rel: "noopener", text: "github.com/wierucha" }), " · MIT")),
  );
}

// ---- Rendering ----

function renderMain() {
  $("title").textContent = viewTitle();
  const markView = isMarkView();
  $("list-view").hidden = !markView;
  $("reading-view").hidden = view.type !== "reading";
  $("settings-view").hidden = view.type !== "settings";
  $("subtitle").textContent = "";
  if (markView) renderList();
  else if (view.type === "reading") {
    renderReading();
    $("subtitle").textContent = t("subtitleSaved", [String(autos.size)]);
  }
}

function renderAll() {
  renderNav();
  renderViewSelect();
  renderMain();
  if (view.type === "settings") { if (!$("settings-view").firstChild) renderSettings(); }
  else $("settings-view").replaceChildren();
  // Re-draw the details when the position changed elsewhere, but never while typing in them.
  const m = activeId ? byId(activeId) : null;
  const stale = (m?.id ?? null) !== detailShown.id || (m?.updatedAt ?? null) !== detailShown.updatedAt;
  const typing = $("detail").contains(document.activeElement) && ["INPUT", "TEXTAREA"].includes(document.activeElement.tagName);
  if (stale && !typing) renderDetail();
}

function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderAll(); });
}

// ---- Wiring ----

$("q").addEventListener("input", (e) => { query = e.target.value; if (view.type === "reading") renderReading(); else renderList(); });
$("sort").addEventListener("change", (e) => { sort = e.target.value; renderList(); });
$("view-select").addEventListener("change", (e) => setView(JSON.parse(e.target.value)));

document.addEventListener("keydown", (e) => {
  if (document.querySelector("dialog[open]")) return;
  const typing = ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName);
  if (e.key === "/" && !typing) { e.preventDefault(); $("q").focus(); return; }
  if (e.key === "Escape") {
    if (document.body.classList.contains("detail-open")) { document.body.classList.remove("detail-open"); return; }
    if (document.activeElement === $("q") && $("q").value) { $("q").value = ""; query = ""; renderList(); return; }
    if (checked.size) { checked.clear(); renderList(); }
    return;
  }
  if (typing || !isMarkView()) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    const rows = [...$("rows").children];
    if (!rows.length) return;
    e.preventDefault();
    const i = rows.indexOf(document.activeElement.closest?.(".row"));
    const next = rows[clampIndex(i < 0 ? (e.key === "ArrowDown" ? 0 : rows.length - 1) : i + (e.key === "ArrowDown" ? 1 : -1), rows.length)];
    next.focus();
    next.scrollIntoView({ block: "nearest" });
    if (!isCompactLayout()) { activeId = next.dataset.id; for (const li of rows) li.classList.toggle("active", li === next); renderDetail(); next.focus(); }
  }
});
const clampIndex = (i, n) => Math.max(0, Math.min(n - 1, i));

function applyHash() {
  const hash = location.hash.replace(/^#/, "");
  if (!hash) return;
  if (hash === "settings") setView({ type: "settings" });
  else if (hash === "export") openExport();
  else if (hash.startsWith("mark=")) {
    const id = decodeURIComponent(hash.slice(5));
    if (byId(id)) { view = { type: "all" }; renderAll(); select(id); }
  }
  history.replaceState(null, "", location.pathname + location.search);
}
window.addEventListener("hashchange", applyHash);

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.scrollmarks) {
    marks = Array.isArray(changes.scrollmarks.newValue) ? changes.scrollmarks.newValue : [];
    for (const id of [...checked]) if (!byId(id)) checked.delete(id);
    if (activeId && !byId(activeId)) { activeId = null; document.body.classList.remove("detail-open"); }
  }
  if (changes.settings) settings = SM.cleanSettings(changes.settings.newValue);
  for (const [key, change] of Object.entries(changes)) {
    if (!key.startsWith("ap:")) continue;
    if (change.newValue) autos.set(key.slice(3), change.newValue);
    else autos.delete(key.slice(3));
  }
  queueRender();
});

async function refreshTab() {
  const info = await UI.activeTabInfo();
  tabId = info.tabId;
  pageKey = info.key;
  queueRender();
}

async function init() {
  await loadAll();
  if (isSidebar) {
    await refreshTab();
    browser.tabs.onActivated.addListener(refreshTab);
    browser.tabs.onUpdated.addListener((id, change) => { if (change.status === "complete" || change.url) refreshTab(); });
    if (pageKey && marks.some((m) => SM.pageKey(m.url) === pageKey)) view = { type: "page" };
  }
  renderAll();
  applyHash();
  document.title = t("libraryTitle");
}

init();
